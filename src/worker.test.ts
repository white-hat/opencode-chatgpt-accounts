import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { mock } from 'node:test'
import { createWorker } from './usage-worker'

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
const roster = (active: string, ids = [active]) => ({ data: ids.map((id) => ({
  id, label: id, active: active === id, integrationID: 'openai',
  value: { type: 'oauth', methodID: 'chatgpt-browser', access: id }
})) })

test('quota queues native compaction for each matching session and sends no prompt after reset', async () => {
  const start = 1_900_000_000_000
  const hour = 3_600_000
  let reset = false
  const posts: { path: string; body: unknown }[] = []
  const sessions = ['ses_idle', 'ses_working', 'ses_otherAccount', 'ses_otherProvider', 'ses_unverified']
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start })
  const worker = createWorker({
    async api(method, path, _signal, body) {
      if (path === '/api/credential') return roster('active')
      const id = sessions.find((sessionId) => path.startsWith(`/api/session/${sessionId}`))
      if (method === 'post') {
        posts.push({ path, body })
        return { data: { id: 'msg_compaction', type: 'compaction', sessionID: id } }
      }
      if (path.endsWith('/message?type=assistant&limit=1')) {
        if (id === 'ses_unverified') return { data: [] }
        return { data: [{ type: 'assistant', model: { providerID: 'openai' },
          credentialID: id === 'ses_otherAccount' ? 'different' : 'active' }] }
      }
      return { data: { id, model: { providerID: id === 'ses_otherProvider' ? 'other' : 'openai' } } }
    },
    async usage() {
      return { rate_limit: { primary_window: {
        used_percent: reset ? 1 : 95, limit_window_seconds: 18000,
        reset_at: (start + (reset ? 2 : 1) * hour) / 1000
      } } }
    }
  }, async () => undefined, {
    async listTargets() {
      return sessions.map((sessionId) => ({ sessionId, terminalId: sessionId, workspaceId: 'workspace', label: sessionId }))
    }
  })
  const host = mockHost({ capabilities: ['settings:own'],
    settings: { autoRefresh: false, autoCompaction: true } })
  const mounted = await mountWorker(worker, { host })
  try {
    await mounted.request('accounts.refresh')
    await flush()
    assert.deepEqual(posts.map(({ path }) => path).sort(), [
      '/api/session/ses_idle/compact', '/api/session/ses_working/compact'
    ])
    assert.ok(posts.every(({ body }) => /^msg_/.test((body as { id: string }).id)))
    assert.deepEqual((await mounted.request('quota.history')).attempts.map(({ status }) => status), ['queued', 'queued'])
    assert.equal((host.callsOf('statusBar.update').at(-1) as { text: string }).text, 'OC 5h 95%')
    await mounted.request('accounts.refresh')
    await flush()
    assert.equal(posts.length, 2)
    reset = true
    mock.timers.tick(hour)
    await mounted.request('accounts.refresh')
    await flush()
    assert.equal(posts.length, 2)
  } finally {
    await mounted.deactivate()
    mock.timers.reset()
  }
})

test('the status bar follows the acknowledged OpenCode account selection', async () => {
  let active = 'first'
  const worker = createWorker({
    async api(method) {
      if (method === 'post') active = 'second'
      return roster(active, ['first', 'second'])
    },
    async usage(credential) {
      return { rate_limit: { primary_window: {
        used_percent: credential.id === 'first' ? 12 : 76,
        limit_window_seconds: 18000, reset_at: 1893456000
      } } }
    }
  }, async () => undefined)
  const host = mockHost({ capabilities: ['settings:own'], settings: { autoRefresh: false } })
  const mounted = await mountWorker(worker, { host })
  try {
    await mounted.request('accounts.refresh')
    const selected = await mounted.request('accounts.select', { accountId: 'second' })
    assert.equal(selected.activeAccountId, 'second')
    assert.equal((host.callsOf('statusBar.update').at(-1) as { text: string }).text, 'OC 5h 76%')
    assert.equal(mounted.posts.at(-1)?.event, 'accounts.changed')
    assert.equal(
      (mounted.posts.at(-1)?.payload as { activeAccountId: string } | undefined)?.activeAccountId, 'second'
    )
  } finally {
    await mounted.deactivate()
  }
})

test('paused startup clears panel state without reading credentials or scheduling a reset check', async () => {
  const mounted = await mountWorker(createWorker({
    async api() { throw new Error('Paused startup must not read credentials') },
    async usage() { throw new Error('Paused startup must not fetch usage') }
  }, async () => undefined), {
    host: mockHost({ capabilities: ['settings:own'], settings: { autoRefresh: false } })
  })
  try {
    assert.deepEqual(mounted.posts.find(({ event }) => event === 'accounts.changed'), {
      event: 'accounts.changed',
      payload: { accounts: [], activeAccountId: null, updatedAt: null, error: null }
    })
    assert.deepEqual(mounted.posts.find(({ event }) => event === 'quota.history.changed'), {
      event: 'quota.history.changed', payload: { attempts: [] }
    })
  } finally {
    await mounted.deactivate()
  }
})
