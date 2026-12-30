import type { Workspace } from '../src/panel.tsx'
import type { PluginView } from '../src/protocol.ts'
import type { GuestView } from '../src/share.ts'
import { INSTALLED } from './orca.ts'
import { HOSTNAME as PINGGY_HOSTNAME } from './ssh.ts'

const MINUTE = 60_000
const now = Date.now()

const IPHONE_CHROME =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 19_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/144.0.7559.53 Mobile/15E148 Safari/604.1'
const LINUX_FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0'

export const LINK = `https://made-up-words-here.trycloudflare.com/?k=${'0123456789abcdef'.repeat(3)}`

export const WAITING = {
  id: 'a'.repeat(32),
  name: 'Ana',
  status: 'pending',
  requestedAt: now - MINUTE,
  approvedAt: null,
  connections: 1,
  country: 'FR',
  userAgent: IPHONE_CHROME,
  suggestion: null,
} satisfies GuestView
export const WATCHING = {
  id: 'b'.repeat(32),
  name: 'Bo',
  status: 'approved',
  requestedAt: now - 3 * MINUTE,
  approvedAt: now - 2 * MINUTE,
  connections: 1,
  country: 'DE',
  userAgent: LINUX_FIREFOX,
  suggestion: null,
} satisfies GuestView
export const AWAY = { ...WATCHING, id: 'c'.repeat(32), name: 'Cy', connections: 0 }
export const WITH_SUGGESTION = {
  ...WATCHING,
  suggestion: {
    id: '0d6f1c1e-4a4f-4c58-9b0e-5a2f6f1f3a01',
    text: 'Run the tests again with --verbose and show me the first failure',
    sentAt: now - MINUTE / 2,
    status: 'pending',
  },
} satisfies GuestView
export const WITH_COPIED_SUGGESTION = {
  ...AWAY,
  suggestion: {
    id: '7b0c2f3d-9d0a-4f0e-8a4b-1c2d3e4f5a02',
    text: 'git status',
    sentAt: now - 2 * MINUTE,
    status: 'copied',
  },
} satisfies GuestView

const idle = {
  phase: 'idle',
  terminal: null,
  link: null,
  requestedAt: null,
  startedAt: null,
  lastError: null,
  guests: [],
  tunnel: INSTALLED,
  installError: null,
  via: null,
  fastLink: { state: 'none' },
} satisfies PluginView
const missing = {
  ...idle,
  tunnel: {
    state: 'missing',
    version: '2026.12.2',
    downloadUrl:
      'https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-darwin-arm64.tgz',
    downloadBytes: 20_120_113,
  },
} satisfies PluginView
const starting = {
  ...idle,
  phase: 'starting',
  terminal: {
    id: 'term-1',
    title: 'Fix the bug',
    workspace: { id: 'workspace-1', name: 'my-project' },
  },
  requestedAt: now - 5 * MINUTE,
} satisfies PluginView
const live = {
  ...starting,
  phase: 'live',
  link: LINK,
  startedAt: now - 4 * MINUTE,
  via: 'cloudflared',
} satisfies PluginView

/** What the worker says in each state that the panel draws differently. */
export const VIEWS = {
  unsupported: { ...idle, tunnel: { state: 'unsupported', platform: 'win32-x64' } },
  missing,
  installFailed: {
    ...missing,
    installError:
      'cloudflared was not installed (ENOTFOUND). Check your internet connection and free disk space, then try again.',
  },
  installing: { ...idle, tunnel: { state: 'installing', version: '2026.12.2' } },
  idle,
  ended: {
    ...idle,
    lastError: {
      code: 'tunnel-exited',
      message:
        'cloudflared stopped, so the link does not work. Check your internet connection and share again.',
    },
  },
  starting,
  startingSlowly: { ...starting, fastLink: { state: 'offered' } },
  startingFast: { ...starting, fastLink: { state: 'opening' } },
  startingAfterFastFailed: {
    ...starting,
    fastLink: {
      state: 'failed',
      message: 'Pinggy did not open a link within 30 seconds. Check your internet connection.',
    },
  },
  live,
  liveFast: {
    ...live,
    via: 'pinggy',
    link: `https://${PINGGY_HOSTNAME}/?k=${'0123456789abcdef'.repeat(3)}`,
  },
  guests: { ...live, guests: [WAITING, WATCHING, AWAY] },
  suggestions: { ...live, guests: [WAITING, WITH_SUGGESTION, WITH_COPIED_SUGGESTION] },
  longestSuggestion: {
    ...live,
    guests: [
      {
        ...WITH_SUGGESTION,
        suggestion: { ...WITH_SUGGESTION.suggestion, text: '/tmp/'.padEnd(500, 'long-path/') },
      },
    ],
  },
  stopping: { ...live, phase: 'stopping', link: null },
} satisfies Record<string, PluginView>

/** What Orca says about the focused workspace. The second terminal has no title. */
export const WORKSPACE: NonNullable<Workspace> = {
  workspaceId: 'workspace-1',
  branch: 'main',
  displayName: 'my-project',
  terminals: [
    { id: 'term-1', title: 'Fix the bug' },
    { id: 'term-2' },
    { id: 'term-3', title: 'zsh' },
  ],
}

export const OTHER_WORKSPACE: NonNullable<Workspace> = {
  workspaceId: 'workspace-2',
  branch: 'main',
  displayName: 'other-project',
  terminals: [{ id: 'term-8', title: 'npm run dev' }, { id: 'term-9' }],
}
