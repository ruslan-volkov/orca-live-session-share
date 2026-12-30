import {
  atom,
  Badge,
  Box,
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
import type {
  ButtonProps,
  OrcaEvents,
  OrcaNode,
  PanelContext,
  PluginRequestArgs,
  PluginRequestOutput,
  PluginRequests,
  WithChildren,
} from 'orca'
import { describeClient } from './client-description.ts'
import type { BinaryState } from './cloudflared-binary.ts'
import type { PluginView } from './protocol.ts'
import type { GuestView, Phase, Suggestion } from './share.ts'

export type Workspace = OrcaEvents['workspace.changed']['context']
export type Screen = (props: { view: PluginView }) => OrcaNode
export type ScreenName =
  | 'loading'
  | 'unsupported'
  | 'install'
  | 'installing'
  | 'pick'
  | 'startingElsewhere'
  | 'liveElsewhere'
  | Exclude<Phase, 'idle'>

/**
 * The latest view the worker sent, in an answer or in a post. Orca runs the panel again each time
 * it is shown, so what a person must see belongs in here.
 */
const view = atom<PluginView | null>(null)
const workspace = atom<Workspace>(null)
/** The request in flight. */
const busy = atom<string | null>(null)
/** Why the last request was refused. */
const notice = atom<string | null>(null)
const copiedLink = atom<string | null>(null)

/** How long Pinggy keeps a free tunnel open. */
const PINGGY_LINK_MS = 60 * 60_000

function receive(next: PluginView) {
  // Until now there was no view, so the notice can only say that loading it failed.
  if (!read(view)) set(notice, null)
  set(view, next)
}

/** Sends one request at a time. Resolves with whether the worker accepted it. */
async function send<K extends keyof PluginRequests>(name: K, ...args: PluginRequestArgs<K>) {
  if (read(busy)) return false
  set(busy, name)
  set(notice, null)
  try {
    // TypeScript cannot resolve the answer of a generic name. This type covers every request, so
    // one that answers with something other than a view fails here.
    receive((await plugin.request(name, ...args)) as PluginRequestOutput<keyof PluginRequests>)
    return true
  } catch (error: any) {
    set(notice, error.message)
    return false
  } finally {
    set(busy, null)
  }
}

async function copy(link: string) {
  if (await send('share.copyLink')) set(copiedLink, link)
}

export function setup({ subscriptions }: PanelContext) {
  subscriptions.push(
    plugin.on('share.changed', receive),
    on('workspace.changed', ({ context }) => set(workspace, context)),
  )
  void send('share.view')
}

/** A button that sends a request, so it is off while one is in flight. */
const Action = (props: ButtonProps) => <Button {...props} disabled={read(busy) !== null} />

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

function Install({ view: { tunnel, installError } }: { view: PluginView }) {
  const { version, downloadUrl, downloadBytes } = tunnel as Extract<
    BinaryState,
    { state: 'missing' }
  >
  const repository = downloadUrl.split('/').slice(2, 5).join('/')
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
          { label: 'From', value: repository },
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

function Pick({ view: { lastError } }: { view: PluginView }) {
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

const titled = (terminals: NonNullable<Workspace>['terminals']) =>
  terminals.map(({ id, title }, index) => ({
    terminalId: id,
    title: title?.trim() || `Terminal ${index + 1}`,
  }))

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
  return (
    <Stack gap="xs">
      <Heading level={3}>{focused.displayName}</Heading>
      <List label="Terminals">
        {titled(focused.terminals).map(({ terminalId, title }) => (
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

function TerminalsHere() {
  const focused = read(workspace)
  if (!focused || focused.terminals.length === 0) return null
  return (
    <Stack gap="xs">
      <Heading level={3}>{focused.displayName}</Heading>
      <Text muted size="xs">
        One share runs at a time. Stop the current one to share a terminal here.
      </Text>
      <List label="Terminals">
        {titled(focused.terminals).map(({ terminalId, title }) => (
          <ListItem key={terminalId} icon="terminal">
            <Text truncate>{title}</Text>
          </ListItem>
        ))}
      </List>
    </Stack>
  )
}

/** A heading that breaks a long word, such as a path. A plain `Heading` lets it overflow. */
const Title = ({ children }: WithChildren) => (
  <Heading level={2}>
    <Text weight="semibold">{children}</Text>
  </Heading>
)

function Starting({ view }: { view: PluginView }) {
  return (
    <>
      <Title>{view.terminal?.title}</Title>
      <Opening view={view} />
    </>
  )
}

function StartingElsewhere({ view }: { view: PluginView }) {
  return (
    <>
      <Stack gap="xs">
        <Title>{view.terminal?.title}</Title>
        <Text muted size="xs">{`In ${view.terminal?.workspace?.name}.`}</Text>
      </Stack>
      <Opening view={view} />
      <TerminalsHere />
    </>
  )
}

function Opening({ view }: { view: PluginView }) {
  return (
    <>
      {view.fastLink.state === 'opening' ? (
        <OpeningThroughPinggy />
      ) : (
        <OpeningThroughCloudflare view={view} />
      )}
      <Action onPress={() => send('share.stop')}>Cancel</Action>
    </>
  )
}

function OpeningThroughCloudflare({ view: { requestedAt, fastLink } }: { view: PluginView }) {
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

function Live({ view: { terminal, link, startedAt, guests, via } }: { view: PluginView }) {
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
      <GuestRequests guests={guests} />
      {approved.length > 0 && <Approved guests={approved} />}
      {guests.length === 0 && (
        <Text muted>
          No guests right now. People who open the link and ask to join appear here.
        </Text>
      )}
      <StopSharing />
    </>
  )
}

function LiveElsewhere({ view: { terminal, guests } }: { view: PluginView }) {
  const watching = guests.filter(
    ({ status, connections }) => status === 'approved' && connections > 0,
  ).length
  return (
    <>
      <Stack gap="xs">
        <Title>
          {terminal?.title} <Badge tone="success">Live</Badge>
        </Title>
        <Text muted size="xs">
          {`In ${terminal?.workspace?.name}. Guests watching: ${watching}.`}
        </Text>
      </Stack>
      <GuestRequests guests={guests} />
      <StopSharing />
      <TerminalsHere />
    </>
  )
}

const StopSharing = () => (
  <Action icon="stop" tone="danger" onPress={() => send('share.stop')}>
    Stop sharing
  </Action>
)

function GuestRequests({ guests }: { guests: GuestView[] }) {
  const waiting = guests.filter(({ status }) => status === 'pending')
  // Oldest first, so that a new one goes below those the host is reading.
  const suggestions = guests
    .flatMap(({ name, suggestion }) => (suggestion ? [{ ...suggestion, from: name }] : []))
    .toSorted((a, b) => a.sentAt - b.sentAt)
  return (
    <>
      {waiting.length > 0 && <Waiting guests={waiting} />}
      {suggestions.length > 0 && <Suggestions suggestions={suggestions} />}
    </>
  )
}

function PinggyLimits({ startedAt }: { startedAt: number }) {
  const end = new Date(startedAt + PINGGY_LINK_MS)
  const time = end.toLocaleTimeString(env.locale, { hour: 'numeric', minute: '2-digit' })
  return (
    <Callout tone="warning" title="This link goes through Pinggy">
      <Text>Guests first see a Pinggy warning page, which shows your public IP address.</Text>
      <Text>{`The link stops at ${time}.`}</Text>
    </Callout>
  )
}

function ShareLink({ link }: { link: string }) {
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

function Waiting({ guests }: { guests: GuestView[] }) {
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

function Suggestions({ suggestions }: { suggestions: (Suggestion & { from: string })[] }) {
  return (
    <Stack gap="xs">
      <Heading level={3}>Suggested prompts</Heading>
      <Text muted size="xs">
        Guests wrote these. Read each one before you paste it in the terminal.
      </Text>
      <List label="Suggested prompts">
        {suggestions.map(({ id, from, text, sentAt, status }) => (
          <ListItem key={id}>
            <Row justify="between">
              <Text>{from}</Text>
              {status === 'copied' && <Badge tone="success">Copied</Badge>}
            </Row>
            <Box padding="xs" radius="sm" background="muted">
              <Text>{text}</Text>
            </Box>
            <Text muted size="xs">
              Sent <RelativeTime at={sentAt} />
            </Text>
            <Row gap="xs">
              <Action size="xs" icon="copy" onPress={() => send('suggestion.copy', { id })}>
                Copy
              </Action>
              <Action size="xs" onPress={() => send('suggestion.dismiss', { id })}>
                Dismiss
              </Action>
            </Row>
          </ListItem>
        ))}
      </List>
    </Stack>
  )
}

function Approved({ guests }: { guests: GuestView[] }) {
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

const SCREENS: Record<ScreenName, Screen> = {
  loading: Loading,
  unsupported: Unsupported,
  install: Install,
  installing: () => <Spinner label="Downloading cloudflared" />,
  pick: Pick,
  starting: Starting,
  startingElsewhere: StartingElsewhere,
  live: Live,
  liveElsewhere: LiveElsewhere,
  stopping: () => <Spinner label="Stopping the share" />,
}

const IDLE_SCREENS: Record<BinaryState['state'], ScreenName> = {
  unsupported: 'unsupported',
  missing: 'install',
  installing: 'installing',
  ready: 'pick',
}

const ELSEWHERE_SCREENS: Record<Exclude<Phase, 'idle'>, ScreenName> = {
  starting: 'startingElsewhere',
  live: 'liveElsewhere',
  stopping: 'stopping',
}

function isElsewhere({ terminal }: PluginView, focused: Workspace) {
  const own = terminal?.workspace?.id
  const here = focused?.workspaceId
  return Boolean(own && here && own !== here)
}

function screenOf(current: PluginView | null, focused: Workspace): ScreenName {
  if (!current) return 'loading'
  const { phase, tunnel } = current
  if (phase === 'idle') return IDLE_SCREENS[tunnel.state]
  return isElsewhere(current, focused) ? ELSEWHERE_SCREENS[phase] : phase
}

export default function Panel() {
  const current = read(view)
  const problem = read(notice)
  const Screen = SCREENS[screenOf(current, read(workspace))]
  return (
    <Stack>
      {problem && (
        <Callout tone="danger">
          <Text>{problem}</Text>
        </Callout>
      )}
      {/* Only `Loading` is drawn without a view, and it reads none. */}
      <Screen view={current as PluginView} />
    </Stack>
  )
}
