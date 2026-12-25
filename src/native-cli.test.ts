import { assert, test } from 'orca/testing'
import { canCompact, compactionApiSupported, liveLocalTerminals, nativeTransport } from './native-cli'

test('compaction is a JSON API post through the selected OpenCode executable, without standalone', async () => {
  const signal = new AbortController().signal
  const transport = nativeTransport({ opencodeExecutable: '/mock/opencode2' }, async (program, args, _, received) => {
    assert.equal(program, '/mock/opencode2')
    assert.deepEqual(args, ['api', 'post', '/api/session/ses_test/compact', '--data', '{"id":"msg_test"}'])
    assert.equal(received, signal)
    return { data: { type: 'compaction', id: 'msg_test', sessionID: 'ses_test' } }
  })
  assert.deepEqual(await transport.api('post', '/api/session/ses_test/compact', signal, { id: 'msg_test' }), {
    data: { type: 'compaction', id: 'msg_test', sessionID: 'ses_test' }
  })
  assert.equal(canCompact({}), true)
  assert.equal(canCompact({ xdgDataHome: '/mock/mismatched-data' }), false)
  assert.equal(canCompact({ xdgStateHome: '/mock/isolated-state' }), false)
})

test('only local, connected terminals with a live PTY verdict qualify', async () => {
  const id = (n: number) => `term_12345678-1234-4123-8123-12345678900${n}`
  const base = { handle: id(1), executionHostId: 'local', verdict: 'live', connected: true }
  const signal = new AbortController().signal
  const result = await liveLocalTerminals({ orcaExecutable: 'mock-orca' }, signal, async (program, args, _, received) => {
    assert.equal(program, 'mock-orca')
    assert.deepEqual(args, ['terminal', 'list', '--environment', 'local', '--limit', '10000', '--json'])
    assert.equal(received, signal)
    return { ok: true, result: { terminals: [base,
      { ...base, handle: id(2), executionHostId: 'ssh:remote' },
      { ...base, handle: id(3), verdict: 'unverifiable' },
      { ...base, handle: id(4), connected: false },
      { ...base, handle: id(5), verdict: undefined }
    ] } }
  })
  assert.deepEqual([...result.handles], [id(1)])
  assert.equal(result.incomplete, true)
})

test('compaction requires the OpenCode API version that exposes the last credential', () => {
  assert.equal(compactionApiSupported({ version: '2.5.1' }), false)
  assert.equal(compactionApiSupported({ version: '2.6.0' }), true)
  assert.equal(compactionApiSupported({ version: '2.6.6' }), true)
  assert.equal(compactionApiSupported(null), false)
})
