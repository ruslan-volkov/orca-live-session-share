import { spawn as spawnProcess } from 'node:child_process'

/** The host's clipboard. */
export type Clipboard = {
  /** Rejects when no copy program worked. */
  copy: (text: string) => Promise<void>
}

const COPY_TIMEOUT_MS = 5_000

/** Keyed by `process.platform`. The first that works wins. */
const PROGRAMS: Record<string, string[][]> = {
  darwin: [['/usr/bin/pbcopy']],
  linux: [['wl-copy'], ['xclip', '-selection', 'clipboard'], ['xsel', '--clipboard', '--input']],
}

export function createClipboard({
  platform = process.platform,
  spawn = spawnProcess,
}: {
  platform?: string
  spawn?: typeof spawnProcess
} = {}): Clipboard {
  /**
   * On Linux a background process keeps serving the clipboard, so this waits for `exit` only and
   * reads no output.
   */
  const run = ([command, ...args]: string[], text: string) =>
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
    }) as Promise<void>

  return {
    async copy(text) {
      const failures = []
      for (const program of PROGRAMS[platform] ?? []) {
        try {
          return await run(program, text)
        } catch (error: any) {
          failures.push(error.message)
        }
      }
      throw new Error(failures.join(', ') || `no copy program is known for ${platform}`)
    },
  }
}
