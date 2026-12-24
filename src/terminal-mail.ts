import { command } from './native-cli'
import { COMPACTION_WARNING, RESUME_MESSAGE, isStopWarning, type MailAdmission } from './quota-actions'

export const terminalHandle = (value: unknown): value is string =>
  typeof value === 'string' && /^term_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)

export const record = (value: unknown) =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined

export type TerminalTarget = {
  id: string; handle: string; workspaceId: string; idle: boolean; busy: boolean
  label?: string; sessionId?: string
}

const labelPart = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || /[/\\]/.test(value)) return undefined
  const cleaned = value.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return cleaned ? cleaned.slice(0, 60) : undefined
}

export function listTerminalTargets(raw: unknown): TerminalTarget[] {
  const response = record(raw)
  const worktrees = record(response?.result)?.worktrees
  if (response?.ok !== true || !Array.isArray(worktrees)) throw new Error('Orca terminals unavailable')
  const targets = new Map<string, TerminalTarget>()
  const ambiguous = new Set<string>()
  for (const item of worktrees) {
    const worktree = record(item)
    if (worktree?.hostId !== 'local' || worktree.isArchived === true ||
        typeof worktree.worktreeId !== 'string' || !Array.isArray(worktree.agents)) continue
    for (const entry of worktree.agents) {
      const row = record(entry)
      if (!row || !terminalHandle(row.address) || row.structuredHostOwned ||
          row.hasLivePty !== true || row.restoredUnconfirmed ||
          (row.agentType !== 'opencode' && row.agentType !== 'opencode2') ||
          typeof row.paneKey !== 'string' || !row.paneKey) continue
      if (!['working', 'done', 'blocked', 'waiting'].includes(String(row.state))) continue
      const sessionId = typeof row.orcaSessionId === 'string' && row.orcaSessionId.trim() ? row.orcaSessionId : undefined
      const id = JSON.stringify([worktree.worktreeId, row.address, row.paneKey, sessionId ?? null])
      const prior = targets.get(row.address)
      if (prior && prior.id !== id) ambiguous.add(row.address)
      const identityKey = record(worktree.identity)?.key
      const labelId = labelPart(sessionId?.slice(-12)) ?? row.address.slice(-8)
      targets.set(row.address, {
        id, handle: row.address, sessionId,
        label: [labelPart(worktree.displayName), labelPart(row.displayName) ??
          labelPart(row.conversationName) ?? labelPart(row.taskTitle), labelId].filter(Boolean).join(' · '),
        workspaceId: typeof identityKey === 'string' && identityKey ? `identity:${identityKey}` : worktree.worktreeId,
        idle: row.state === 'done' && row.agentWait === null && prior?.idle !== false,
        busy: row.state === 'working' && row.agentWait === null && prior?.busy !== false
      })
    }
  }
  return [...targets.values()].filter(({ handle }) => !ambiguous.has(handle))
}

export async function discoverTerminalTargets(
  program: string, env: NodeJS.ProcessEnv, signal: AbortSignal, run = command
): Promise<TerminalTarget[]> {
  return listTerminalTargets(await run(
    program, ['worktree', 'ps', '--agent-wait', '--json', '--environment', 'local'], env, signal
  ))
}

export async function sendTerminalMail(
  program: string,
  env: NodeJS.ProcessEnv,
  target: string,
  text: string,
  signal: AbortSignal,
  run = command
): Promise<MailAdmission> {
  const sender = env.ORCA_TERMINAL_HANDLE
  if (!terminalHandle(sender) || env.ORCA_AGENT_SESSION_ID || !terminalHandle(target) || sender === target ||
      (text !== COMPACTION_WARNING && text !== RESUME_MESSAGE && !isStopWarning(text)) || signal.aborted) return 'refused'
  const response = record(await run(program, [
    'orchestration', 'send', '--environment', 'local', '--to', target, '--type', 'status',
    '--subject', text === RESUME_MESSAGE ? 'ChatGPT quota reset' : 'ChatGPT quota warning', '--body', text,
    '--json', '--full'
  ], env, signal))
  const result = record(response?.result)
  const message = record(result?.message)
  if (response?.ok !== true || typeof message?.id !== 'string' || message.to_handle !== target ||
      message.from_handle !== sender) return 'unknown'
  const warnings = Array.isArray(result?.warnings) ? result.warnings.map((warning) => record(warning)?.code) : []
  if (warnings.includes('recipient_delivery_held')) return 'held'
  return warnings.some((code) => code !== 'legacy_terminal_recipient') ? 'unknown' : 'accepted'
}
