import type { QuotaHistory, QuotaMessage } from './protocol'

const MAX_HISTORY = 100
const MAX_PENDING = 4096
const RESUME_GRACE = 30 * 60_000
const RESUME_RETRY = 2 * 60_000

type WindowReset = { name: string; resetsAt: number }
export type PendingResume = {
  profile: string
  account: string
  targetId: string
  sessionId: string
  label: string
  windows: WindowReset[]
  resetsAt: number
  expiresAt: number
}

export function createQuotaHistory() {
  const messages: QuotaMessage[] = []
  const pending = new Map<string, PendingResume>()
  let revision = 0

  function record(message: Omit<QuotaMessage, 'id'>) {
    messages.unshift({ id: ++revision, ...message })
    if (messages.length > MAX_HISTORY) messages.pop()
  }

  function track(input: Omit<PendingResume, 'resetsAt' | 'expiresAt'>, now: number) {
    const key = JSON.stringify([input.profile, input.account, input.targetId, input.sessionId])
    let previous = pending.get(key)
    if (previous && previous.expiresAt <= now) {
      pending.delete(key)
      previous = undefined
    }
    if (!previous && pending.size >= MAX_PENDING) {
      for (const [key, item] of pending) {
        if (item.expiresAt <= now) pending.delete(key)
      }
    }
    if (!previous && pending.size >= MAX_PENDING) return
    const windows = new Map(previous?.windows.map((window) => [window.name, window]))
    for (const window of input.windows) {
      if ((windows.get(window.name)?.resetsAt ?? -Infinity) < window.resetsAt) windows.set(window.name, window)
    }
    const resets = [...windows.values()]
    const resetsAt = Math.max(...resets.map(({ resetsAt }) => resetsAt))
    pending.set(key, { ...input, windows: resets, resetsAt, expiresAt: resetsAt + RESUME_GRACE })
  }

  function forAccount(profile: string, account: string | undefined, now: number) {
    const matches: [string, PendingResume][] = []
    for (const [key, item] of pending) {
      if (item.expiresAt <= now) pending.delete(key)
      else if (item.profile === profile && (account === undefined || item.account === account)) {
        matches.push([key, item])
      }
    }
    return matches
  }

  return {
    record,
    track,
    forAccount,
    complete(key: string) { pending.delete(key) },
    nextCheck(profile: string, now: number, checkOverdue: boolean) {
      let next = Infinity
      for (const [, item] of forAccount(profile, undefined, now)) {
        const time = item.resetsAt > now ? item.resetsAt : checkOverdue ? now : now + RESUME_RETRY
        if (time < item.expiresAt) next = Math.min(next, time)
      }
      return Number.isFinite(next) ? next : null
    },
    revision: () => revision,
    snapshot: (): QuotaHistory => ({ messages: messages.slice() })
  }
}

export type QuotaHistoryStore = ReturnType<typeof createQuotaHistory>
