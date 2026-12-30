import { setImmediate as nextTurn } from 'node:timers/promises'
import { afterEach, assert, describe, hostError, mockHost, mount, test } from 'orca/testing'
import type { MockRequests, TestPanel } from 'orca/testing'
import * as panelModule from '../src/panel.tsx'
import type { Workspace } from '../src/panel.tsx'
import type { PluginView } from '../src/protocol.ts'
import {
  AWAY,
  LINK,
  OTHER_WORKSPACE,
  VIEWS,
  WAITING,
  WATCHING,
  WITH_COPIED_SUGGESTION,
  WITH_SUGGESTION,
  WORKSPACE,
} from '../test-support/views.ts'

type Answer = () => PluginView | Promise<PluginView>
type Options = MockRequests & { context?: Workspace; locale?: string }

let panel: TestPanel

afterEach(async () => {
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
  await panel.unmount()
})

/** Shows the panel. `answers` holds what the worker answers, by request. */
async function open(
  view: MockRequests['share.view'],
  { context = WORKSPACE, locale, ...answers }: Options = {},
) {
  const host = mockHost({ requests: { 'share.view': view, ...answers } })
  panel = await mount(panelModule, { host, ...(locale && { locale }) })
  await panel.emit('workspace.changed', { context })
}

/** The requests that presses sent, without the one for the first view. */
const sent = () =>
  (panel.host.callsOf('plugin.request') as { name: string; input?: unknown }[])
    .slice(1)
    .map(({ name, input }) => (input === undefined ? [name] : [name, input]))

const button = (text: string) => panel.find({ type: 'Button', text })
const buttons = () => panel.findAll({ type: 'Button' }).map(({ text }) => text)
const shows = (text: string | RegExp) => panel.find({ text }) !== null
const callouts = () =>
  panel
    .findAll({ type: 'Callout' })
    .map(({ props, text }): [unknown, unknown, string] => [props.tone, props.title, text])
const times = () => panel.findAll({ type: 'RelativeTime' }).map(({ props }) => props.at)

const refuse = (message: string) => () => {
  throw hostError('action_failed', message)
}

/** An answer the test gives when it wants to. */
function pending() {
  const { promise, resolve } = Promise.withResolvers<PluginView>()
  return { answer: () => promise, resolve }
}

async function untilDrawn() {
  for (let turn = 0; turn < 5; turn++) await nextTurn()
}

describe('before the first view', () => {
  test('a worker that does not answer can be asked again', async () => {
    let view: Answer = refuse('The plugin worker is not running.')
    const retry = pending()
    await open(() => view())
    assert.deepEqual(callouts(), [['danger', undefined, 'The plugin worker is not running.']])
    assert.deepEqual(buttons(), ['Try again'])

    view = retry.answer
    const pressing = panel.press(button('Try again')!)
    await untilDrawn()
    assert.ok(panel.find({ type: 'Spinner' }))
    assert.deepEqual(callouts(), [])
    retry.resolve(VIEWS.idle)
    await pressing
    assert.ok(shows('Share a terminal'))
  })

  test('a view that the worker posts replaces the error', async () => {
    await open(refuse('The plugin worker is not running.'))
    await panel.post('share.changed', VIEWS.idle)
    assert.ok(shows('Share a terminal'))
    assert.deepEqual(callouts(), [])
  })
})

test('a computer that cannot share is told what sharing needs', async () => {
  await open(VIEWS.unsupported)
  const [[tone, title, text]] = callouts()
  assert.equal(tone, 'warning')
  assert.equal(title, 'Sharing is not available on this computer')
  assert.match(text, /macOS or Linux on an x64 or arm64 processor/)
  assert.deepEqual(buttons(), [])
})

describe('without cloudflared', () => {
  test('says what will be downloaded, then installs it on request', async () => {
    await open(VIEWS.missing, { 'tunnel.install': VIEWS.installing })
    assert.ok(shows('Set up sharing'))
    assert.deepEqual(panel.find({ type: 'KeyValue' })!.props.items, [
      { label: 'Version', value: '2026.12.2' },
      { label: 'Size', value: '20 MB' },
      { label: 'From', value: 'github.com/cloudflare/cloudflared' },
    ])
    assert.deepEqual(callouts(), [])

    await panel.press(button('Install cloudflared')!)
    assert.deepEqual(sent(), [['tunnel.install']])
    assert.equal(panel.find({ type: 'Spinner' })!.label, 'Downloading cloudflared')
    assert.deepEqual(buttons(), [])

    await panel.post('share.changed', VIEWS.idle)
    assert.ok(shows('Share a terminal'))
  })

  test('says why the last install failed', async () => {
    await open(VIEWS.installing)
    await panel.post('share.changed', VIEWS.installFailed)
    assert.deepEqual(callouts(), [['danger', undefined, VIEWS.installFailed.installError]])
    assert.ok(button('Install cloudflared'))
  })
})

describe('picking a terminal', () => {
  const context = {
    ...WORKSPACE,
    terminals: [
      { id: 'term-1', title: 'zsh' },
      { id: 'term-2', title: 'claude' },
    ],
  }
  const shareNth = (n: number) =>
    panel.press(panel.findAll({ type: 'Button', text: 'Share' })[n - 1])

  test('Share starts a share of the terminal beside it', async () => {
    await open(VIEWS.idle, { context, 'share.start': VIEWS.starting })
    assert.ok(shows('my-project'))
    assert.ok(shows('zsh'))
    await shareNth(2)
    assert.deepEqual(sent(), [['share.start', { terminalId: 'term-2', title: 'claude' }]])
    assert.ok(button('Cancel'))
  })

  test('a terminal without a title is named by its position', async () => {
    const terminals = [
      { id: 'term-1', title: 'zsh' },
      { id: 'term-2' },
      { id: 'term-3', title: ' ' },
    ]
    await open(VIEWS.idle, { context: { ...context, terminals }, 'share.start': VIEWS.starting })
    assert.ok(shows('Terminal 2'))
    assert.ok(shows('Terminal 3'))
    await shareNth(2)
    assert.deepEqual(sent(), [['share.start', { terminalId: 'term-2', title: 'Terminal 2' }]])
  })

  test('the list follows the focused workspace', async () => {
    await open(VIEWS.idle, { context: null })
    assert.ok(panel.find({ type: 'EmptyState', label: 'No workspace is open' }))
    assert.deepEqual(buttons(), [])
    await panel.emit('workspace.changed', { context: { ...context, terminals: [] } })
    assert.ok(panel.find({ type: 'EmptyState', label: 'No terminal is open' }))
    assert.deepEqual(buttons(), [])
    await panel.emit('workspace.changed', { context })
    assert.deepEqual(buttons(), ['Share', 'Share'])
    await panel.emit('workspace.changed', { context: null })
    assert.deepEqual(buttons(), [])
  })

  test('the longest names Orca sends can be drawn', async () => {
    const title = 'x'.repeat(512)
    const terminals = Array.from({ length: 50 }, (_, n) => ({
      id: String(n).padEnd(1_024, '-'),
      title,
    }))
    await open(VIEWS.idle, { context: { ...context, displayName: title, terminals } })
    assert.equal(buttons().length, 50)
    await panel.emit('workspace.changed', {
      context: { ...context, displayName: title, terminals: [] },
    })
    assert.deepEqual(buttons(), [])
  })

  test('says why the last share ended', async () => {
    await open(VIEWS.ended)
    const [[tone, title, text]] = callouts()
    assert.deepEqual([tone, title], ['warning', 'The last share ended'])
    assert.ok(text.includes(VIEWS.ended.lastError.message))
    assert.equal(button('Share')!.disabled, false)
  })
})

test('a share that starts says how long it can take, and can be cancelled', async () => {
  await open(VIEWS.starting, { 'share.stop': VIEWS.idle })
  assert.ok(shows('Fix the bug'))
  assert.ok(panel.find({ type: 'Spinner' }))
  assert.ok(shows(/a few seconds.*several minutes/))
  assert.deepEqual(times(), [VIEWS.starting.requestedAt])
  await panel.press(button('Cancel')!)
  assert.deepEqual(sent(), [['share.stop']])
  assert.ok(shows('Share a terminal'))
})

describe('the link through Pinggy', () => {
  test('is offered while Cloudflare is slow, with its costs above the button', async () => {
    await open(VIEWS.startingSlowly, { 'share.useFastLink': VIEWS.startingFast })
    assert.ok(shows('Cloudflare is slow right now'))
    assert.ok(shows(/^Pinggy, another tunnel service, can open a link in a few seconds\.$/))
    assert.deepEqual(
      panel.findAll({ type: 'ListItem' }).map(({ text }) => text.trim()),
      [
        'Guests first see a Pinggy warning page, which shows your public IP address. The link contains it too.',
        'The link stops after 60 minutes.',
      ],
    )
    assert.ok(shows(/ssh program\. Nothing is installed and no account is needed\.$/))
    assert.deepEqual(buttons(), ['Get a link now', 'Cancel'])
    const drawn = JSON.stringify(panel.tree())
    assert.ok(drawn.indexOf('stops after 60 minutes') < drawn.indexOf('Get a link now'))

    await panel.press(button('Get a link now')!)
    assert.deepEqual(sent(), [['share.useFastLink']])
    assert.equal(panel.find({ type: 'Spinner' })!.label, 'Opening the link through Pinggy')
  })

  test('is not offered while Cloudflare is not slow', async () => {
    await open(VIEWS.starting)
    assert.deepEqual(buttons(), ['Cancel'])
    assert.ok(!shows(/Pinggy/))
    await panel.post('share.changed', VIEWS.startingSlowly)
    assert.deepEqual(buttons(), ['Get a link now', 'Cancel'])
  })

  test('takes a few seconds to open, and can be cancelled', async () => {
    await open(VIEWS.startingFast, { 'share.stop': VIEWS.idle })
    assert.ok(shows('Fix the bug'))
    assert.equal(panel.find({ type: 'Spinner' })!.label, 'Opening the link through Pinggy')
    assert.ok(shows(/a few seconds/))
    assert.ok(!shows(/Cloudflare/))
    assert.deepEqual(buttons(), ['Cancel'])
    await panel.press(button('Cancel')!)
    assert.deepEqual(sent(), [['share.stop']])
  })

  test('that fails leaves the wait for Cloudflare, and is offered again', async () => {
    const { fastLink, requestedAt } = VIEWS.startingAfterFastFailed
    await open(VIEWS.startingAfterFastFailed, { 'share.useFastLink': VIEWS.startingFast })
    assert.equal(panel.find({ type: 'Spinner' })!.label, 'Opening the public link')
    assert.ok(shows(/a few seconds.*several minutes/))
    assert.deepEqual(times(), [requestedAt])
    const [[tone, title, text], ...others] = callouts()
    assert.deepEqual([tone, title, others], ['warning', 'Pinggy did not open a link', []])
    assert.ok(text.includes(fastLink.message))
    assert.match(text, /still waiting for the Cloudflare link\.$/)
    assert.equal(panel.findAll({ type: 'ListItem' }).length, 2, 'the costs')
    assert.deepEqual(buttons(), ['Get a link now', 'Cancel'])
    const drawn = JSON.stringify(panel.tree())
    const places = ['several minutes', fastLink.message, 'stops after 60 minutes', 'Get a link now']
    const positions = places.map((place) => drawn.indexOf(place))
    assert.ok(positions[0] >= 0)
    assert.deepEqual(
      positions,
      positions.toSorted((a, b) => a - b),
    )

    await panel.press(button('Get a link now')!)
    assert.deepEqual(sent(), [['share.useFastLink']])
    assert.equal(panel.find({ type: 'Spinner' })!.label, 'Opening the link through Pinggy')
    assert.deepEqual(callouts(), [])
  })

  test('says what guests see and at what time it stops', async () => {
    const startedAt = new Date(2026, 11, 29, 14, 25).getTime()
    await open({ ...VIEWS.liveFast, startedAt }, { locale: 'en-GB' })
    const [[tone, title, text], ...others] = callouts()
    assert.deepEqual([tone, title, others], ['warning', 'This link goes through Pinggy', []])
    assert.match(
      text,
      /warning page, which shows your public IP address\. +The link stops at 15:25\.$/,
    )
    assert.equal(panel.valueOf({ type: 'Input' }), VIEWS.liveFast.link)
    await panel.post('share.changed', VIEWS.live)
    assert.deepEqual(callouts(), [], 'a Cloudflare link has none of this')
  })
})

describe('a live share', () => {
  test('shows what is shared, since when, and stops on request', async () => {
    await open(VIEWS.live, { 'share.stop': VIEWS.idle })
    assert.equal(panel.find({ type: 'Heading' })!.text, 'Fix the bug Live')
    assert.ok(shows(/^Read-only/))
    assert.deepEqual(times(), [VIEWS.live.startedAt])
    assert.ok(shows(/^No guests right now/))
    await panel.press(button('Stop sharing')!)
    assert.deepEqual(sent(), [['share.stop']])
    assert.ok(shows('Share a terminal'))
  })

  test('its link can be selected, and copied until there is another one', async () => {
    await open(VIEWS.live, { 'share.copyLink': VIEWS.live })
    assert.equal(panel.valueOf({ type: 'Input' }), LINK)
    assert.equal(panel.find({ type: 'Input' })!.props.onChange, undefined, 'read-only')
    await panel.press(button('Copy link')!)
    assert.deepEqual(sent(), [['share.copyLink']])
    assert.ok(button('Copied'))
    assert.equal(button('Copy link'), null)

    const next = 'https://other-words.trycloudflare.com/?k=other'
    await panel.post('share.changed', { ...VIEWS.live, link: next })
    assert.equal(panel.valueOf({ type: 'Input' }), next)
    assert.ok(button('Copy link'))
    assert.equal(button('Copied'), null)
  })

  test('says so when the link was not copied', async () => {
    const message = 'Could not copy the link. Select it and copy it yourself.'
    await open(VIEWS.live, { 'share.copyLink': refuse(message) })
    await panel.press(button('Copy link')!)
    assert.deepEqual(callouts(), [['danger', undefined, message]])
    assert.ok(button('Copy link'))
    assert.equal(button('Copied'), null)
  })

  describe('with guests', () => {
    const second = { ...WAITING, id: 'd'.repeat(32), name: 'Di', requestedAt: 5, userAgent: null }
    const view = { ...VIEWS.live, guests: [WATCHING, WAITING, AWAY, second] }
    /** What a person reads about one guest. */
    const guest = ({ id }: { id: string }) => panel.find({ type: 'ListItem', testId: id })
    const inside = ({ id }: { id: string }, text: string) =>
      panel
        .findAll({ type: 'Button', text })
        .find(({ path }) => path.startsWith(`${guest({ id })!.path}/`))

    test('says who waits, from where and since when', async () => {
      await open({ ...view, guests: [WAITING, second] })
      assert.match(guest(WAITING)!.text, /^Ana\s*France · Chrome on iPhone\s*Asked/)
      assert.match(guest(second)!.text, /^Di\s*France\s*Asked/)
      assert.deepEqual(times(), [view.startedAt, WAITING.requestedAt, second.requestedAt])
      assert.ok(shows(/choose their own name.*only people you expect/))
      assert.ok(!shows(/^No guests/))
    })

    test('says who watches and who is away', async () => {
      await open({ ...view, guests: [WATCHING, AWAY] })
      assert.match(guest(WATCHING)!.text, /^Bo\s*Watching\s*Germany · Firefox on Linux/)
      assert.match(guest(AWAY)!.text, /^Cy\s*Away/)
      assert.deepEqual(buttons(), ['Copy link', 'Remove', 'Remove', 'Stop sharing'])
      assert.ok(!shows(/choose their own name/))
    })

    for (const [text, request, target] of [
      ['Approve', 'guest.approve', second],
      ['Deny', 'guest.deny', second],
      ['Remove', 'guest.kick', AWAY],
    ] as const) {
      test(`${text} is about the guest beside it`, async () => {
        const rest = view.guests.filter(({ id }) => id !== target.id)
        await open(view, { [request]: { ...view, guests: rest } })
        await panel.press(inside(target, text)!)
        assert.deepEqual(sent(), [[request, { id: target.id }]])
        assert.equal(guest(target), null)
        assert.ok(guest(WAITING))
      })
    }

    test('draws a name as the text it is', async () => {
      const name = '**<b>Ana</b>** [x](y)'
      await open({ ...view, guests: [{ ...WAITING, name }] })
      assert.equal(panel.find({ text: name })!.type, 'Text')
    })
  })

  describe('with suggestions', () => {
    const waits = WITH_SUGGESTION
    const copied = WITH_COPIED_SUGGESTION
    const view = { ...VIEWS.live, guests: [WAITING, waits, copied] }
    const withSlot = (suggestion: PluginView['guests'][number]['suggestion']) => ({
      ...view,
      guests: [WAITING, { ...waits, suggestion }, copied],
    })
    const row = ({ id }: { id: string }) => panel.find({ type: 'ListItem', testId: id })
    const inside = ({ id }: { id: string }, text: string) =>
      panel
        .findAll({ type: 'Button', text })
        .find(({ path }) => path.startsWith(`${row({ id })!.path}/`))
    const rows = () =>
      panel
        .findAll({ type: 'ListItem' })
        .map(({ key }) => key)
        .filter((key) => key === waits.suggestion.id || key === copied.suggestion.id)
    const isMarked = (suggestion: { id: string }) => /Copied/.test(row(suggestion)!.text)

    test('says who suggests what and since when, the oldest first', async () => {
      await open(view)
      assert.match(row(waits.suggestion)!.text, /^Bo\s*Run the tests again .* first failure\s*Sent/)
      assert.match(row(copied.suggestion)!.text, /^Cy\s*Copied\s*git status\s*Sent/)
      assert.deepEqual(rows(), [copied.suggestion.id, waits.suggestion.id])
      assert.deepEqual(times().slice(2), [copied.suggestion.sentAt, waits.suggestion.sentAt])
      assert.deepEqual(
        panel.findAll({ type: 'Button', text: /^(Copy|Dismiss)$/ }).map(({ text }) => text),
        ['Copy', 'Dismiss', 'Copy', 'Dismiss'],
      )
    })

    test('says that guests wrote them and to read each one before pasting it', async () => {
      await open(view)
      assert.ok(shows('Suggested prompts'))
      assert.ok(shows(/^Guests wrote these\. Read each one before you paste it in the terminal\.$/))
      await panel.post('share.changed', VIEWS.guests)
      assert.ok(!shows('Suggested prompts'))
      assert.ok(!shows(/Guests wrote these/))
    })

    test('shows the whole text of the longest one', async () => {
      await open(VIEWS.longestSuggestion)
      const { text } = VIEWS.longestSuggestion.guests[0].suggestion
      assert.equal(text.length, 500)
      assert.equal(panel.find({ text })!.type, 'Text')
    })

    test('draws a suggestion as the text it is', async () => {
      const text = '**<b>bold</b>** [x](y) `rm -rf ~` $(whoami)'
      await open(withSlot({ ...waits.suggestion, text }))
      assert.equal(panel.find({ text })!.type, 'Text')
    })

    test('Copy is about the suggestion beside it, which the view then shows as copied', async () => {
      const answer = withSlot({ ...waits.suggestion, status: 'copied' })
      await open(view, { 'suggestion.copy': answer })
      assert.ok(!isMarked(waits.suggestion))
      await panel.press(inside(waits.suggestion, 'Copy')!)
      assert.deepEqual(sent(), [['suggestion.copy', { id: waits.suggestion.id }]])
      assert.match(row(waits.suggestion)!.text, /^Bo\s*Copied/)
      assert.ok(inside(waits.suggestion, 'Copy'), 'it can be copied again')

      await panel.post('share.changed', view)
      assert.ok(!isMarked(waits.suggestion), 'the panel keeps no mark itself')
    })

    test('Dismiss is about the suggestion beside it', async () => {
      await open(view, { 'suggestion.dismiss': withSlot(null) })
      await panel.press(inside(copied.suggestion, 'Dismiss')!)
      assert.deepEqual(sent(), [['suggestion.dismiss', { id: copied.suggestion.id }]])
      assert.equal(row(waits.suggestion), null)
      assert.ok(row(copied.suggestion))
    })

    test('Copy sends the id of what is drawn, also after the guest sent another', async () => {
      const next = { ...waits.suggestion, id: 'the-next-one', text: 'npm run lint' }
      await open(view, { 'suggestion.copy': withSlot(next) })
      await panel.post('share.changed', withSlot(next))
      assert.equal(row(waits.suggestion), null)
      assert.match(row(next)!.text, /^Bo\s*npm run lint\s*Sent/)
      await panel.press(inside(next, 'Copy')!)
      assert.deepEqual(sent(), [['suggestion.copy', { id: 'the-next-one' }]])
    })

    test('says so when nothing was copied, and shows nothing as copied', async () => {
      const gone = 'That suggestion is gone. Nothing was copied.'
      await open(view, {
        'suggestion.copy': () => {
          throw hostError('conflict', gone)
        },
      })
      await panel.press(inside(waits.suggestion, 'Copy')!)
      assert.deepEqual(callouts(), [['danger', undefined, gone]])
      assert.ok(!isMarked(waits.suggestion))
    })
  })
})

describe('a share, while the host works in another workspace,', () => {
  const view = VIEWS.suggestions
  const focus = (context: Workspace) => panel.emit('workspace.changed', { context })
  const headings = () => panel.findAll({ type: 'Heading' }).map(({ text }) => text)
  const row = (id: string) => panel.find({ type: 'ListItem', testId: id })
  const inside = (id: string, text: string) =>
    panel
      .findAll({ type: 'Button', text })
      .find(({ path }) => path.startsWith(`${row(id)!.path}/`))!
  const ONE_AT_A_TIME =
    /^One share runs at a time\. Stop the current one to share a terminal here\.$/

  test('names its own, and shows what the host can do about it there', async () => {
    await open(view, { context: OTHER_WORKSPACE })
    assert.deepEqual(headings(), [
      'Fix the bug Live',
      'Waiting for your approval',
      'Suggested prompts',
      'other-project',
    ])
    assert.ok(shows(/^In my-project\. Guests watching: 1\.$/), 'Ana waits and Cy is away')
    const requests = ['Approve', 'Deny', 'Copy', 'Dismiss', 'Copy', 'Dismiss']
    assert.deepEqual(buttons(), [...requests, 'Stop sharing'])
    assert.equal(panel.find({ type: 'Input' }), null, 'no link')
    assert.equal(panel.find({ type: 'List', label: 'Guests approved' }), null)
  })

  test('lists the terminals here below it, and says why none can be shared', async () => {
    await open(VIEWS.live, { context: OTHER_WORKSPACE })
    assert.deepEqual(headings(), ['Fix the bug Live', 'other-project'])
    assert.ok(shows(/^In my-project\. Guests watching: 0\.$/))
    assert.ok(shows(ONE_AT_A_TIME))
    assert.deepEqual(
      panel.findAll({ type: 'ListItem' }).map(({ text }) => text.trim()),
      ['npm run dev', 'Terminal 2'],
    )
    assert.deepEqual(buttons(), ['Stop sharing'])
    const drawn = JSON.stringify(panel.tree())
    assert.ok(drawn.indexOf('Stop sharing') < drawn.indexOf('other-project'))
  })

  test('has the whole panel again once the host is back', async () => {
    await open(view)
    const before = panel.tree()
    assert.equal(panel.valueOf({ type: 'Input' }), LINK)
    await focus(OTHER_WORKSPACE)
    assert.equal(panel.find({ type: 'Input' }), null)
    assert.ok(shows('other-project'))
    await focus(WORKSPACE)
    assert.deepEqual(panel.tree(), before)
  })

  for (const [text, target, request] of [
    ['Approve', WAITING.id, 'guest.approve'],
    ['Deny', WAITING.id, 'guest.deny'],
    ['Copy', WITH_SUGGESTION.suggestion.id, 'suggestion.copy'],
    ['Dismiss', WITH_SUGGESTION.suggestion.id, 'suggestion.dismiss'],
  ] as const) {
    test(`takes ${text}, and stays on the screen`, async () => {
      await open(view, { context: OTHER_WORKSPACE, [request]: VIEWS.live })
      await panel.press(inside(target, text))
      assert.deepEqual(sent(), [[request, { id: target }]])
      assert.deepEqual(headings(), ['Fix the bug Live', 'other-project'])
    })
  }

  test('can be stopped, which frees the terminals here', async () => {
    await open(view, { context: OTHER_WORKSPACE, 'share.stop': VIEWS.idle })
    await panel.press(button('Stop sharing')!)
    assert.deepEqual(sent(), [['share.stop']])
    assert.deepEqual(headings(), ['Share a terminal', 'other-project'])
    assert.deepEqual(buttons(), ['Share', 'Share'])
    assert.ok(!shows(ONE_AT_A_TIME))
  })

  test('shows no costs of a Pinggy link, which it does not show either', async () => {
    await open(VIEWS.liveFast, { context: OTHER_WORKSPACE })
    assert.deepEqual(callouts(), [])
    assert.ok(!shows(/Pinggy/))
  })

  test('that waits for its link still offers the one through Pinggy', async () => {
    await open(VIEWS.startingSlowly, {
      context: OTHER_WORKSPACE,
      'share.useFastLink': VIEWS.startingFast,
      'share.stop': VIEWS.idle,
    })
    assert.deepEqual(headings(), ['Fix the bug', 'Cloudflare is slow right now', 'other-project'])
    assert.ok(shows(/^In my-project\.$/))
    assert.deepEqual(times(), [VIEWS.startingSlowly.requestedAt])
    assert.ok(shows(ONE_AT_A_TIME))
    assert.ok(shows('Terminal 2'))
    assert.deepEqual(buttons(), ['Get a link now', 'Cancel'])

    await panel.press(button('Get a link now')!)
    assert.equal(panel.find({ type: 'Spinner' })!.label, 'Opening the link through Pinggy')
    assert.deepEqual(headings(), ['Fix the bug', 'other-project'])
    await panel.press(button('Cancel')!)
    assert.deepEqual(sent(), [['share.useFastLink'], ['share.stop']])
    assert.deepEqual(buttons(), ['Share', 'Share'])
  })

  test('says nothing about a workspace that has no terminal', async () => {
    await open(VIEWS.live, { context: { ...OTHER_WORKSPACE, terminals: [] } })
    for (const [current, title] of [
      [VIEWS.live, 'Fix the bug Live'],
      [VIEWS.starting, 'Fix the bug'],
    ] as const) {
      await panel.post('share.changed', current)
      assert.deepEqual(headings(), [title])
      assert.ok(shows(/^In my-project\./))
      assert.ok(!shows(ONE_AT_A_TIME))
      assert.equal(panel.find({ type: 'EmptyState' }), null)
    }
  })

  test('is told apart by the id of its workspace, also when both have one name', async () => {
    await open(VIEWS.live, { context: { ...OTHER_WORKSPACE, displayName: 'my-project' } })
    assert.deepEqual(headings(), ['Fix the bug Live', 'my-project'])
    assert.equal(panel.find({ type: 'Input' }), null)
  })

  test('is drawn with the longest names and lists', async () => {
    const title = 'x'.repeat(512)
    const terminals = Array.from({ length: 50 }, (_, n) => ({ id: `term-${n}`, title }))
    const guests = Array.from({ length: 20 }, (_, n) => ({
      ...VIEWS.longestSuggestion.guests[0],
      id: `guest-${n}`,
      suggestion: { ...VIEWS.longestSuggestion.guests[0].suggestion, id: `suggestion-${n}` },
    }))
    const context = { ...OTHER_WORKSPACE, displayName: title, terminals }
    await open({ ...VIEWS.live, guests }, { context })
    assert.equal(panel.findAll({ type: 'ListItem' }).length, 70)
  })

  for (const [when, workspace, context] of [
    ['its workspace is not known', null, OTHER_WORKSPACE],
    ['that one has no id', view.terminal.workspace, { ...OTHER_WORKSPACE, workspaceId: undefined }],
    ['that one is none', view.terminal.workspace, null],
    [
      'that one is its own, renamed',
      view.terminal.workspace,
      { ...WORKSPACE, displayName: 'renamed' },
    ],
  ] satisfies [string, NonNullable<PluginView['terminal']>['workspace'], Workspace][]) {
    test(`keeps the whole panel when ${when}`, async () => {
      const current = { ...view, terminal: { ...view.terminal, workspace } }
      await open(current)
      const live = panel.tree()
      assert.equal(panel.valueOf({ type: 'Input' }), LINK)
      await focus(context)
      assert.deepEqual(panel.tree(), live)

      const { phase, link, startedAt, guests, fastLink } = VIEWS.startingSlowly
      await panel.post('share.changed', { ...current, phase, link, startedAt, guests, fastLink })
      assert.deepEqual(headings(), ['Fix the bug', 'Cloudflare is slow right now'])
      assert.ok(!shows(/^In my-project/))
      assert.deepEqual(buttons(), ['Get a link now', 'Cancel'])
    })
  }

  test('stops on the same screen as in its own', async () => {
    await open(VIEWS.stopping)
    const stopping = panel.tree()
    await focus(OTHER_WORKSPACE)
    assert.deepEqual(panel.tree(), stopping)
  })
})

test('a share that stops offers nothing to press', async () => {
  await open(VIEWS.stopping)
  assert.equal(panel.find({ type: 'Spinner' })!.label, 'Stopping the share')
  assert.deepEqual(buttons(), [])
})

describe('a request', () => {
  test('that is refused says why, until the next one', async () => {
    let start: Answer = refuse('Orca cannot read this terminal: no such terminal')
    await open(VIEWS.idle, { 'share.start': () => start() })
    await panel.press(button('Share')!)
    assert.deepEqual(callouts(), [
      ['danger', undefined, 'Orca cannot read this terminal: no such terminal'],
    ])
    assert.ok(shows('Share a terminal'))

    const second = pending()
    start = second.answer
    const pressing = panel.press(button('Share')!)
    await untilDrawn()
    assert.deepEqual(callouts(), [])
    second.resolve(VIEWS.starting)
    await pressing
    assert.ok(button('Cancel'))
  })

  test('in flight turns every control off, and a second press sends nothing', async () => {
    const stop = pending()
    await open(VIEWS.guests, { 'share.stop': stop.answer, 'guest.approve': VIEWS.live })
    const pressing = Promise.all([
      panel.press(button('Stop sharing')!),
      panel.press(button('Approve')!),
    ])
    await untilDrawn()
    const states = panel.findAll({ type: 'Button' }).map(({ disabled }) => disabled)
    assert.equal(states.length, 6)
    assert.ok(states.every(Boolean))
    assert.deepEqual(sent(), [['share.stop']])

    stop.resolve(VIEWS.idle)
    await pressing
    assert.deepEqual(sent(), [['share.stop']])
    assert.equal(button('Share')!.disabled, false)
  })
})

test('a view that the worker posts replaces the one on the screen', async () => {
  await open(VIEWS.idle)
  await panel.post('share.changed', VIEWS.live)
  assert.equal(panel.valueOf({ type: 'Input' }), LINK)
  await panel.post('share.changed', VIEWS.stopping)
  assert.equal(panel.find({ type: 'Input' }), null)
  await panel.post('share.changed', VIEWS.ended)
  assert.ok(shows('Share a terminal'))
})
