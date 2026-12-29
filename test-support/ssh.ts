import type { TestContext } from 'node:test'
import { fakeProgram } from './cloudflared.ts'

export const HOSTNAME = 'abcde-192-0-2-44.run.pinggy-free.link'

/**
 * What ssh and Pinggy print, from real runs. The names and the host's address are replaced, and the
 * failures come from a local sshd.
 */
export const OUTPUT = {
  announced: `You are not authenticated.
Your tunnel will expire in 60 minutes. Upgrade to Pinggy Pro to get unrestricted tunnels. https://dashboard.pinggy.io
https://${HOSTNAME}
https://fghij-192-0-2-44.free.pinggy.net
`,
  allocated: 'Allocated port 9 for remote forward to 192.0.2.44:47617\r\n',
  wrongKey: `@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\r
@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\r
@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\r
Offending RSA key in /plugins/live-session-share/src/pinggy-known-hosts:1\r
Host key for [free.pinggy.io]:443 has changed and you have requested strict checking.\r
Host key verification failed.\r
`,
  refused: 'ssh: connect to host free.pinggy.io port 443: Connection refused\r\n',
}

/** Any part of what identifies the host in `OUTPUT`. */
export const HOST_IDENTITY = /192[.-]0[.-]2|abcde|fghij|pinggy-free|pinggy\.net/

export type SshOptions = {
  stdout?: string
  stderr?: string
  then?: string
  knownHosts?: string
  ignoresTerm?: boolean
}

/** A fake that prints what ssh does, and ends when its input does. */
export async function fakeSsh(
  t: TestContext,
  {
    stdout = OUTPUT.announced,
    stderr = OUTPUT.allocated,
    then = 'exec cat > /dev/null',
    knownHosts = '/nonexistent/known-hosts',
    ignoresTerm,
  }: SshOptions = {},
) {
  const fake = await fakeProgram(t, { name: 'ssh', stdout, stderr, then, ignoresTerm })
  return {
    ...fake,
    ssh: { path: fake.path, knownHosts },
    /** The address given with `-R`. */
    origin: () => `http://${(fake.arguments().at(-2) as string).replace(/^0:/, '')}`,
  }
}
