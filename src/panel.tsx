import {
  atom,
  Badge,
  Box,
  Button,
  Heading,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  set,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import type { AccountsState } from './protocol'

const state = atom<AccountsState | null>(null)
const busy = atom(false)
const requestError = atom(false)
let signal: AbortSignal
let revision = 0

async function run(request: () => Promise<AccountsState>): Promise<void> {
  const runSignal = signal
  if (read(busy) || runSignal.aborted) {
    return
  }
  set(busy, true)
  set(requestError, false)
  const started = revision
  try {
    const result = await request()
    if (!runSignal.aborted && revision === started) {
      set(state, result)
    }
  } catch {
    if (!runSignal.aborted) {
      set(requestError, true)
    }
  } finally {
    if (!runSignal.aborted) {
      set(busy, false)
    }
  }
}

export function setup(ctx: PanelContext): void {
  signal = ctx.signal
  set(state, null)
  set(busy, false)
  set(requestError, false)
  ctx.subscriptions.push(
    plugin.on('accounts.changed', (next) => {
      revision++
      set(state, next)
    })
  )
  void run(() =>
    plugin.request('accounts.get', undefined, { signal: ctx.signal, timeoutMs: 120_000 })
  )
}

export default function Panel() {
  const current = read(state)
  const accounts = current?.accounts.slice().sort((a, b) => Number(b.active) - Number(a.active))
  const pending = read(busy)
  return (
    <Stack gap="md">
      <Row justify="between" wrap>
        <Heading>ChatGPT accounts</Heading>
        <Button
          variant="ghost"
          disabled={pending}
          onPress={() =>
            void run(() =>
              plugin.request('accounts.refresh', undefined, { signal, timeoutMs: 120_000 })
            )
          }
        >
          Refresh
        </Button>
      </Row>
      {pending ? <Text muted>Updating accounts…</Text> : null}
      {read(requestError) ? (
        <Text tone="danger">Unable to reach the account worker. Try refreshing.</Text>
      ) : null}
      {current?.error ? <Text tone="danger">{current.error}</Text> : null}
      {current && current.accounts.length === 0 && !current.error ? (
        <Text muted>
          {current.updatedAt === null
            ? 'Refresh to load your OpenCode accounts.'
            : 'No accounts found. Connect an account in OpenCode.'}
        </Text>
      ) : null}
      {current && current.accounts.length > 0 && !current.activeAccountId ? (
        <Text muted>No active account. Connect or select an account in OpenCode.</Text>
      ) : null}
      {accounts?.map((account) => (
        <Box
          key={account.id}
          gap="xs"
          padding="sm"
          radius="md"
          background={account.active ? 'accent' : 'none'}
          border={account.active ? 'accent' : false}
        >
          <Row justify="between" wrap>
            <Text weight="semibold">{account.label}</Text>
            {account.active ? (
              <Badge>Current</Badge>
            ) : (
              <Button
                size="sm"
                disabled={pending}
                onPress={() =>
                  void run(() =>
                    plugin.request(
                      'accounts.select',
                      { accountId: account.id },
                      { signal, timeoutMs: 120_000 }
                    )
                  )
                }
              >
                Switch to {account.label}
              </Button>
            )}
          </Row>
          {account.error ? <Text tone="warning">{account.error}</Text> : null}
          {account.windows.map((window) => (
            <Stack key={window.name} gap="xs">
              <Text size="sm">
                {window.name}: {window.usedPercent}% used
              </Text>
              <Progress
                label={`${account.label} ${window.name} usage`}
                value={window.usedPercent}
              />
              {window.resetsAt !== null ? (
                <Text muted size="xs">
                  Resets <RelativeTime at={window.resetsAt} />
                </Text>
              ) : null}
            </Stack>
          ))}
        </Box>
      ))}
      {current?.updatedAt ? (
        <Text muted size="xs">
          Last refreshed <RelativeTime at={current.updatedAt} />
        </Text>
      ) : null}
      <Text muted size="xs">
        Switching affects subsequent OpenCode provider use.
      </Text>
    </Stack>
  )
}
