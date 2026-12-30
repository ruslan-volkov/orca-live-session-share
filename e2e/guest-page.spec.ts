import { expect } from '@playwright/test'
import type { Locator, Page, WebSocketRoute } from '@playwright/test'
import { test } from './host.ts'
import type { Host } from './host.ts'

/** What the fake Orca's terminal shows until a test prints something else. */
const FIRST_TEXT = '$ ready'

const statusOf = (page: Page) => page.getByRole('status')
const terminalOf = (page: Page) => page.getByLabel('Shared terminal')
const nameField = (page: Page) =>
  page.getByRole('textbox', { name: 'Your name, shown to the host' })
const joinButton = (page: Page) => page.getByRole('button', { name: 'Ask to join' })
const suggestionField = (page: Page) =>
  page.getByRole('textbox', { name: 'Suggest a prompt to the host' })
const sendButton = (page: Page) => page.getByRole('button', { name: 'Send' })

/**
 * Presses the button again until the page has asked. On a busy computer, Firefox sometimes gives a
 * page that has just opened the mouseup of a click without its mousedown, so nothing is pressed.
 */
async function askToJoin(page: Page, name = 'Ana') {
  await nameField(page).fill(name)
  await expect(async () => {
    if (await joinButton(page).isVisible()) await joinButton(page).click({ timeout: 2_000 })
    await expect(statusOf(page)).toHaveText('Waiting for the host', { timeout: 2_000 })
  }).toPass({ timeout: 10_000 })
}

/** Opens the link as a guest whom the host approves. */
async function watch(page: Page, host: Host, { name = 'Ana', link = host.link } = {}) {
  await page.goto(link)
  await askToJoin(page, name)
  await host.approve(name)
  await expect(terminalOf(page)).toHaveText(FIRST_TEXT)
}

test('a guest asks to join, waits, and watches once approved', async ({ page, host }) => {
  host.print('$ npm test', '297 passing')
  await page.goto(host.link)
  await expect(page.getByRole('heading')).toHaveText('Live Session Share')
  await askToJoin(page, 'Ana')
  await expect(page.getByText('The host has been asked to let you in.')).toBeVisible()
  await expect(joinButton(page)).toBeHidden()
  await expect(terminalOf(page)).toBeHidden()

  await host.approve('Ana')
  await expect(statusOf(page)).toHaveText('Live, read-only')
  await expect(page.getByRole('heading')).toHaveText('Fix the bug')
  await expect(terminalOf(page)).toBeVisible()
  await expect(terminalOf(page)).toHaveText('$ npm test\n297 passing')

  host.print('$ cat page.html', '<b>bold</b> &amp;')
  await expect(terminalOf(page)).toHaveText('$ cat page.html\n<b>bold</b> &amp;')
})

test('a removed guest is told so and sees no more, while another watches on', async ({
  page,
  context,
  host,
}) => {
  const other = await context.newPage()
  await watch(page, host, { name: 'Ana' })
  await watch(other, host, { name: 'Bo' })

  await host.remove('Ana')
  await expect(page.getByText('The host removed you from this share.')).toBeVisible()
  await expect(page.getByText(FIRST_TEXT)).toHaveCount(0)

  host.print('$ cat secret')
  await expect(terminalOf(other)).toHaveText('$ cat secret')
  await expect(statusOf(page)).toHaveText('Ended')
  await expect(page.getByText('$ cat secret')).toHaveCount(0)
})

test('a guest is told when the host stops sharing', async ({ page, host }) => {
  await watch(page, host)
  await host.stop()
  await expect(page.getByText('The host stopped sharing.')).toBeVisible()
  await expect(statusOf(page)).toHaveText('Ended')
  await expect(page.getByText(FIRST_TEXT)).toHaveCount(0)
})

test('a denied guest stays refused in that tab, and can ask again from a new one', async ({
  page,
  context,
  host,
}) => {
  await page.goto(host.link)
  await askToJoin(page, 'Ana')
  await host.deny('Ana')
  await expect(page.getByText('The host did not let you in.')).toBeVisible()

  await page.reload()
  await expect(page.getByText('The host did not let you in.')).toBeVisible()
  await expect(statusOf(page)).toHaveText('Ended')

  const newTab = await context.newPage()
  await newTab.goto(host.link)
  await askToJoin(newTab, 'Ana')
})

test('a service that relays the share cannot read what the two sides say', async ({
  page,
  host,
  network,
}) => {
  host.print('$ cat plan.md')
  await page.goto(network.link)
  await askToJoin(page, 'Anastasia')
  await host.approve('Anastasia')
  await expect(page.getByRole('heading')).toHaveText('Fix the bug')
  await expect(terminalOf(page)).toHaveText('$ cat plan.md')
  await suggestionField(page).fill('run the linter')
  await sendButton(page).click()
  await expect(page.getByText('The host has your suggestion.')).toBeVisible()
  const guestId = await page.evaluate(() => sessionStorage.getItem('guest-id')!)
  await host.stop()
  await expect(page.getByText('The host stopped sharing.')).toBeVisible()

  const { streams, messages } = network.recording()
  const holds = (relayed: Buffer[], text: string | Buffer) =>
    relayed.filter((bytes) => bytes.includes(text)).length
  expect(holds(streams, new URL(host.link).searchParams.get('k')!)).toBeGreaterThan(0)
  const normalClosure = Buffer.from([1000 >> 8, 1000 & 0xff])
  expect(
    messages.filter((message) => message.equals(normalClosure)),
    'one each way',
  ).toHaveLength(2)

  for (const secret of ['Anastasia', guestId, 'Fix the bug', 'plan.md', 'run the linter']) {
    expect(holds([...streams, ...messages], secret), secret).toBe(0)
  }
  // The guest page is among the streams, and it names every reason.
  expect(holds(messages, 'stopped')).toBe(0)
})

test('a link with a wrong token shows no form to join with', async ({ page, host }) => {
  const link = new URL(host.link)
  link.searchParams.set('k', '0'.repeat(48))
  const response = await page.goto(link.href)
  expect(response?.status()).toBe(404)
  await expect(page.getByText('Not found')).toBeVisible()
  await expect(nameField(page)).toHaveCount(0)
  await expect(joinButton(page)).toHaveCount(0)
})

test('a guest who opens the link on http moves to the same address on https', async ({
  page,
  host,
}) => {
  const visited: string[] = []
  const sockets: string[] = []
  page.on('websocket', (socket) => sockets.push(socket.url()))
  await page.route('**://share.example/**', async (route) => {
    visited.push(route.request().url())
    await route.fulfill({ response: await route.fetch({ url: host.link }) })
  })
  // The page asks to join at once when it has a name, so this shows that it does not on http.
  await page.addInitScript(() => {
    if (location.protocol === 'http:') sessionStorage.setItem('guest-name', 'Ana')
  })

  const { search } = new URL(host.link)
  await page.goto(`http://share.example/${search}`)
  await expect(nameField(page)).toBeVisible()
  await expect(page).toHaveURL(`https://share.example/${search}`)
  expect(visited).toEqual([`http://share.example/${search}`, `https://share.example/${search}`])
  expect(sockets).toEqual([])
})

test('a guest who loses the connection is told so, then watches on without asking', async ({
  page,
  host,
  network,
}) => {
  await watch(page, host, { link: network.link })
  network.cut()
  await expect(statusOf(page)).toHaveText('Connection lost. Reconnecting')
  await expect(terminalOf(page)).toHaveText(FIRST_TEXT)

  host.print('$ back')
  network.restore()
  await expect(statusOf(page)).toHaveText('Live, read-only')
  await expect(terminalOf(page)).toHaveText('$ back')
})

test('each connection of a guest has a key of its own', async ({ page, host, network }) => {
  const keys: (string | null)[] = []
  page.on('websocket', (socket) => keys.push(new URL(socket.url()).searchParams.get('g')))
  await watch(page, host, { link: network.link })
  network.cut()
  await expect(statusOf(page)).toHaveText('Connection lost. Reconnecting')
  network.restore()
  await expect(statusOf(page)).toHaveText('Live, read-only')
  expect(keys.length).toBeGreaterThan(1)
  expect(new Set(keys).size).toBe(keys.length)
})

/** Makes encryption take a millisecond for each byte, so that a short message could pass a long one. */
const slowDownCrypto = (page: Page) =>
  page.addInitScript(() => {
    for (const name of ['encrypt', 'decrypt'] as const) {
      const run = SubtleCrypto.prototype[name]
      SubtleCrypto.prototype[name] = async function (algorithm, key, data) {
        await new Promise((resolve) => setTimeout(resolve, data.byteLength))
        return run.call(this, algorithm, key, data)
      }
    }
  })

test('a share that ends right after a burst of screens says so, and the page stays there', async ({
  page,
  context,
  host,
  network,
}) => {
  const other = await context.newPage()
  let connections = 0
  page.on('websocket', () => connections++)
  await slowDownCrypto(page)
  await watch(page, host, { name: 'Ana', link: network.link })
  await watch(other, host, { name: 'Bo' })

  network.hold()
  for (const line of ['one', 'two', 'three']) {
    host.print(line, '-'.repeat(200))
    await expect(terminalOf(other)).toContainText(line)
  }
  await host.stop()
  await expect(page.getByText('The host stopped sharing.')).toBeVisible()

  // Longer than the page waits before it connects again.
  await page.waitForTimeout(1_500)
  await expect(statusOf(page)).toHaveText('Ended')
  await expect(page.getByText('The host stopped sharing.')).toBeVisible()
  expect(connections).toBe(1)
})

test('a message that the page cannot open is not shown, and the page connects again', async ({
  page,
  host,
}) => {
  const sockets: WebSocketRoute[] = []
  await page.routeWebSocket('**/ws?*', (socket) => {
    socket.connectToServer()
    sockets.push(socket)
  })
  await watch(page, host)
  const forged = JSON.stringify({ t: 'screen', lines: ['$ forged'] })
  for (const message of [forged, Buffer.from(forged)]) {
    sockets.at(-1)!.send(message)
    await expect(statusOf(page)).toHaveText('Connection lost. Reconnecting')
    await expect(terminalOf(page)).toHaveText(FIRST_TEXT)
    await expect(statusOf(page)).toHaveText('Live, read-only')
  }
  expect(sockets).toHaveLength(3)
})

test('a guest is told that the share may have ended when the host stays away', async ({
  page,
  host,
  network,
}) => {
  /** Skips the page's waits between its attempts, which take up to 15 s each. */
  const retryUntil = (status: string) =>
    expect(async () => {
      await page.clock.fastForward(15_000)
      await expect(statusOf(page)).toContainText(status, { timeout: 100 })
    }).toPass()

  await page.clock.install()
  await watch(page, host, { link: network.link })
  network.cut()
  await retryUntil('The share may have ended.')
  network.restore()
  await retryUntil('Live, read-only')
})

/** Which end of a long text the guest sees. Browsers round the scroll position by a pixel. */
const visibleEnd = (terminal: Locator) =>
  terminal.evaluate(({ scrollTop, scrollHeight, clientHeight }) => {
    if (scrollTop === 0) return 'oldest'
    return scrollHeight - clientHeight - scrollTop < 2 ? 'newest' : 'neither'
  })

test('the newest line stays in view, unless the guest scrolled up', async ({ page, host }) => {
  const terminal = terminalOf(page)
  const printLines = async (first: number, last: number) => {
    const lines = Array.from({ length: last - first + 1 }, (_, i) => `line ${first + i}`)
    host.print(...lines)
    await expect(terminal).toHaveText(lines.join('\n'))
  }
  const scrollTo = async (end: 'oldest' | 'newest') => {
    await terminal.hover()
    await page.mouse.wheel(0, end === 'oldest' ? -100_000 : 100_000)
    await expect.poll(() => visibleEnd(terminal)).toBe(end)
    // A browser tells the page about a scroll before it runs the next animation frame.
    await page.evaluate(() => new Promise(requestAnimationFrame))
  }

  await watch(page, host)
  await printLines(1, 200)
  await expect.poll(() => visibleEnd(terminal)).toBe('newest')

  await scrollTo('oldest')
  await printLines(11, 210)
  expect(await visibleEnd(terminal)).toBe('oldest')

  await scrollTo('newest')
  await printLines(21, 230)
  await expect.poll(() => visibleEnd(terminal)).toBe('newest')
})

/** The messages that the page sends, which only the host can read. */
function messagesFrom(page: Page) {
  const messages: (string | Buffer)[] = []
  page.on('websocket', (socket) => socket.on('framesent', ({ payload }) => messages.push(payload)))
  return messages
}

test('the form for a suggestion shows only while the guest watches', async ({ page, host }) => {
  await page.goto(host.link)
  await expect(nameField(page)).toBeVisible()
  await expect(suggestionField(page)).toBeHidden()
  await expect(sendButton(page)).toBeHidden()

  await askToJoin(page, 'Ana')
  await expect(suggestionField(page)).toBeHidden()

  await host.approve('Ana')
  await expect(terminalOf(page)).toHaveText(FIRST_TEXT)
  await expect(suggestionField(page)).toBeVisible()
  await expect(suggestionField(page)).toBeEditable()
  await expect(suggestionField(page)).toHaveAttribute('maxlength', '500')
  await expect(sendButton(page)).toBeEnabled()

  await host.remove('Ana')
  await expect(statusOf(page)).toHaveText('Ended')
  await expect(suggestionField(page)).toBeHidden()
  await expect(sendButton(page)).toBeHidden()
})

test('a guest suggests a prompt, and is told what the host did with it', async ({ page, host }) => {
  await watch(page, host)
  await suggestionField(page).fill('  run the\ttests  ')
  await suggestionField(page).press('Enter')
  await expect(page.getByText('The host has your suggestion.')).toBeVisible()
  await expect(suggestionField(page)).toBeDisabled()
  await expect(suggestionField(page)).toHaveValue('')
  await expect(sendButton(page)).toBeDisabled()
  expect(await host.suggestions()).toEqual([
    { from: 'Ana', text: 'run the tests', status: 'pending' },
  ])

  await host.readAndCopy('Ana')
  expect(host.clipboard).toEqual(['run the tests'])
  await expect(page.getByText('The host copied your suggestion.')).toBeVisible()
  await expect(suggestionField(page)).toBeEditable()
  await expect(sendButton(page)).toBeEnabled()

  await suggestionField(page).fill('run the linter')
  await sendButton(page).click()
  await expect(page.getByText('The host has your suggestion.')).toBeVisible()
  expect(await host.suggestions()).toEqual([
    { from: 'Ana', text: 'run the linter', status: 'pending' },
  ])

  await host.dismiss('Ana')
  await expect(page.getByText('The host dismissed your suggestion.')).toBeVisible()
  await expect(suggestionField(page)).toBeEditable()
  await expect(sendButton(page)).toBeEnabled()
  expect(await host.suggestions()).toEqual([])
  expect(host.clipboard).toEqual(['run the tests'])
  await expect(statusOf(page)).toHaveText('Live, read-only')
})

test('an empty or blank field sends nothing', async ({ page, host }) => {
  const messages = messagesFrom(page)
  await watch(page, host)
  await suggestionField(page).press('Enter')
  await sendButton(page).click()
  await suggestionField(page).fill('   ')
  await suggestionField(page).press('Enter')
  await sendButton(page).click()
  await expect(suggestionField(page)).toHaveValue('   ')

  await suggestionField(page).fill('now something')
  await sendButton(page).click()
  await expect(page.getByText('The host has your suggestion.')).toBeVisible()
  expect(messages, 'the hello of Ana and one suggestion').toHaveLength(2)
  expect(await host.suggestions()).toEqual([
    { from: 'Ana', text: 'now something', status: 'pending' },
  ])
})

test('a guest who reloads the page finds the suggestion still with the host', async ({
  page,
  host,
}) => {
  await watch(page, host)
  await suggestionField(page).fill('run the tests')
  await sendButton(page).click()
  await expect(page.getByText('The host has your suggestion.')).toBeVisible()

  await page.reload()
  await expect(terminalOf(page)).toHaveText(FIRST_TEXT)
  await expect(page.getByText('The host has your suggestion.')).toBeVisible()
  await expect(suggestionField(page)).toBeDisabled()
  await expect(sendButton(page)).toBeDisabled()

  await host.readAndCopy('Ana')
  await expect(page.getByText('The host copied your suggestion.')).toBeVisible()
  await expect(suggestionField(page)).toBeEditable()

  await page.reload()
  await expect(terminalOf(page)).toHaveText(FIRST_TEXT)
  await expect(suggestionField(page)).toBeEditable()
  await expect(sendButton(page)).toBeEnabled()
  await expect(page.getByText('The host copied your suggestion.')).toBeHidden()
})

test('a guest who loses the connection cannot send, and keeps what was typed', async ({
  page,
  host,
  network,
}) => {
  const messages = messagesFrom(page)
  await watch(page, host, { link: network.link })
  await suggestionField(page).fill('half a thou')
  network.cut()
  await expect(statusOf(page)).toHaveText('Connection lost. Reconnecting')
  await expect(sendButton(page)).toBeDisabled()
  await expect(page.getByText('You can send when the connection is back.')).toBeVisible()
  await expect(suggestionField(page)).toBeVisible()
  await expect(suggestionField(page)).toBeEditable()
  await suggestionField(page).press('End')
  await suggestionField(page).pressSequentially('ght')
  await suggestionField(page).press('Enter')
  await expect(suggestionField(page)).toHaveValue('half a thought')

  network.restore()
  await expect(statusOf(page)).toHaveText('Live, read-only')
  await expect(sendButton(page)).toBeEnabled()
  await expect(page.getByText('You can send when the connection is back.')).toBeHidden()
  await expect(suggestionField(page)).toHaveValue('half a thought')
  expect(messages, 'one hello for each connection').toHaveLength(2)
  expect(await host.suggestions()).toEqual([])

  await sendButton(page).click()
  await expect(page.getByText('The host has your suggestion.')).toBeVisible()
  expect(await host.suggestions()).toEqual([
    { from: 'Ana', text: 'half a thought', status: 'pending' },
  ])
})

test('a suggestion that waits survives a lost connection, and the field stays off', async ({
  page,
  host,
  network,
}) => {
  await watch(page, host, { link: network.link })
  await suggestionField(page).fill('run the tests')
  await sendButton(page).click()
  await expect(suggestionField(page)).toBeDisabled()

  network.cut()
  await expect(statusOf(page)).toHaveText('Connection lost. Reconnecting')
  await expect(suggestionField(page)).toBeDisabled()
  await expect(page.getByText('The host has your suggestion.')).toBeVisible()
  await host.dismiss('Ana')
  network.restore()
  await expect(statusOf(page)).toHaveText('Live, read-only')
  await expect(suggestionField(page)).toBeEditable()
  await expect(sendButton(page)).toBeEnabled()
  await expect(page.getByText('The host has your suggestion.')).toBeHidden()
})

test('a second send before the host answers the first loses no text', async ({ page, host }) => {
  await slowDownCrypto(page)
  await watch(page, host)
  // Both happen in one task of the page, so the host's answer to the first comes after the second.
  await suggestionField(page).evaluate((field: HTMLInputElement) => {
    field.value = 'run the tests, then the linter'
    field.form!.requestSubmit()
    field.value = 'run the tests'
    field.form!.requestSubmit()
  })
  await expect(page.getByText('The host has your suggestion.')).toBeVisible()
  expect(await host.suggestions()).toEqual([
    { from: 'Ana', text: 'run the tests, then the linter', status: 'pending' },
  ])
  await expect(suggestionField(page)).toHaveValue('run the tests')

  await host.dismiss('Ana')
  await expect(suggestionField(page)).toBeEditable()
  await expect(suggestionField(page)).toHaveValue('run the tests')
})

test('a suggestion from another tab of the same guest leaves the draft in this one', async ({
  page,
  context,
  host,
}) => {
  await watch(page, host)
  const saved = await page.evaluate(() => ({ ...sessionStorage }))
  const other = await context.newPage()
  await other.addInitScript((items) => Object.assign(sessionStorage, items), saved)
  await other.goto(host.link)
  await expect(terminalOf(other)).toHaveText(FIRST_TEXT)

  await suggestionField(page).fill('my draft')
  await suggestionField(other).fill('run the tests')
  await sendButton(other).click()
  for (const tab of [page, other]) {
    await expect(tab.getByText('The host has your suggestion.')).toBeVisible()
    await expect(suggestionField(tab)).toBeDisabled()
  }
  await expect(suggestionField(page)).toHaveValue('my draft')
  await expect(suggestionField(other)).toHaveValue('')
  expect(await host.suggestions()).toEqual([
    { from: 'Ana', text: 'run the tests', status: 'pending' },
  ])
})
