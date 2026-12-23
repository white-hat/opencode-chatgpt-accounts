import type { QuotaPreferences } from './preferences'
import type { AccountsState, UsageWindow } from './protocol'

export const COMPACTION_WARNING =
  "Finish what you're doing ASAP, you ran out of tokens and compact your session."
export const STOP_WARNING =
  "STOP what you're doing, you ran out of tokens. Usage limit will be reset soon. Until then, I'll send a keep-alive message every 10 minutes to keep the KV cache hot. Do not respond to those messages."
export const KEEP_ALIVE = "This is a keep-alive message. Don't think, don't respond, ignore it."

const MINUTE = 60_000
const PING_INTERVAL = 10 * MINUTE
const PING_GRACE = MINUTE
const MAX_WARNINGS = 4096
const BATCH_SIZE = 4

export type ChatTarget = { id: string; idle: boolean }
export type Admission = 'submitted' | 'queued' | 'refused' | 'unknown'
export type ChatTransport = {
  list(signal: AbortSignal): Promise<ChatTarget[]>
  send(id: string, text: string, signal: AbortSignal): Promise<Admission>
}

type LiveWindow = UsageWindow & { resetsAt: number }
type Quota = {
  account: string
  high: LiveWindow[]
  keepAlive: LiveWindow | undefined
}

function quotaAt(state: AccountsState, preferences: QuotaPreferences, now: number): Quota | null {
  if (!preferences.compactionWarnings || state.error || state.updatedAt === null) return null
  const account = state.accounts.find(({ id, active }) => active && id === state.activeAccountId)
  if (!account || account.error) return null

  const windows = account.windows.filter((window): window is LiveWindow =>
    (window.name === '5h' || window.name === '7d') &&
    window.resetsAt !== null && window.resetsAt > now
  )
  const high = windows.filter((window) => window.usedPercent >= preferences.warningThresholdPercent)
  const weekly = windows.find((window) => window.name === '7d')
  const keepAlive = preferences.sessionKeepAlive && weekly && weekly.usedPercent <= 95
    ? high.find((window) =>
        window.name === '5h' && window.resetsAt - now < preferences.keepAliveMinutes * MINUTE
      )
    : undefined
  return { account: account.id, high, keepAlive }
}

export type WarningJournal = Map<string, { expires: number; normal?: true; stop?: true }>

export function createQuotaActions(
  transport: ChatTransport,
  preferences: QuotaPreferences,
  {
    now = Date.now,
    profile = '',
    journal = new Map() as WarningJournal
  }: { now?: () => number; profile?: string; journal?: WarningJournal } = {}
) {
  // Warning attempts survive a settings-driven replacement via the shared journal. Timers do not.
  const leases = new Map<string, { account: string; expires: number; next: number }>()
  let running: {
    controller: AbortController
    comparable: string
    windows: string
    state: AccountsState
  } | undefined
  let queue = Promise.resolve()

  function reconcile(quota: Quota | null) {
    for (const [id, lease] of leases) {
      if (lease.account !== quota?.account || lease.expires !== quota?.keepAlive?.resetsAt) {
        leases.delete(id)
      }
    }
  }

  function key(chat: ChatTarget, quota: Quota, window: LiveWindow) {
    return JSON.stringify([profile, quota.account, chat.id, window.name, window.resetsAt])
  }

  type Claim = { key: string; expires: number; kind: 'normal' | 'stop' }
  function claim(items: Claim[]) {
    if (journal.size + items.filter(({ key }) => !journal.has(key)).length > MAX_WARNINGS) return false
    for (const { key, expires, kind } of items) {
      const entry = journal.get(key) ?? { expires }
      entry[kind] = true
      journal.set(key, entry)
    }
    return true
  }

  async function send(id: string, text: string, signal: AbortSignal): Promise<Admission> {
    try {
      return await transport.send(id, text, signal)
    } catch {
      return 'unknown'
    }
  }

  async function list(signal: AbortSignal): Promise<ChatTarget[] | null> {
    try {
      return await transport.list(signal)
    } catch {
      // Older Orca or a temporarily unavailable host must not interrupt status/panel updates.
      return null
    }
  }

  async function scan(job: NonNullable<typeof running>) {
    const { signal } = job.controller
    const eligibility = () => quotaAt(job.state, preferences, now())
    if (signal.aborted || !eligibility()?.high.length) return
    for (const [item, entry] of journal) {
      if (entry.expires <= now()) journal.delete(item)
    }

    const rows = await list(signal)
    if (signal.aborted) return
    const visible = new Set(rows?.map(({ id }) => id))
    const due: { id: string; deadline: number }[] = []
    for (const [id, lease] of leases) {
      if (rows && !visible.has(id)) {
        leases.delete(id)
      } else {
        // Allow time for fresh quota/CLI checks, but skip missed slots instead of catching up.
        const late = now() - lease.next
        if (late >= 0) {
          if (late < PING_GRACE) due.push({ id, deadline: lease.next + PING_GRACE })
          lease.next += (Math.floor(late / PING_INTERVAL) + 1) * PING_INTERVAL
        }
      }
    }
    if (!rows) return

    // Each small batch checks chat status immediately before ordinary send. Orca does not
    // expose an atomic idle-only send; an unexpected queued receipt ends that chat's sequence.
    for (let offset = 0; offset < due.length && !signal.aborted; offset += BATCH_SIZE) {
      const current = await list(signal)
      if (signal.aborted) return
      const targets = current && new Map(current.map((chat) => [chat.id, chat]))
      await Promise.all(due.slice(offset, offset + BATCH_SIZE).map(async ({ id, deadline }) => {
        const lease = leases.get(id)
        const quota = eligibility()
        if (!lease || lease.account !== quota?.account || lease.expires !== quota.keepAlive?.resetsAt) return
        const target = targets?.get(id)
        if (targets && !target) leases.delete(id)
        if (!target?.idle || now() >= deadline) return
        lease.next = now() + PING_INTERVAL
        const admission = await send(id, KEEP_ALIVE, signal)
        if (admission === 'queued' || admission === 'unknown') leases.delete(id)
      }))
    }

    await batches(rows, async (chat) => {
      const quota = eligibility()
      if (signal.aborted || !quota) return
      const pending: Claim[] = quota.high.map((window) => ({
        key: key(chat, quota, window),
        expires: window.resetsAt,
        kind: 'normal' as const
      })).filter(({ key: item }) => !journal.get(item)?.normal && !journal.get(item)?.stop)
      if (quota.keepAlive) {
        const reset = quota.keepAlive.resetsAt
        const stopKey = key(chat, quota, quota.keepAlive)
        if (!journal.get(stopKey)?.stop) {
          // One STOP replaces the normal prompt for every window already due in this scan.
          if (!claim([
            { key: stopKey, expires: reset, kind: 'stop' },
            ...pending.filter(({ key }) => key !== stopKey)
          ])) return
          const admission = await send(chat.id, STOP_WARNING, signal)
          const sentAt = now()
          if (!signal.aborted && (admission === 'submitted' || admission === 'queued') &&
              eligibility()?.keepAlive?.resetsAt === reset && sentAt + PING_INTERVAL < reset) {
            leases.set(chat.id, { account: quota.account, expires: reset, next: sentAt + PING_INTERVAL })
          }
          return
        }
      }
      if (pending.length && claim(pending)) {
        await send(chat.id, COMPACTION_WARNING, signal)
      }
    })
  }

  async function batches<T>(items: T[], handle: (item: T) => Promise<void>) {
    for (let offset = 0; offset < items.length; offset += BATCH_SIZE) {
      await Promise.all(items.slice(offset, offset + BATCH_SIZE).map(handle))
    }
  }

  return {
    observe(state: AccountsState): Promise<void> {
      const quota = quotaAt(state, preferences, now())
      reconcile(quota)
      const windows = JSON.stringify(quota?.high.map(({ name, resetsAt }) => [name, resetsAt]) ?? [])
      const comparable = JSON.stringify([
        quota?.account, quota?.keepAlive?.resetsAt ?? windows
      ])
      if (running?.comparable === comparable) {
        running.state = state
        running.windows = windows
        return queue
      }
      running?.controller.abort()
      const job = { controller: new AbortController(), comparable, windows, state }
      running = job
      queue = queue.catch(() => undefined).then(async () => {
        // A newly-due weekly window may need its own prompt without aborting an eligible STOP.
        let scanned: string
        do {
          scanned = job.windows
          await scan(job)
        } while (!job.controller.signal.aborted && scanned !== job.windows)
      }).finally(() => {
        if (running === job) running = undefined
      })
      return queue
    },
    cancel(): Promise<void> {
      running?.controller.abort()
      running = undefined
      leases.clear()
      return queue
    },
    nextCheck(): number | null {
      let next: number | null = null
      for (const lease of leases.values()) {
        if (lease.expires > now() && lease.next < lease.expires && (next === null || next > lease.next)) {
          next = lease.next
        }
      }
      return next
    }
  }
}
