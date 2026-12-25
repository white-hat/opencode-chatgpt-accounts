import { createHash } from 'node:crypto'
import { isActiveChatGPTAccount, type AccountTransport } from './accounts'
import { isSessionId, type CompactionTarget } from './compaction-targets'
import type { QuotaPreferences } from './preferences'
import type { AccountsState, CompactionAttempt, QuotaHistory } from './protocol'

type ListTargets = (signal: AbortSignal, workspaceIds?: ReadonlySet<string>) => Promise<CompactionTarget[]>
export type QuotaCompactionContext = {
  listTargets: ListTargets
  profile?: string
  journal?: Map<string, number>
  history?: ReturnType<typeof createQuotaHistory>
}

export function createQuotaHistory() {
  const attempts: CompactionAttempt[] = []
  let revision = 0
  let notice: string | undefined
  return {
    revision: () => revision,
    snapshot: (): QuotaHistory => ({ attempts: attempts.slice(), ...(notice ? { notice } : {}) }),
    setNotice(next?: string) {
      if (notice !== next) {
        notice = next
        revision++
      }
    },
    record(attempt: Omit<CompactionAttempt, 'id'>) {
      attempts.unshift({ ...attempt, id: ++revision })
      if (attempts.length > 100) attempts.pop()
    }
  }
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ?
    value as Record<string, unknown> : undefined

async function safeSession(api: AccountTransport['api'], path: string, id: string, signal: AbortSignal) {
  const session = object(object(await api('get', path, signal))?.data)
  return !signal.aborted && session?.id === id &&
    (session.model == null || object(session.model)?.providerID === 'openai') &&
    object(session.time)?.archived == null && session.revert == null ? session : undefined
}

async function inheritedOpenAIModel(
  api: AccountTransport['api'], session: Record<string, unknown>, last: unknown, signal: AbortSignal
) {
  const directory = object(session.location)?.directory
  if (typeof directory !== 'string' || !directory) return false
  const query = new URLSearchParams({ 'location[directory]': directory }).toString()
  const agentId = typeof session.agent === 'string' ? session.agent : undefined
  const [agentResult, modelResult] = await Promise.all([
    api('get', agentId ? `/api/agent/${encodeURIComponent(agentId)}?${query}` : `/api/agent?${query}`, signal),
    api('get', `/api/model?${query}`, signal)
  ])
  const agentData = object(agentResult)?.data
  const catalog = object(modelResult)?.data
  if (!Array.isArray(catalog)) return false
  // Without a selected agent, require the possible default agents to agree on the provider.
  const agents = agentId ? [object(agentData)].filter((agent) => agent?.id === agentId) :
    Array.isArray(agentData) ? agentData.map(object)
      .filter((agent) => agent && agent.mode !== 'subagent' && agent.hidden !== true) : []
  const available = (ref: unknown) => {
    const model = object(ref)
    return typeof model?.id === 'string' && catalog.some((item) =>
      object(item)?.id === model.id && object(item)?.providerID === model.providerID) ? model : undefined
  }
  const previous = available(last)
  return agents.length > 0 && agents.every((agent) =>
    (available(agent?.model) ?? previous)?.providerID === 'openai')
}

const modelSelection = (session: Record<string, unknown>) => JSON.stringify([
  session.agent ?? null, object(session.location)?.directory ?? null,
  object(session.model)?.providerID ?? null, object(session.model)?.id ?? null
])

async function matchesAccount(
  api: AccountTransport['api'], path: string, id: string, account: string, signal: AbortSignal
) {
  const session = await safeSession(api, path, id, signal)
  if (!session) return false
  const time = object(session?.time)
  const messages = object(await api('get', `${path}/message?type=assistant&limit=1`, signal))?.data
  const latest = Array.isArray(messages) ? object(messages[0]) : undefined
  if (signal.aborted || latest?.type !== 'assistant' || latest.credentialID !== account ||
      object(latest.model)?.providerID !== 'openai') return false
  if (session.model == null && !await inheritedOpenAIModel(api, session, latest.model, signal)) return false
  if (typeof time?.busy === 'number' && (typeof time.idle !== 'number' || time.busy > time.idle)) {
    // A different process can read the same database without owning the active execution.
    const active = object(object(await api('get', '/api/session/active', signal))?.data)
    if (object(active?.[id])?.type !== 'running') return false
  }
  return modelSelection(session)
}

export function createQuotaActions(
  api: AccountTransport['api'],
  preferences: QuotaPreferences,
  { listTargets, history = createQuotaHistory(), journal = new Map(), profile = '' }: QuotaCompactionContext
) {
  let running: { key: string; controller: AbortController; done: Promise<void> } | undefined
  let queue = Promise.resolve()

  function observe(state: AccountsState): Promise<void> {
    const now = Date.now()
    const account = state.accounts.find(({ id, active }) => active && id === state.activeAccountId)
    const windows = preferences.autoCompaction && state.updatedAt !== null && !state.error && !account?.error
      ? (account?.windows ?? []).flatMap(({ name, resetsAt, usedPercent }) =>
          (name === '5h' || name === '7d') && resetsAt !== null && resetsAt > now &&
            usedPercent >= preferences.warningThresholdPercent ? [{ name, resetsAt }] : [])
      : []
    if (!account || !windows.length) return cancel()
    const accountId = account.id
    const comparable = JSON.stringify([accountId, windows])
    if (running?.key === comparable) return running.done
    running?.controller.abort()
    const controller = new AbortController()
    const { signal } = controller
    const done = queue.then(async () => {
      if (signal.aborted) return
      const targets = await listTargets(signal)
      for (const [key, expiration] of journal) if (expiration <= now) journal.delete(key)
      if (signal.aborted || targets.length === 0) return

      const path = (sessionId: string) => `/api/session/${encodeURIComponent(sessionId)}`
      const pending = (sessionId: string) => windows.map(({ name, resetsAt }) =>
        ({ key: JSON.stringify([profile, accountId, sessionId, name, resetsAt]), resetsAt }))
        .filter(({ key, resetsAt }) => !journal.has(key) && resetsAt > Date.now())

      async function verified(target: CompactionTarget) {
        const { sessionId } = target
        if (signal.aborted || !isSessionId(sessionId) || pending(sessionId).length === 0) return
        try {
          const selection = await matchesAccount(api, path(sessionId), sessionId, accountId, signal)
          if (selection) return { target, selection }
        } catch {
          // No verified session in the configured service. Do not send a mutation.
        }
      }

      async function compact({ sessionId, label }: CompactionTarget) {
        const unsent = pending(sessionId)
        if (signal.aborted || unsent.length === 0) return
        for (const { key, resetsAt } of unsent) journal.set(key, resetsAt)
        const digest = createHash('sha256').update(JSON.stringify(unsent.map(({ key }) => key).sort())).digest('hex')
        let status: CompactionAttempt['status'] = 'unconfirmed'
        try {
          const data = object(object(await api('post', `${path(sessionId)}/compact`, signal, { id: `msg_${digest}` }))?.data)
          if (data?.type === 'compaction' && data.sessionID === sessionId &&
              typeof data.id === 'string' && data.id.startsWith('msg_')) status = 'queued'
        } catch {
          // The service may have admitted the request despite a lost reply.
        }
        history.record({ session: label, at: Date.now(), status })
      }

      for (let i = 0; i < targets.length && !signal.aborted; i += 4) {
        const batch = (await Promise.all(targets.slice(i, i + 4).map(verified))).filter((target) => target != null)
        if (!batch.length || signal.aborted) continue
        const current = await listTargets(signal, new Set(batch.map(({ target }) => target.workspaceId)))
        if (signal.aborted || !current.length ||
            !isActiveChatGPTAccount(await api('get', '/api/credential', signal), accountId)) return
        await Promise.all(batch.map(async ({ target, selection }) => {
          const { sessionId, terminalId, workspaceId } = target
          if (signal.aborted || !current.some((row) => row.sessionId === sessionId &&
              row.terminalId === terminalId && row.workspaceId === workspaceId)) return
          try {
            // Compaction can commit a staged undo. Re-read the session just before dispatch.
            const session = await safeSession(api, path(sessionId), sessionId, signal)
            if (session && modelSelection(session) === selection) await compact(target)
          } catch {
            // The session may no longer be accessible.
          }
        }))
      }
    }).finally(() => {
      if (running?.controller === controller) running = undefined
    })
    running = { key: comparable, controller, done }
    queue = done.catch(() => undefined)
    return done
  }

  function cancel() {
    running?.controller.abort()
    running = undefined
    return queue
  }

  return { observe, cancel }
}
