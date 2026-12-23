import { assert, test } from 'orca/testing'
import { nativeChatTransport } from './native-cli'

test('Orca agent targeting uses only local OpenCode chat rows and their Orca session IDs', async () => {
  const base = { kind: 'chat', agent: 'opencode', state: 'done', title: 'unrelated title' }
  const calls: string[][] = []
  const adapter = nativeChatTransport({}, async (_program, args) => {
    calls.push(args)
    if (args[1] === 'list') {
      return { ok: true, result: { agents: [
        { ...base, orcaSessionId: 'session_first' },
        { ...base, orcaSessionId: 'orca_session_id:session_second', agent: 'opencode2', hostId: 'local', state: 'blocked' },
        { ...base, orcaSessionId: 'session_other', agent: 'codex', title: 'opencode', model: 'opencode' },
        { ...base, orcaSessionId: 'session_term', kind: 'terminal' },
        { ...base, orcaSessionId: 'session_remote', hostId: 'runtime:other' },
        { ...base, orcaSessionId: 'term_c3a1eeab' },
        { ...base, orcaSessionId: null },
        { ...base, orcaSessionId: '--now-nope' },
        { ...base, orcaSessionId: 'session_first' }
      ] } }
    }
    return { ok: true, result: { status: 'accepted', receipt: { delivery: 'admitted_queued' } } }
  })
  const signal = new AbortController().signal
  const chats = await adapter.list(signal)
  assert.deepEqual(chats, [
    { id: 'session_first', idle: true },
    { id: 'session_second', idle: false }
  ])
  assert.equal(await adapter.send(chats[0].id, "Don't think", signal), 'queued')
  assert.deepEqual(calls, [
    ['agent', 'list', '--json', '--environment', 'local'],
    ['agent', 'send', 'orca_session_id:session_first', "Don't think", '--json', '--environment', 'local']
  ])
})
