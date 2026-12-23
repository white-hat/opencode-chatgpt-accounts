import { assert, test } from 'orca/testing'
import { COMPACTION_WARNING, RESUME_MESSAGE, stopWarning } from './quota-actions'
import { listTerminalTargets, sendTerminalMail } from './terminal-mail'

const first = 'term_12345678-1234-4123-8123-123456789001'
const second = 'term_12345678-1234-4123-8123-123456789002'
const sender = 'term_12345678-1234-4123-8123-123456789099'
const keepAlive = stopWarning(1_900_000_000_000)
const workspace = 'repo::/project'
const base = {
  address: first, agentType: 'opencode', hasLivePty: true, paneKey: 'tab:leaf',
  orcaSessionId: 'session-first', state: 'done', agentWait: null
}

test('terminal quota targets require a live, local OpenCode PTY and skip Chat and other agents', () => {
  const targets = listTerminalTargets({ ok: true, result: { worktrees: [
    { worktreeId: workspace, hostId: 'local', agents: [
      base,
      { ...base, address: second, paneKey: 'other:leaf', agentType: 'opencode2', state: 'working' },
      { ...base, address: 'orca_session_id:chat-one', structuredHostOwned: true },
      { ...base, address: 'term_12345678-1234-4123-8123-123456789003', agentType: 'codex' },
      { ...base, address: 'term_12345678-1234-4123-8123-123456789004', hasLivePty: false },
      { ...base, address: 'term_12345678-1234-4123-8123-123456789005', restoredUnconfirmed: true }
    ] },
    { worktreeId: 'blocked::/project', hostId: 'local', agents: [
      { ...base, address: 'term_12345678-1234-4123-8123-123456789006', state: 'blocked' }
    ] },
    { worktreeId: 'other::/project', hostId: 'ssh:other', agents: [base] },
    { worktreeId: 'unknown::/project', agents: [base] },
    { worktreeId: 'archived::/project', hostId: 'local', isArchived: true, agents: [base] }
  ] } })
  assert.deepEqual(targets.map(({ handle, workspaceId, idle }) => [handle, workspaceId, idle]), [
    [first, workspace, true], [second, workspace, false],
    ['term_12345678-1234-4123-8123-123456789006', 'blocked::/project', false]
  ])
  assert.equal(targets[2].busy, false)
  assert.notEqual(targets[0].id, listTerminalTargets({ ok: true, result: { worktrees: [
    { worktreeId: workspace, hostId: 'local', agents: [{ ...base, orcaSessionId: 'new-conversation' }] }
  ] } })[0].id)
})

test('only the actual local terminal caller sends Orca mail, with no busy refusal or steering requested', async () => {
  const calls: string[][] = []
  let recipient = first
  let warnings: { code: string }[] = [{ code: 'legacy_terminal_recipient' }]
  const run = async (_program: string, args: string[]) => {
    calls.push(args)
    return { ok: true, result: { message: { id: 'msg_example', to_handle: recipient, from_handle: sender }, warnings } }
  }
  const signal = new AbortController().signal
  const send = (handle: string, text: string, own?: string) =>
    sendTerminalMail('orca', { ORCA_TERMINAL_HANDLE: own }, handle, text, signal, run)
  assert.equal(await send(first, keepAlive), 'refused')
  assert.equal(await send(sender, keepAlive, sender), 'refused')
  assert.equal(await send('orca_session_id:chat-one', keepAlive, sender), 'refused')
  assert.equal(await send(first, 'unrecognized prompt', sender), 'refused')
  assert.equal(await send(first, `${keepAlive} Unrecognized instruction.`, sender), 'refused')
  assert.equal(calls.length, 0)
  assert.equal(await send(first, keepAlive, sender), 'accepted')
  assert.deepEqual(calls[0], [
    'orchestration', 'send', '--environment', 'local', '--to', first, '--type', 'status',
    '--subject', 'ChatGPT quota warning', '--body', keepAlive,
    '--json', '--full'
  ])
  warnings = [{ code: 'recipient_delivery_held' }]
  assert.equal(await send(first, COMPACTION_WARNING, sender), 'held')
  assert.equal(calls[1].includes('--delivery'), false)
  recipient = second
  assert.equal(await send(first, COMPACTION_WARNING, sender), 'unknown')
})

test('terminal metadata exposes verified session and bounded human labels', () => {
  const targets = listTerminalTargets({ ok: true, result: { worktrees: [{
    worktreeId: workspace, displayName: 'Project', hostId: 'local', agents: [
      { ...base, displayName: 'Review', conversationName: 'Conversation', taskTitle: 'Task' },
      { ...base, address: second, paneKey: 'second', orcaSessionId: '  ', displayName: 'x'.repeat(500) }
    ]
  }] } })
  assert.equal(targets[0].sessionId, 'session-first')
  assert.match(targets[0].label!, /Project/)
  assert.match(targets[0].label!, /Review/)
  assert.notEqual(targets[0].label, targets[1].label)
  assert.ok(targets[1].label!.length <= 160)
  assert.equal(targets[1].sessionId, undefined)
})

test('a replacement session in the same pane has a different history label', () => {
  const targets = (orcaSessionId: string) => listTerminalTargets({
    ok: true, result: { worktrees: [{
      worktreeId: workspace, displayName: 'Project', hostId: 'local',
      agents: [{ ...base, displayName: 'OpenCode', orcaSessionId }]
    }] }
  })
  assert.notEqual(targets('original-session-id')[0].label, targets('replacement-session-id')[0].label)
})

test('only the exact resume message is sent with a distinct subject', async () => {
  const calls: string[][] = []
  const run = async (_program: string, args: string[]) => {
    calls.push(args)
    return { ok: true, result: { message: { id: 'message', to_handle: first, from_handle: sender } } }
  }
  const signal = new AbortController().signal
  assert.equal(await sendTerminalMail('orca', { ORCA_TERMINAL_HANDLE: sender }, first, `${RESUME_MESSAGE} extra`, signal, run), 'refused')
  assert.equal(await sendTerminalMail('orca', { ORCA_TERMINAL_HANDLE: sender }, first, RESUME_MESSAGE, signal, run), 'accepted')
  assert.equal(calls.length, 1)
  assert.equal(calls[0][calls[0].indexOf('--subject') + 1], 'ChatGPT quota reset')
  assert.equal(calls[0].includes('--interrupt'), false)
})
