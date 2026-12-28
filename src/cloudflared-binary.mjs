// @ts-check
import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { access, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'

/**
 * Whether this computer can run the pinned cloudflared, as the disk shows it.
 * @typedef {{ state: 'unsupported', platform: string }
 *   | { state: 'missing', version: string, downloadUrl: string, downloadBytes: number }
 *   | { state: 'installing', version: string }
 *   | { state: 'ready', version: string, path: string }} BinaryState
 */

/**
 * @typedef {object} Release
 * @property {string} file
 * @property {'tgz' | 'none'} packed
 * @property {string} sha256 Of the executable itself, not of the archive it comes in.
 * @property {number} downloadBytes
 */

/**
 * @typedef {object} CloudflaredBinary
 * @property {BinaryState} state The latest known state.
 * @property {string | null} installError Why the last install failed.
 * @property {() => Promise<BinaryState>} check Reads the disk again, hash included.
 * @property {() => Promise<void>} install
 *   Enters `installing` before it returns, then downloads cloudflared unless it is ready.
 * @property {(callback: () => void) => void} onChange
 */

const VERSION = '2026.12.2'
const DOWNLOAD_FOLDER = `https://github.com/cloudflare/cloudflared/releases/download/${VERSION}`
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000
const MAX_EXECUTABLE_BYTES = 100 * 1024 * 1024

/** @type {Record<string, Release>} Keyed by `process.platform`-`process.arch`. */
export const RELEASES = {
  'darwin-arm64': {
    file: 'cloudflared-darwin-arm64.tgz',
    packed: 'tgz',
    sha256: 'fc141a98e7ea45a691b9c5b72fde614b1e5f17bf4ae3e499084a8da6d6595082',
    downloadBytes: 20_120_113,
  },
  'darwin-x64': {
    file: 'cloudflared-darwin-amd64.tgz',
    packed: 'tgz',
    sha256: '9baf2bba0c2d8e7cf4e78e7a452cd69a045d4c02d4b46e2267d2bb8e5230bbe7',
    downloadBytes: 22_082_726,
  },
  'linux-x64': {
    file: 'cloudflared-linux-amd64',
    packed: 'none',
    sha256: '758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2',
    downloadBytes: 40_733_367,
  },
  'linux-arm64': {
    file: 'cloudflared-linux-arm64',
    packed: 'none',
    sha256: '4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947',
    downloadBytes: 38_129_246,
  },
}

/**
 * Outside the plugin's folder, because Orca restarts a development plugin when a file in it changes.
 * @param {{ platform: string, home: string, xdgCacheHome?: string }} system
 */
export function cacheFolder({ platform, home, xdgCacheHome = '' }) {
  if (platform === 'darwin') return join(home, 'Library', 'Caches', 'live-session-share')
  return join(isAbsolute(xdgCacheHome) ? xdgCacheHome : join(home, '.cache'), 'live-session-share')
}

/** @param {string} path */
async function sha256Of(path) {
  const hash = createHash('sha256')
  await pipeline(createReadStream(path), hash)
  return hash.digest('hex')
}

/** @param {number} pid */
function isRunning(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (/** @type {any} */ error) {
    return error.code === 'EPERM'
  }
}

/**
 * The content of the file called `name` at the top of a tar archive.
 * @param {Buffer} tar
 * @param {string} name
 */
function extract(tar, name) {
  const BLOCK = 512
  /** @param {number} start @param {number} end */
  const field = (start, end) => tar.toString('latin1', start, end).split('\0', 1)[0]
  for (let header = 0; header + BLOCK <= tar.length; ) {
    const size = Number.parseInt(field(header + 124, header + 136).match(/[0-7]+/)?.[0] ?? '0', 8)
    const content = header + BLOCK
    if (field(header, header + 100) === name) return tar.subarray(content, content + size)
    header = content + Math.ceil(size / BLOCK) * BLOCK
  }
  throw new Error('no executable in the archive')
}

/**
 * Owns the copy of cloudflared that the plugin downloads and runs.
 * @param {object} options
 * @param {(message: string) => void} options.log
 * @param {string} [options.folder]
 * @param {string} [options.platform]
 * @param {Record<string, Release>} [options.releases]
 * @param {typeof globalThis.fetch} [options.fetch]
 * @param {import('./ws.mjs').Timers} [options.timers]
 * @returns {CloudflaredBinary}
 */
export function createCloudflaredBinary({
  log,
  folder = cacheFolder({
    platform: process.platform,
    home: homedir(),
    xdgCacheHome: process.env.XDG_CACHE_HOME,
  }),
  platform = `${process.platform}-${process.arch}`,
  releases = RELEASES,
  fetch = globalThis.fetch,
  timers = globalThis,
}) {
  const release = releases[platform]
  const path = join(folder, 'cloudflared')
  /** @type {Extract<BinaryState, { state: 'missing' }>} */
  const missing = {
    state: 'missing',
    version: VERSION,
    downloadUrl: `${DOWNLOAD_FOLDER}/${release?.file}`,
    downloadBytes: release?.downloadBytes,
  }
  /** @type {BinaryState} */
  let state = release ? missing : { state: 'unsupported', platform }
  /** @type {string | null} */
  let installError = null
  let changed = () => {}
  /** @type {Promise<void> | null} */
  let installing = null

  /** @param {BinaryState} next */
  function enter(next) {
    const isNews = next.state !== state.state
    state = next
    if (state.state !== 'missing') installError = null
    if (isNews) changed()
  }

  /** @returns {Promise<BinaryState>} */
  async function readDisk() {
    const usable = await access(path, constants.X_OK)
      .then(() => sha256Of(path))
      .then((sha256) => sha256 === release.sha256)
      .catch(() => false)
    return usable ? { state: 'ready', version: VERSION, path } : missing
  }

  async function check() {
    if (!release) return state
    const found = await readDisk()
    if (!installing) enter(found)
    return state
  }

  /** Reads the response into memory, so that nothing unverified is ever written to the disk. */
  async function download() {
    const timeout = new AbortController()
    const timer = timers.setTimeout(
      () => timeout.abort(new Error('it took more than 5 minutes')),
      DOWNLOAD_TIMEOUT_MS,
    )
    try {
      const response = await fetch(missing.downloadUrl, { signal: timeout.signal })
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
      const chunks = []
      let size = 0
      for await (const chunk of response.body) {
        size += chunk.length
        if (size > release.downloadBytes) throw new Error('the file is larger than expected')
        chunks.push(chunk)
      }
      return Buffer.concat(chunks)
    } finally {
      timers.clearTimeout(timer)
    }
  }

  /** @param {Buffer} executable */
  async function save(executable) {
    await mkdir(folder, { recursive: true })
    for (const name of await readdir(folder)) {
      const pid = Number(name.match(/^cloudflared\.(\d+)\.tmp$/)?.[1])
      const isStale = pid === process.pid || (pid > 0 && !isRunning(pid))
      if (isStale) await rm(join(folder, name), { force: true })
    }
    const temporary = `${path}.${process.pid}.tmp`
    try {
      await writeFile(temporary, executable, { mode: 0o755 })
      await rename(temporary, path)
    } finally {
      await rm(temporary, { force: true })
    }
  }

  async function replace() {
    const packed = await download()
    const executable =
      release.packed === 'tgz'
        ? extract(
            await promisify(gunzip)(packed, { maxOutputLength: MAX_EXECUTABLE_BYTES }),
            'cloudflared',
          )
        : packed
    if (createHash('sha256').update(executable).digest('hex') !== release.sha256) {
      throw new Error('the file is not the expected cloudflared')
    }
    await save(executable)
  }

  async function runInstall() {
    enter({ state: 'installing', version: VERSION })
    const found = await readDisk()
    if (found.state === 'ready') return enter(found)
    log(`cloudflared: downloading version ${VERSION} for ${platform}`)
    try {
      await replace()
      log('cloudflared: installed')
    } catch (/** @type {any} */ cause) {
      const reason = cause.cause?.code ?? cause.code ?? cause.message
      log(`cloudflared: not installed, ${reason}`)
      installError = `cloudflared was not installed (${reason}). Check your internet connection and free disk space, then try again.`
      throw Object.assign(new Error(installError, { cause }), { code: 'tunnel_install_failed' })
    } finally {
      enter(await readDisk())
    }
  }

  async function install() {
    if (!release) {
      const message = `Live Session Share cannot install cloudflared on ${platform}.`
      throw Object.assign(new Error(message), { code: 'tunnel_unsupported' })
    }
    installing ??= runInstall().finally(() => {
      installing = null
    })
    return installing
  }

  return {
    get state() {
      return state
    },
    get installError() {
      return installError
    },
    check,
    install,
    onChange: (callback) => {
      changed = callback
    },
  }
}
