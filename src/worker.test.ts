import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { mock } from 'node:test'
import { createWorker } from './usage-worker'
import { KEEP_ALIVE, STOP_WARNING } from './quota-actions'

test('fresh active usage triggers chat warnings without altering status publishing', async () => {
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
      return 'submitted'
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
      "test-session: Finish what you're doing ASAP, you ran out of tokens and compact your session."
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

test('a scheduled ping rechecks quota even with display polling paused and disposal cancels further ticks', async () => {
  const minute = 60_000
  const start = 1_900_000_000_000
  const sent: string[] = []
  let refreshes = 0
  let slowStatus: Promise<{ ok: true }> | undefined
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start })
  const host = mockHost({
    capabilities: ['settings:own'],
    results: { 'statusBar.update': () => slowStatus ?? { ok: true } },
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
      return { rate_limit: {
        primary_window: {
          used_percent: 99, limit_window_seconds: 18000, reset_at: (start + 40 * minute) / 1000
        },
        secondary_window: {
          used_percent: 30, limit_window_seconds: 604800, reset_at: (start + 86400 * 1000) / 1000
        }
      } }
    }
  }, async () => undefined, {
    async list() { return [{ id: 'test-session', idle: true }] },
    async send(_id, message) { sent.push(message); return 'submitted' }
  })
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
  const mounted = await mountWorker(worker, { host })
  let disposed = false
  let finishStatus: (value: { ok: true }) => void = () => {}
  try {
    assert.equal(refreshes, 0)
    await mounted.request('accounts.refresh')
    await flush()
    assert.deepEqual(sent, [STOP_WARNING])
    mock.timers.tick(10 * minute - 1)
    await flush()
    assert.equal(refreshes, 1)

    // Latest quota was observed just before the tick, but status publishing is still pending.
    slowStatus = new Promise((resolve) => { finishStatus = resolve })
    const manual = mounted.request('accounts.refresh')
    await flush()
    assert.equal(refreshes, 2)
    mock.timers.tick(1)
    await flush()
    assert.equal(refreshes, 2)
    slowStatus = undefined
    finishStatus({ ok: true })
    await manual
    await flush()
    assert.equal(refreshes, 3)
    assert.deepEqual(sent, [STOP_WARNING, KEEP_ALIVE])
    await mounted.deactivate()
    disposed = true
    mock.timers.tick(10 * minute)
    await flush()
    assert.equal(refreshes, 3)
    assert.deepEqual(sent, [STOP_WARNING, KEEP_ALIVE])
  } finally {
    slowStatus = undefined
    finishStatus({ ok: true })
    if (!disposed) await mounted.deactivate()
    mock.timers.reset()
  }
})

test('a replacement paused worker clears accounts held by open panels', async () => {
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
    assert.deepEqual(mounted.posts.at(-1), {
      event: 'accounts.changed',
      payload: { accounts: [], activeAccountId: null, updatedAt: null, error: null }
    })
  } finally {
    await mounted.deactivate()
  }
})
