import type { OrcaWorkerApi } from 'orca/worker'

export type CompactionTarget = { sessionId: string; terminalId: string; workspaceId: string; label: string }
export const isSessionId = (value: unknown): value is string =>
  typeof value === 'string' && /^ses_[A-Za-z0-9_-]{1,100}$/.test(value)

const labelPart = (value: unknown): string => typeof value === 'string'
  ? value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069/\\]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 60)
  : ''

export async function listCompactionTargets(
  orca: OrcaWorkerApi, signal: AbortSignal, liveTerminals: ReadonlySet<string>,
  workspaceIds?: ReadonlySet<string>
): Promise<{ targets: CompactionTarget[]; incomplete: boolean }> {
  if (signal.aborted || liveTerminals.size === 0) return { targets: [], incomplete: false }
  const { workspaces, truncated } = await orca.host.call('workspace.list', {}, { signal })
  let incomplete = truncated === true
  const ids = new Map<string, number>()
  for (const workspace of workspaces) ids.set(workspace.id, (ids.get(workspace.id) ?? 0) + 1)
  const candidates = workspaces.filter((workspace) =>
    ids.get(workspace.id) === 1 && (!workspaceIds || workspaceIds.has(workspace.id)) &&
    (workspace.hostId === 'local' || (workspace.kind === 'folder' && workspace.hostId === null)))
  const matches = new Map<string, CompactionTarget | null>()
  let next = 0
  const scan = async () => {
    while (!signal.aborted) {
      const workspace = candidates[next++]
      if (!workspace) return
      try {
        const agents = await orca.host.call('agents.list', { workspaceId: workspace.id }, { signal })
        if (agents.agents.length >= 50) incomplete = true
        for (const agent of agents.agents) {
          const terminal = agent.terminalId
          if (!terminal && (agent.agent === 'opencode' || agent.agent === 'opencode2') &&
              (agent.state === 'working' || agent.state === 'done') && isSessionId(agent.sessionId)) {
            incomplete = true
          }
          if (!terminal || !liveTerminals.has(terminal)) continue
          const current = matches.get(terminal)
          if (current === null || (current && current.sessionId !== agent.sessionId) ||
              (agent.agent !== 'opencode' && agent.agent !== 'opencode2') ||
              (agent.state !== 'working' && agent.state !== 'done') ||
              !isSessionId(agent.sessionId)) {
            matches.set(terminal, null)
            continue
          }
          matches.set(terminal, {
            sessionId: agent.sessionId,
            terminalId: terminal,
            workspaceId: workspace.id,
            label: [labelPart(workspace.name), labelPart(agent.title), agent.sessionId.slice(-12)]
              .filter(Boolean).join(' · ')
          })
        }
      } catch {
        // One unavailable workspace must not suppress independent workspaces.
        incomplete = true
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, scan))
  if (signal.aborted) return { targets: [], incomplete: false }
  const verified = [...matches.values()].filter((target) => target !== null)
  // A recheck needs the original terminal, even if the session is also open in a second pane.
  if (workspaceIds) return { targets: verified, incomplete }
  const results = new Map<string, CompactionTarget>()
  for (const target of verified) {
    if (!results.has(target.sessionId)) results.set(target.sessionId, target)
  }
  return { targets: [...results.values()], incomplete }
}
