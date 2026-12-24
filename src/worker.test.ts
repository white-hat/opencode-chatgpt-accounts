import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { mock } from 'node:test'
import { RESUME_MESSAGE } from './quota-actions'
import { createQuotaHistory } from './quota-history'
import { createWorker } from './usage-worker'

test('fresh active usage mails the exact self-compaction command without altering status publishing', async () => {
  const sent: string[] = []
  const worker = createWorker({
    async api() {
      return { data: [{
        id: 'active', label: 'Active', active: true, integrationID: 'openai',
        value: { type: 'oauth', methodID: 'chatgpt-browser', access: 'mock' }
      }] }
    },
    async usage() {
      return { rate_limit: { primary_window: {
        used_percent: 95, limit_window_seconds: 18000, reset_at: Date.now() / 1000 + 3600
      } } }
    }
  }, async () => undefined, {
    async list() {
      return [{ id: 'test-session', idle: true }]
    },
    async send(id, message) {
      sent.push(`${id}: ${message}`)
      return 'accepted'
    }
  })
  const host = mockHost({
    capabilities: ['settings:own'],
    settings: { autoRefresh: false, compactionWarnings: true }
  })
  const mounted = await mountWorker(worker, { host })
  try {
    await mounted.request('accounts.refresh')
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(sent, [
      'test-session: ChatGPT quota is near its limit. Before continuing your task, run this command now to queue compaction for your own OpenCode session: `opencode api post "/api/session/$OPENCODE_SESSION_ID/compact" --data \'{}\'`.'
    ])
    assert.equal((host.callsOf('statusBar.update').at(-1) as { text: string }).text, 'OC 5h 95%')
  } finally {
    await mounted.deactivate()
  }
})

test('the status bar follows the acknowledged OpenCode account selection', async () => {
  let active = 'first'
  const worker = createWorker(
    {
      async api(method) {
        if (method === 'post') {
          active = 'second'
        }
        return {
          data: ['first', 'second'].map((id) => ({
            id,
            label: id,
            active: id === active,
            integrationID: 'openai',
            value: { type: 'oauth', methodID: 'chatgpt-browser', access: id }
          }))
        }
      },
      async usage(credential) {
        return {
          rate_limit: {
            primary_window: {
              used_percent: credential.id === 'first' ? 12 : 76,
              limit_window_seconds: 18000,
              reset_at: 1893456000
            }
          }
        }
      }
    },
    async () => undefined
  )
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own'],
    settings: { autoRefresh: false }
  })
  const mounted = await mountWorker(worker, { host })
  try {
    await mounted.request('accounts.refresh')
    const selected = await mounted.request('accounts.select', { accountId: 'second' })
    assert.equal(selected.activeAccountId, 'second')
    const update = host.callsOf('statusBar.update').at(-1) as { text: string }
    assert.equal(update.text, 'OC 5h 76%')
    assert.equal(mounted.posts.at(-1)?.event, 'accounts.changed')
    assert.equal(
      (mounted.posts.at(-1)?.payload as { activeAccountId: string } | undefined)?.activeAccountId,
      'second'
    )
  } finally {
    await mounted.deactivate()
  }
})

test('polling paused: one reset check resumes the same session, with no periodic keep-alives', async () => {
  const minute = 60_000
  const start = 1_900_000_000_000
  const sent: string[] = []
  let refreshes = 0
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start })
  const host = mockHost({
    capabilities: ['settings:own'],
    settings: {
      autoRefresh: false, compactionWarnings: true, sessionKeepAlive: true, keepAliveMinutes: 45
    }
  })
  const worker = createWorker({
    async api() {
      return { data: [{
        id: 'active', label: 'Active', active: true, integrationID: 'openai',
        value: { type: 'oauth', methodID: 'chatgpt-browser', access: 'mock' }
      }] }
    },
    async usage() {
      refreshes++
      const recovered = Date.now() >= start + 40 * minute
      return { rate_limit: {
        primary_window: {
          used_percent: recovered ? 4 : 99, limit_window_seconds: 18000,
          reset_at: (start + (recovered ? 340 : 40) * minute) / 1000
        },
        secondary_window: {
          used_percent: 30, limit_window_seconds: 604800, reset_at: (start + 86400 * 1000) / 1000
        }
      } }
    }
  }, async () => undefined, {
    async list() {
      return [{ id: 'test-session', idle: true, sessionId: 'verified-session', label: 'Workspace · OpenCode' }]
    },
    async send(_id, message) { sent.push(message); return 'accepted' }
  })
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
  const mounted = await mountWorker(worker, { host })
  try {
    assert.equal(refreshes, 0)
    await mounted.request('accounts.refresh')
    await flush()
    assert.equal(sent.length, 1)
    mock.timers.tick(10 * minute)
    await flush()
    assert.equal(refreshes, 1)
    assert.equal(sent.length, 1)
    mock.timers.tick(30 * minute)
    await flush()
    assert.equal(refreshes, 2)
    assert.deepEqual(sent.slice(1), [RESUME_MESSAGE])
    mock.timers.tick(10 * minute)
    await flush()
    assert.equal(refreshes, 2)
    assert.deepEqual((await mounted.request('quota.history')).messages, [
      { id: 2, session: 'Workspace · OpenCode', kind: 'resume', at: start + 40 * minute, delivery: 'accepted' },
      { id: 1, session: 'Workspace · OpenCode', kind: 'keep-alive', at: start, delivery: 'accepted' }
    ])
    assert.equal(mounted.posts.filter(({ event }) => event === 'quota.history.changed').length, 3)
  } finally {
    await mounted.deactivate()
    mock.timers.reset()
  }
})

test('a replacement paused worker clears accounts and history held by open panels', async () => {
  const mounted = await mountWorker(
    createWorker(
      {
        async api() {
          throw new Error('Paused startup must not read credentials')
        },
        async usage() {
          throw new Error('Paused startup must not fetch usage')
        }
      },
      async () => undefined
    ),
    {
      host: mockHost({ capabilities: ['settings:own'], settings: { autoRefresh: false } })
    }
  )
  try {
    assert.deepEqual(mounted.posts.find(({ event }) => event === 'accounts.changed'), {
      event: 'accounts.changed',
      payload: { accounts: [], activeAccountId: null, updatedAt: null, error: null }
    })
    assert.deepEqual(mounted.posts.find(({ event }) => event === 'quota.history.changed'), {
      event: 'quota.history.changed',
      payload: { messages: [] }
    })
  } finally {
    await mounted.deactivate()
  }
})

test('a replacement worker completes a pending resume even when new warnings are disabled', async () => {
  const minute = 60_000
  const start = 1_900_000_000_000
  const resetAt = start + 10 * minute
  const history = createQuotaHistory()
  const sent: string[] = []
  let refreshes = 0
  let confirmed = false
  let active = 'active'
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start })
  const host = (compactionWarnings: boolean) => mockHost({
    capabilities: ['settings:own'], settings: { autoRefresh: false, compactionWarnings }
  })
  const journal = new Map()
  const worker = () => createWorker({
    async api() {
      return { data: [{
        id: active, label: 'Active', active: true, integrationID: 'openai',
        value: { type: 'oauth', methodID: 'chatgpt-browser', access: 'mock' }
      }] }
    },
    async usage() {
      refreshes++
      return { rate_limit: { primary_window: {
        used_percent: confirmed ? 5 : 97, limit_window_seconds: 18000,
        reset_at: (confirmed ? resetAt + 300 * minute : resetAt) / 1000
      } } }
    }
  }, async () => undefined, {
    async list() { return [{ id: 'terminal', sessionId: 'session', idle: true, label: 'OpenCode' }] },
    async send(_id, message) { sent.push(message); return 'accepted' }
  }, { profile: 'same-profile', history, journal })
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
  let mounted: Awaited<ReturnType<typeof mountWorker>> | undefined
  try {
    mounted = await mountWorker(worker(), { host: host(true) })
    await mounted.request('accounts.refresh')
    await flush()
    await mounted.deactivate()
    mounted = await mountWorker(worker(), { host: host(false) })
    assert.deepEqual((await mounted.request('quota.history')).messages.map(({ kind }) => kind), ['compaction'])
    active = 'other-account'
    mock.timers.tick(10 * minute)
    await flush()
    assert.equal(refreshes, 2)
    assert.equal(sent.length, 1)
    confirmed = true
    active = 'active'
    mock.timers.tick(2 * minute)
    await flush()
    assert.equal(refreshes, 3)
    assert.equal(sent[1], RESUME_MESSAGE)
    assert.deepEqual((await mounted.request('quota.history')).messages.map(({ kind }) => kind), ['resume', 'compaction'])
  } finally {
    await mounted?.deactivate()
    mock.timers.reset()
  }
})

test('a replacement paused worker checks a pending resume near the end of its retry window', async () => {
  const minute = 60_000
  const resetAt = 1_900_000_000_000
  const now = resetAt + 28.5 * minute
  const history = createQuotaHistory()
  history.track({ profile: 'same-profile', account: 'active', targetId: 'terminal', sessionId: 'session',
    label: 'OpenCode', windows: [{ name: '5h', resetsAt: resetAt }] }, resetAt - 1)
  const messages: string[] = []
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const mounted = await mountWorker(createWorker({
    async api() {
      return { data: [{
        id: 'active', label: 'Active', active: true, integrationID: 'openai',
        value: { type: 'oauth', methodID: 'chatgpt-browser', access: 'mock' }
      }] }
    },
    async usage() {
      return { rate_limit: { primary_window: {
        used_percent: 4, limit_window_seconds: 18000, reset_at: (resetAt + 300 * minute) / 1000
      } } }
    }
  }, async () => undefined, {
    async list() { return [{ id: 'terminal', sessionId: 'session', idle: true }] },
    async send(_id, message) { messages.push(message); return 'accepted' }
  }, { profile: 'same-profile', journal: new Map(), history }), {
    host: mockHost({ capabilities: ['settings:own'], settings: { autoRefresh: false, compactionWarnings: true } })
  })
  try {
    mock.timers.tick(1)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(messages, [RESUME_MESSAGE])
  } finally {
    await mounted.deactivate()
    mock.timers.reset()
  }
})
