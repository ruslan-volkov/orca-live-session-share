import { expect } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { test } from './host.ts'
import type { Host } from './host.ts'

/** What the fake Orca's terminal shows until a test prints something else. */
const FIRST_TEXT = '$ ready'

const statusOf = (page: Page) => page.getByRole('status')
const terminalOf = (page: Page) => page.getByLabel('Shared terminal')
const nameField = (page: Page) =>
  page.getByRole('textbox', { name: 'Your name, shown to the host' })
const joinButton = (page: Page) => page.getByRole('button', { name: 'Ask to join' })

async function askToJoin(page: Page, name = 'Ana') {
  await nameField(page).fill(name)
  await joinButton(page).click()
  await expect(statusOf(page)).toHaveText('Waiting for the host')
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

test('a link with a wrong token shows no form to join with', async ({ page, host }) => {
  const link = new URL(host.link)
  link.searchParams.set('k', '0'.repeat(48))
  const response = await page.goto(link.href)
  expect(response?.status()).toBe(404)
  await expect(page.getByText('Not found')).toBeVisible()
  await expect(nameField(page)).toHaveCount(0)
  await expect(joinButton(page)).toHaveCount(0)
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
