// @ts-check
import { spawn as spawnProcess } from 'node:child_process'

/**
 * The host's clipboard.
 * @typedef {object} Clipboard
 * @property {(text: string) => Promise<void>} copy Rejects when no copy program worked.
 */

const COPY_TIMEOUT_MS = 5_000

/** @type {Record<string, string[][]>} Keyed by `process.platform`. The first that works wins. */
const PROGRAMS = {
  darwin: [['/usr/bin/pbcopy']],
  linux: [['wl-copy'], ['xclip', '-selection', 'clipboard'], ['xsel', '--clipboard', '--input']],
}

/**
 * @param {object} [options]
 * @param {string} [options.platform]
 * @param {typeof spawnProcess} [options.spawn]
 * @returns {Clipboard}
 */
export function createClipboard({ platform = process.platform, spawn = spawnProcess } = {}) {
  /**
   * On Linux a background process keeps serving the clipboard, so this waits for `exit` only and
   * reads no output.
   * @param {string[]} program
   * @param {string} text
   */
  const run = ([command, ...args], text) =>
    /** @type {Promise<void>} */ (
      new Promise((resolve, reject) => {
        const child = spawn(command, args, {
          stdio: ['pipe', 'ignore', 'ignore'],
          timeout: COPY_TIMEOUT_MS,
        })
        child.on('error', reject)
        child.on('exit', (code, signal) => {
          if (code === 0) resolve()
          else reject(new Error(`${command} ended with ${signal ?? code}`))
        })
        // A program that ends without reading its input breaks the pipe. Its exit code decides.
        child.stdin.on('error', () => {})
        child.stdin.end(text)
      })
    )

  return {
    async copy(text) {
      const failures = []
      for (const program of PROGRAMS[platform] ?? []) {
        try {
          return await run(program, text)
        } catch (/** @type {any} */ error) {
          failures.push(error.message)
        }
      }
      throw new Error(failures.join(', ') || `no copy program is known for ${platform}`)
    },
  }
}
