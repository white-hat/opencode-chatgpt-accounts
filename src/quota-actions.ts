import type { QuotaPreferences } from './preferences'
import type { AccountsState, UsageWindow } from './protocol'
import { createQuotaHistory, type PendingResume, type QuotaHistoryStore } from './quota-history'

export const COMPACTION_WARNING =
  'ChatGPT quota is near its limit. Before continuing your task, run this command now to queue compaction for your own OpenCode session: ' +
  '`opencode api post "/api/session/$OPENCODE_SESSION_ID/compact" --data \'{}\'`.'
export const RESUME_MESSAGE =
  'The ChatGPT usage limit has reset. Stop any keep-alive sequence and continue your work.'
const STOP_PREFIX =
  "Pause your current task. The 5-hour ChatGPT quota is near its limit. Send keep-alive messages every 10 minutes until the 5-hour quota resets at "

const MINUTE = 60_000
const MAX_WARNINGS = 4096
const BATCH_SIZE = 4

export function stopWarning(resetsAt: number): string {
  return `${STOP_PREFIX}${new Date(resetsAt).toISOString()}. If the reset time has passed, do not start.`
}

export function isStopWarning(text: string): boolean {
  if (!text.startsWith(STOP_PREFIX)) return false
  const resetsAt = Date.parse(text.slice(STOP_PREFIX.length, STOP_PREFIX.length + 24))
  return Number.isFinite(resetsAt) && text === stopWarning(resetsAt)
}

export type MailTarget = { id: string; idle: boolean; busy?: boolean; label?: string; sessionId?: string }
export type MailAdmission = 'accepted' | 'held' | 'refused' | 'unknown'
export type TerminalMailTransport = {
  list(signal: AbortSignal): Promise<MailTarget[]>
  send(id: string, text: string, signal: AbortSignal, canDispatch?: () => boolean): Promise<MailAdmission>
  dispose?(): Promise<void>
}

type LiveWindow = UsageWindow & { resetsAt: number }
type Quota = {
  account: string
  usageStartedAt: number | undefined
  overThreshold: boolean
  windows: LiveWindow[]
  high: LiveWindow[]
  keepAlive: LiveWindow | undefined
}

function quotaAt(state: AccountsState, preferences: QuotaPreferences, now: number): Quota | null {
  if (state.error || state.updatedAt === null) return null
  const account = state.accounts.find(({ id, active }) => active && id === state.activeAccountId)
  if (!account || account.error) return null

  const reported = account.windows.filter(({ name }) => name === '5h' || name === '7d')
  const windows = reported.filter((window): window is LiveWindow =>
    window.resetsAt !== null && window.resetsAt > now
  )
  const high = preferences.compactionWarnings
    ? windows.filter((window) => window.usedPercent >= preferences.warningThresholdPercent)
    : []
  const weekly = windows.find((window) => window.name === '7d')
  const keepAlive = preferences.sessionKeepAlive && weekly && weekly.usedPercent <= 95
    ? high.find((window) =>
        window.name === '5h' && window.resetsAt - now < preferences.keepAliveMinutes * MINUTE
      )
    : undefined
  return {
    account: account.id, usageStartedAt: account.usageStartedAt, windows, high, keepAlive,
    overThreshold: reported.some(({ usedPercent }) => usedPercent >= preferences.warningThresholdPercent)
  }
}

function quotaWindows(quota: Quota | null) {
  return quota?.high.map(({ name, resetsAt }) => [name, resetsAt]) ?? []
}

export type WarningJournal = Map<string, number>

export function createQuotaActions(
  transport: TerminalMailTransport,
  preferences: QuotaPreferences,
  {
    now = Date.now,
    profile = '',
    journal = new Map() as WarningJournal,
    history = createQuotaHistory()
  }: { now?: () => number; profile?: string; journal?: WarningJournal; history?: QuotaHistoryStore } = {}
) {
  // Warning attempts survive a settings-driven replacement via the shared journal.
  let running: {
    controller: AbortController
    comparable: string
    state: AccountsState
  } | undefined
  let queue = Promise.resolve()

  function key(target: MailTarget, quota: Quota, window: LiveWindow) {
    return JSON.stringify([profile, quota.account, target.id, window.name, window.resetsAt])
  }

  async function send(id: string, text: string, signal: AbortSignal, canDispatch?: () => boolean): Promise<MailAdmission> {
    try {
      return await transport.send(id, text, signal, canDispatch)
    } catch {
      return 'unknown'
    }
  }

  async function list(signal: AbortSignal): Promise<MailTarget[] | null> {
    try {
      return await transport.list(signal)
    } catch {
      // Older Orca or a temporarily unavailable host must not interrupt status/panel updates.
      return null
    }
  }

  function resetConfirmed(quota: Quota | null, item: PendingResume, at: number) {
    return quota?.account === item.account && !quota.overThreshold &&
      quota.usageStartedAt !== undefined && quota.usageStartedAt >= item.resetsAt &&
      at >= item.resetsAt && at < item.expiresAt &&
      item.windows.every((old) => quota.windows.some((current) =>
        current.name === old.name && current.resetsAt > old.resetsAt
      ))
  }

  function confirmedResumes(quota: Quota | null) {
    if (!quota || quota.overThreshold) return []
    const at = now()
    return history.forAccount(profile, quota.account, at).filter(([, item]) =>
      resetConfirmed(quota, item, at)
    )
  }

  async function scan(job: NonNullable<typeof running>) {
    const { signal } = job.controller
    const eligibility = () => quotaAt(job.state, preferences, now())
    const starting = eligibility()
    if (signal.aborted || !starting || (!starting.high.length && !confirmedResumes(starting).length)) return
    for (const [item, expires] of journal) {
      if (expires <= now()) journal.delete(item)
    }

    const listed = await list(signal)
    if (!listed || signal.aborted) return
    const rows = listed.filter(({ idle, busy }) => idle || busy)
    const live = new Map(rows.map((target) => [target.id, target]))
    const resumable = confirmedResumes(eligibility())
    await batches(resumable, async ([id, episode]) => {
      const target = live.get(episode.targetId)
      const canDispatch = () => !signal.aborted && resetConfirmed(eligibility(), episode, now())
      if (target?.sessionId !== episode.sessionId || !canDispatch()) return
      const delivery = await send(episode.targetId, RESUME_MESSAGE, signal, canDispatch)
      if (delivery !== 'refused') {
        history.complete(id)
        history.record({ session: episode.label, kind: 'resume', at: now(), delivery })
      }
    })

    const quota = eligibility()
    if (signal.aborted || !quota?.high.length) return

    const recipients = rows.map((target) => ({
      target,
      pending: quota.high.filter((window) => !journal.has(key(target, quota, window)))
    })).filter(({ pending }) => pending.length > 0)
    const shortWindow = quota.keepAlive
    // Pick one message for the whole fan-out. A weekly-only warning must not start a
    // second keep-alive sequence for a terminal already warned about the 5-hour window.
    const keepAlive = shortWindow && recipients.every(({ pending }) => pending.includes(shortWindow))
    const message = keepAlive ? stopWarning(shortWindow.resetsAt) : COMPACTION_WARNING
    await batches(recipients, async ({ target, pending }) => {
      const current = eligibility()
      if (signal.aborted || current?.account !== quota.account ||
          (keepAlive && current.keepAlive?.resetsAt !== shortWindow.resetsAt)) return
      const valid = new Set(current.high.map((window) => key(target, current, window)))
      const items = pending.map((window) => ({
        id: key(target, quota, window), window
      })).filter(({ id }) => valid.has(id) && !journal.has(id))
      if (!items.length || journal.size + items.length > MAX_WARNINGS) return
      for (const { id, window } of items) journal.set(id, window.resetsAt)
      const delivery = await send(target.id, message, signal)
      if (delivery === 'refused') {
        for (const { id } of items) journal.delete(id)
        return
      }
      const label = target.label ?? target.sessionId ?? 'OpenCode terminal'
      const at = now()
      history.record({ kind: keepAlive ? 'keep-alive' : 'compaction', session: label, at, delivery })
      // A lost send receipt may have delivered the warning, but it cannot authorize a resume.
      if (delivery !== 'unknown' && target.sessionId) {
        history.track({
          profile, account: quota.account, targetId: target.id, sessionId: target.sessionId, label,
          windows: items.map(({ window }) => window)
        }, at)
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
      const comparable = JSON.stringify([
        quota?.account, quota?.keepAlive?.resetsAt ?? quotaWindows(quota)
      ])
      if (running?.comparable === comparable) {
        running.state = state
        return queue
      }
      running?.controller.abort()
      const job = { controller: new AbortController(), comparable, state }
      running = job
      queue = queue.catch(() => undefined).then(async () => {
        function eligibilityKey() {
          const quota = quotaAt(job.state, preferences, now())
          return JSON.stringify([quota?.keepAlive?.resetsAt, quota?.usageStartedAt, quota?.overThreshold, quotaWindows(quota),
            quota?.windows.map(({ name, resetsAt }) => [name, resetsAt])])
        }
        // Re-scan if quota changes mid-fan-out so still-due windows aren't lost at reset.
        let scanned: string
        do {
          scanned = eligibilityKey()
          await scan(job)
        } while (!job.controller.signal.aborted && scanned !== eligibilityKey())
      }).finally(() => {
        if (running === job) running = undefined
      })
      return queue
    },
    cancel(): Promise<void> {
      running?.controller.abort()
      running = undefined
      return queue
    },
    nextResumeCheck(checkOverdue: boolean): number | null {
      return history.nextCheck(profile, now(), checkOverdue)
    }
  }
}
