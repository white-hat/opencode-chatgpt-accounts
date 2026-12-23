import {
  atom,
  Badge,
  Box,
  Button,
  Heading,
  IconButton,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  set,
  settings,
  Slider,
  Stack,
  Switch,
  Text,
  type PanelContext
} from 'orca'
import type { AccountsState } from './protocol'
import { minutesRange, readQuotaPreferences, thresholdRange, type QuotaPreferences } from './preferences'

const state = atom<AccountsState | null>(null)
const busy = atom(false)
const requestError = atom(false)
const preferencesOpen = atom(false)
const preferencesBusy = atom(false)
const preferencesError = atom(false)
const savedPreferences = atom<QuotaPreferences | null>(null)
const draftPreferences = atom<QuotaPreferences | null>(null)
let signal: AbortSignal
let revision = 0

async function editPreferences(): Promise<void> {
  if (read(preferencesBusy)) return
  if (read(preferencesOpen)) {
    set(preferencesOpen, false)
    return
  }
  const runSignal = signal
  set(savedPreferences, null)
  set(draftPreferences, null)
  set(preferencesOpen, true)
  set(preferencesBusy, true)
  set(preferencesError, false)
  try {
    const saved = readQuotaPreferences(await settings.get())
    if (!runSignal.aborted) {
      set(savedPreferences, saved)
      set(draftPreferences, saved)
    }
  } catch {
    if (!runSignal.aborted) set(preferencesError, true)
  } finally {
    if (!runSignal.aborted) set(preferencesBusy, false)
  }
}

function editPreference<K extends keyof QuotaPreferences>(key: K, value: QuotaPreferences[K]) {
  const draft = read(draftPreferences)
  if (draft && !read(preferencesBusy)) set(draftPreferences, { ...draft, [key]: value })
}

async function savePreferences(): Promise<void> {
  const saved = read(savedPreferences)
  const draft = read(draftPreferences)
  const runSignal = signal
  if (!saved || !draft || read(preferencesBusy)) return
  set(preferencesBusy, true)
  set(preferencesError, false)
  try {
    // Each write reaches the worker separately. Tighten both bounds before loosening either,
    // so no intermediate pair can admit a STOP that neither endpoint would admit.
    const keys: (keyof QuotaPreferences)[] = draft.keepAliveMinutes < saved.keepAliveMinutes
      ? ['keepAliveMinutes', 'warningThresholdPercent']
      : ['warningThresholdPercent', 'keepAliveMinutes']
    if (draft.sessionKeepAlive) keys.push('sessionKeepAlive')
    else keys.unshift('sessionKeepAlive')
    if (draft.compactionWarnings) keys.push('compactionWarnings')
    else keys.unshift('compactionWarnings')
    let written = saved
    for (const key of keys) {
      if (runSignal.aborted) return
      if (written[key] === draft[key]) continue
      await settings.set(key, draft[key])
      if (runSignal.aborted) return
      written = { ...written, [key]: draft[key] }
      set(savedPreferences, written)
    }
  } catch {
    if (!runSignal.aborted) set(preferencesError, true)
  } finally {
    if (!runSignal.aborted) set(preferencesBusy, false)
  }
}

function Preferences() {
  const draft = read(draftPreferences)
  const saved = read(savedPreferences)
  const pending = read(preferencesBusy)
  return (
    <Box padding="sm" gap="sm" border radius="md">
      <Heading level={2}>Preferences</Heading>
      {read(preferencesError) ? <Text tone="danger">Unable to load or save preferences.</Text> : null}
      {draft ? (
        <Stack gap="sm">
          <Switch
            label="Compaction warnings"
            checked={draft.compactionWarnings}
            disabled={pending}
            onChange={(checked) => editPreference('compactionWarnings', checked)}
          />
          <Slider
            label="Warning threshold (% used)"
            value={draft.warningThresholdPercent}
            {...thresholdRange}
            step={1}
            showValue
            disabled={pending}
            onChange={(value) => editPreference('warningThresholdPercent', value)}
          />
          <Switch
            label="Session keep-alive"
            checked={draft.compactionWarnings && draft.sessionKeepAlive}
            disabled={pending || !draft.compactionWarnings}
            onChange={(checked) => editPreference('sessionKeepAlive', checked)}
          />
          {draft.compactionWarnings && draft.sessionKeepAlive ? (
            <Slider
              label="Keep-alive when reset is less than (minutes)"
              value={draft.keepAliveMinutes}
              {...minutesRange}
              step={1}
              showValue
              disabled={pending}
              onChange={(value) => editPreference('keepAliveMinutes', value)}
            />
          ) : null}
          <Button
            disabled={pending || !saved || Object.keys(draft).every(
              (key) => draft[key as keyof QuotaPreferences] === saved[key as keyof QuotaPreferences]
            )}
            onPress={savePreferences}
          >
            Save preferences
          </Button>
        </Stack>
      ) : pending ? <Text muted>Loading preferences…</Text> : null}
      <Text muted size="xs">
        Warnings ask the agent to act; they do not force compaction. Orca does not identify the
        profile or account in each chat, so prompts may reach any local OpenCode Chat.
      </Text>
      <Text muted size="xs">
        Keep-alives are ordinary chat turns. They may consume quota, be rejected, receive a reply,
        or fail to preserve the KV cache.
      </Text>
    </Box>
  )
}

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
  const editing = read(preferencesOpen)
  return (
    <Stack gap="md">
      <Row justify="between" wrap>
        <Heading>ChatGPT accounts</Heading>
        <Row gap="xs">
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
          <IconButton
            icon="settings"
            label={editing ? 'Close preferences' : 'Open preferences'}
            variant="ghost"
            disabled={read(preferencesBusy)}
            onPress={editPreferences}
          />
        </Row>
      </Row>
      {editing ? <Preferences /> : null}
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
