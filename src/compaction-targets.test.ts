import { assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { listCompactionTargets } from './compaction-targets'

test('discovers a live local OpenCode session', async () => {
  const signal = new AbortController().signal
  const calls: string[] = []
  const orca = { host: { async call(method: string, params: { workspaceId?: string }, options: { signal: AbortSignal }) {
    assert.equal(options.signal, signal)
    calls.push(`${method}:${params.workspaceId ?? ''}`)
    if (method === 'workspace.list') return { workspaces: [
      { id: 'local', kind: 'worktree', hostId: 'local', name: 'Project\nname' },
      { id: 'folder', kind: 'folder', hostId: null, name: 'Folder' },
      { id: 'remote', kind: 'worktree', hostId: 'ssh:remote', name: 'Remote' },
      { id: 'unknown', kind: 'worktree', hostId: null, name: 'Unknown' },
      { id: 'broken', kind: 'worktree', hostId: 'local', name: 'Broken' }
    ] }
    if (params.workspaceId === 'broken') throw new Error('unavailable')
    if (params.workspaceId === 'folder') return { agents: [
      { terminalId: 't5', agent: 'opencode2', state: 'done', sessionId: 'ses_other-1', title: 'Idle' }
    ] }
    return { agents: [
      { terminalId: 't1', agent: 'opencode', state: 'working', sessionId: 'ses_good', title: 'Task\u001b[31m' },
      { terminalId: 't2', agent: 'opencode', state: 'done', sessionId: 'ses_good', title: 'Duplicate' },
      { terminalId: 't3', agent: 'opencode', state: 'blocked', sessionId: 'ses_blocked' },
      { terminalId: 't4', agent: 'claude', state: 'done', sessionId: 'ses_wrong' },
      { terminalId: 'missing', agent: 'opencode', state: 'done', sessionId: 'ses_missing' },
      { terminalId: 't4', agent: 'opencode', state: 'waiting', sessionId: 'ses_waiting' },
      { terminalId: 't4', agent: 'opencode', state: 'done', sessionId: 'orca_session_id:x' }
    ] }
  } } } as unknown as OrcaWorkerApi
  const result = await listCompactionTargets(orca, signal, new Set(['t1', 't2', 't3', 't4', 't5']))
  assert.deepEqual(result.targets.map((item) => item.sessionId).sort(), ['ses_good', 'ses_other-1'])
  assert.ok(result.targets.every((item) => item.label.length <= 136 && !/[\x00-\x1f\x7f]/.test(item.label)))
  assert.ok(result.incomplete)
  assert.ok(!calls.some((call) => call.endsWith(':remote') || call.endsWith(':unknown')))
})

test('rechecking a workspace preserves both live panes for the same OpenCode session', async () => {
  const orca = { host: { async call(method: string) {
    return method === 'workspace.list'
      ? { workspaces: [{ id: 'w', kind: 'worktree', hostId: 'local', name: 'Work' }], truncated: true }
      : { agents: ['one', 'two'].map((terminalId) => ({
        terminalId, state: 'working', agent: 'opencode2', sessionId: 'ses_shared'
      })) }
  } } } as unknown as OrcaWorkerApi
  const signal = new AbortController().signal
  const live = new Set(['one', 'two'])
  assert.equal((await listCompactionTargets(orca, signal, live)).targets.length, 1)
  const current = await listCompactionTargets(orca, signal, live, new Set(['w']))
  assert.deepEqual(current.targets.map(({ terminalId }) => terminalId), ['one', 'two'])
  assert.equal(current.incomplete, true)
})

test('rejects conflicting mappings for the same terminal and stops on abort', async () => {
  const controller = new AbortController()
  const orca = { host: { async call(method: string) {
    if (method === 'workspace.list') return { workspaces: [{ id: 'w', kind: 'worktree', hostId: 'local', name: 'W' }] }
    return { agents: [
      { terminalId: 't', agent: 'opencode', state: 'working', sessionId: 'ses_one' },
      { terminalId: 't', agent: 'opencode', state: 'done', sessionId: 'ses_two' }
    ] }
  } } } as unknown as OrcaWorkerApi
  const terminals = new Set(['t'])
  assert.deepEqual((await listCompactionTargets(orca, controller.signal, terminals)).targets, [])
  controller.abort()
  assert.deepEqual((await listCompactionTargets(orca, controller.signal, terminals)).targets, [])
})

test('reports incomplete discovery when Orca cannot map an eligible agent to a terminal', async () => {
  const orca = { host: { async call(method: string) {
    return method === 'workspace.list'
      ? { workspaces: [{ id: 'w', kind: 'worktree', hostId: 'local', name: 'Work' }], truncated: false }
      : { agents: [{ terminalId: null, state: 'done', agent: 'opencode2', sessionId: 'ses_unmapped' }] }
  } } } as unknown as OrcaWorkerApi
  const result = await listCompactionTargets(orca, new AbortController().signal, new Set(['live']))
  assert.deepEqual(result, { targets: [], incomplete: true })
})
