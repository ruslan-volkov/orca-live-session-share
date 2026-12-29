// @ts-check
import {
  atom,
  Badge,
  Button,
  Callout,
  EmptyState,
  env,
  Heading,
  Input,
  KeyValue,
  List,
  ListItem,
  on,
  plugin,
  read,
  RelativeTime,
  Row,
  set,
  Spinner,
  Stack,
  Text,
} from 'orca'
import { describeClient } from './client-description.mjs'

/** @typedef {import('./cloudflared-binary.mjs').BinaryState} BinaryState */
/** @typedef {import('./share.mjs').GuestView} GuestView */
/** @typedef {import('./share.mjs').Phase} Phase */
/** @typedef {import('./worker.mjs').PluginView} PluginView */
/** @typedef {import('orca').OrcaEvents['workspace.changed']['context']} Workspace */
/** @typedef {(props: { view: PluginView }) => import('orca').OrcaNode} Screen */

/**
 * @typedef {'loading' | 'unsupported' | 'install' | 'installing' | 'pick'
 *   | Exclude<Phase, 'idle'>} ScreenName
 */

/**
 * The latest view the worker sent, in an answer or in a post. Orca runs the panel again each time
 * it is shown, so what a person must see belongs in here.
 */
const view = atom(/** @type {PluginView | null} */ (null))
const workspace = atom(/** @type {Workspace} */ (null))
/** The request in flight. */
const busy = atom(/** @type {string | null} */ (null))
/** Why the last request was refused. */
const notice = atom(/** @type {string | null} */ (null))
const copiedLink = atom(/** @type {string | null} */ (null))

/** How long Pinggy keeps a free tunnel open. */
const PINGGY_LINK_MS = 60 * 60_000

/** @param {unknown} next A `PluginView`. */
function receive(next) {
  // Until now there was no view, so the notice can only say that loading it failed.
  if (!read(view)) set(notice, null)
  set(view, /** @type {PluginView} */ (next))
}

/**
 * Sends one request at a time. Resolves with whether the worker accepted it.
 * @param {string} name
 * @param {import('orca').JsonValue} [input]
 */
async function send(name, input) {
  if (read(busy)) return false
  set(busy, name)
  set(notice, null)
  try {
    receive(await plugin.request(name, input))
    return true
  } catch (/** @type {any} */ error) {
    set(notice, error.message)
    return false
  } finally {
    set(busy, null)
  }
}

/** @param {string} link */
async function copy(link) {
  if (await send('share.copyLink')) set(copiedLink, link)
}

/** @param {import('orca').PanelContext} context */
export function setup({ subscriptions }) {
  subscriptions.push(
    plugin.on('share.changed', receive),
    on('workspace.changed', ({ context }) => set(workspace, context)),
  )
  send('share.view')
}

/** A button that sends a request, so it is off while one is in flight. */
const Action = (/** @type {import('orca').ButtonProps} */ props) => (
  <Button {...props} disabled={read(busy) !== null} />
)

function Loading() {
  return read(notice) ? (
    <Action icon="refresh" onPress={() => send('share.view')}>
      Try again
    </Action>
  ) : (
    <Spinner label="Loading" />
  )
}

function Unsupported() {
  return (
    <Callout tone="warning" title="Sharing is not available on this computer">
      <Text>Live Session Share needs macOS or Linux on an x64 or arm64 processor.</Text>
    </Callout>
  )
}

/** @type {Screen} */
function Install({ view: { tunnel, installError } }) {
  const { version, downloadUrl, downloadBytes } =
    /** @type {Extract<BinaryState, { state: 'missing' }>} */ (tunnel)
  const [, repository] = downloadUrl.match(/^https:\/\/([^/]+\/[^/]+\/[^/]+)/) ?? []
  return (
    <>
      <Heading level={2}>Set up sharing</Heading>
      <Text muted>
        Guests reach your terminal through a public link, which Cloudflare's cloudflared program
        opens. Live Session Share downloads its own copy and checks it before every use.
      </Text>
      <KeyValue
        label="Download"
        items={[
          { label: 'Version', value: version },
          { label: 'Size', value: `${Math.round(downloadBytes / 1e6)} MB` },
          { label: 'From', value: repository ?? downloadUrl },
        ]}
      />
      {installError && (
        <Callout tone="danger">
          <Text>{installError}</Text>
        </Callout>
      )}
      <Action icon="download" variant="solid" tone="accent" onPress={() => send('tunnel.install')}>
        Install cloudflared
      </Action>
    </>
  )
}

/** @type {Screen} */
function Pick({ view: { lastError } }) {
  return (
    <>
      <Heading level={2}>Share a terminal</Heading>
      <Text muted>
        Guests open a link in their browser and see the terminal's text, read-only. Nobody sees
        anything until you approve them.
      </Text>
      {lastError && (
        <Callout tone="warning" title="The last share ended">
          <Text>{lastError.message}</Text>
        </Callout>
      )}
      <Terminals />
    </>
  )
}

function Terminals() {
  const focused = read(workspace)
  if (!focused) {
    return (
      <EmptyState
        icon="folder"
        title="No workspace is open"
        description="Open a workspace to share one of its terminals."
      />
    )
  }
  if (focused.terminals.length === 0) {
    return (
      <EmptyState
        icon="terminal"
        title="No terminal is open"
        description={`Open a terminal in ${focused.displayName} to share it.`}
      />
    )
  }
  const terminals = focused.terminals.map(({ id, title }, index) => ({
    terminalId: id,
    title: title?.trim() || `Terminal ${index + 1}`,
  }))
  return (
    <Stack gap="xs">
      <Heading level={3}>{focused.displayName}</Heading>
      <List label="Terminals">
        {terminals.map(({ terminalId, title }) => (
          <ListItem key={terminalId} icon="terminal">
            <Row justify="between">
              <Text truncate>{title}</Text>
              <Action
                size="xs"
                tooltip={title}
                onPress={() => send('share.start', { terminalId, title })}
              >
                Share
              </Action>
            </Row>
          </ListItem>
        ))}
      </List>
    </Stack>
  )
}

/** A heading that breaks a long word, such as a path. A plain `Heading` lets it overflow. */
const Title = (/** @type {import('orca').WithChildren} */ { children }) => (
  <Heading level={2}>
    <Text weight="semibold">{children}</Text>
  </Heading>
)

/** @type {Screen} */
function Starting({ view }) {
  return (
    <>
      <Title>{view.terminal?.title}</Title>
      {view.fastLink.state === 'opening' ? (
        <OpeningThroughPinggy />
      ) : (
        <OpeningThroughCloudflare view={view} />
      )}
      <Action onPress={() => send('share.stop')}>Cancel</Action>
    </>
  )
}

/** @type {Screen} */
function OpeningThroughCloudflare({ view: { requestedAt, fastLink } }) {
  return (
    <>
      <Spinner label="Opening the public link" />
      <Text muted>
        Cloudflare is publishing the link. This usually takes a few seconds. At busy hours it can
        take several minutes.
      </Text>
      {requestedAt && (
        <Text muted size="xs">
          Started <RelativeTime at={requestedAt} />
        </Text>
      )}
      {fastLink.state === 'failed' && (
        <Callout tone="warning" title="Pinggy did not open a link">
          <Text>{fastLink.message}</Text>
          <Text>The share is still waiting for the Cloudflare link.</Text>
        </Callout>
      )}
      {(fastLink.state === 'offered' || fastLink.state === 'failed') && <FastLinkOffer />}
    </>
  )
}

const OpeningThroughPinggy = () => (
  <>
    <Spinner label="Opening the link through Pinggy" />
    <Text muted>This takes a few seconds.</Text>
  </>
)

/** The host reads what the link costs before the button that opens it. */
function FastLinkOffer() {
  return (
    <Stack gap="sm">
      <Heading level={3}>Cloudflare is slow right now</Heading>
      <Text>Pinggy, another tunnel service, can open a link in a few seconds.</Text>
      <List label="What a Pinggy link costs">
        <ListItem>
          <Text>
            Guests first see a Pinggy warning page, which shows your public IP address. The link
            contains it too.
          </Text>
        </ListItem>
        <ListItem>
          <Text>The link stops after 60 minutes.</Text>
        </ListItem>
        <ListItem>
          <Text>Pinggy relays the terminal text and can read it.</Text>
        </ListItem>
      </List>
      <Text muted size="xs">
        It uses this computer's ssh program. Nothing is installed and no account is needed.
      </Text>
      <Action variant="solid" tone="accent" onPress={() => send('share.useFastLink')}>
        Get a link now
      </Action>
    </Stack>
  )
}

/** @type {Screen} */
function Live({ view: { terminal, link, startedAt, guests, via } }) {
  const waiting = guests.filter(({ status }) => status === 'pending')
  const approved = guests.filter(({ status }) => status === 'approved')
  return (
    <>
      <Stack gap="xs">
        <Title>
          {terminal?.title} <Badge tone="success">Live</Badge>
        </Title>
        {startedAt && (
          <Text muted size="xs">
            Read-only. Started <RelativeTime at={startedAt} />
          </Text>
        )}
      </Stack>
      {link && <ShareLink link={link} />}
      {via === 'pinggy' && startedAt && <PinggyLimits startedAt={startedAt} />}
      {waiting.length > 0 && <Waiting guests={waiting} />}
      {approved.length > 0 && <Approved guests={approved} />}
      {guests.length === 0 && (
        <Text muted>
          No guests right now. People who open the link and ask to join appear here.
        </Text>
      )}
      <Action icon="stop" tone="danger" onPress={() => send('share.stop')}>
        Stop sharing
      </Action>
    </>
  )
}

/** @param {{ startedAt: number }} props */
function PinggyLimits({ startedAt }) {
  const end = new Date(startedAt + PINGGY_LINK_MS)
  const time = end.toLocaleTimeString(env.locale, { hour: 'numeric', minute: '2-digit' })
  return (
    <Callout tone="warning" title="This link goes through Pinggy">
      <Text>Guests first see a Pinggy warning page, which shows your public IP address.</Text>
      <Text>{`The link stops at ${time}.`}</Text>
    </Callout>
  )
}

/** @param {{ link: string }} props */
function ShareLink({ link }) {
  const isCopied = read(copiedLink) === link
  return (
    <Stack gap="sm">
      <Input label="Link for guests" value={link} />
      <Action
        icon={isCopied ? 'check' : 'copy'}
        variant="solid"
        tone="accent"
        onPress={() => copy(link)}
      >
        {isCopied ? 'Copied' : 'Copy link'}
      </Action>
    </Stack>
  )
}

/** @param {{ guests: GuestView[] }} props */
function Waiting({ guests }) {
  return (
    <Stack gap="xs">
      <Heading level={3}>Waiting for your approval</Heading>
      <Text muted size="xs">
        Guests choose their own name. Approve only people you expect.
      </Text>
      <List label="Guests waiting">
        {guests.map((guest) => (
          <ListItem key={guest.id}>
            <Text>{guest.name}</Text>
            <Text muted size="xs">
              {describeClient(guest)}
            </Text>
            <Text muted size="xs">
              Asked <RelativeTime at={guest.requestedAt} />
            </Text>
            <Row gap="xs">
              <Action
                size="xs"
                tone="success"
                onPress={() => send('guest.approve', { id: guest.id })}
              >
                Approve
              </Action>
              <Action size="xs" onPress={() => send('guest.deny', { id: guest.id })}>
                Deny
              </Action>
            </Row>
          </ListItem>
        ))}
      </List>
    </Stack>
  )
}

/** @param {{ guests: GuestView[] }} props */
function Approved({ guests }) {
  return (
    <Stack gap="xs">
      <Heading level={3}>Guests</Heading>
      <List label="Guests approved">
        {guests.map((guest) => (
          <ListItem key={guest.id}>
            <Row justify="between">
              <Text>{guest.name}</Text>
              {guest.connections > 0 ? <Badge tone="success">Watching</Badge> : <Badge>Away</Badge>}
            </Row>
            <Row justify="between">
              <Text muted size="xs">
                {describeClient(guest)}
              </Text>
              <Action size="xs" onPress={() => send('guest.kick', { id: guest.id })}>
                Remove
              </Action>
            </Row>
          </ListItem>
        ))}
      </List>
    </Stack>
  )
}

/** @type {Record<ScreenName, Screen>} */
const SCREENS = {
  loading: Loading,
  unsupported: Unsupported,
  install: Install,
  installing: () => <Spinner label="Downloading cloudflared" />,
  pick: Pick,
  starting: Starting,
  live: Live,
  stopping: () => <Spinner label="Stopping the share" />,
}

/** @type {Record<BinaryState['state'], ScreenName>} */
const IDLE_SCREENS = {
  unsupported: 'unsupported',
  missing: 'install',
  installing: 'installing',
  ready: 'pick',
}

/**
 * @param {PluginView | null} current
 * @returns {ScreenName}
 */
function screenOf(current) {
  if (!current) return 'loading'
  return current.phase === 'idle' ? IDLE_SCREENS[current.tunnel.state] : current.phase
}

export default function Panel() {
  const current = read(view)
  const problem = read(notice)
  const Screen = SCREENS[screenOf(current)]
  return (
    <Stack>
      {problem && (
        <Callout tone="danger">
          <Text>{problem}</Text>
        </Callout>
      )}
      {/* Only `Loading` is drawn without a view, and it reads none. */}
      <Screen view={/** @type {PluginView} */ (current)} />
    </Stack>
  )
}
