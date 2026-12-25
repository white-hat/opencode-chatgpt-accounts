import { assert, test } from 'orca/testing'
import type { AccountTransport } from './accounts'
import type { AccountsState, UsageWindow } from './protocol'
import { createQuotaActions, createQuotaHistory } from './quota-actions'

const resetAt = 4_102_444_800_000
const fiveHours: UsageWindow = { name: '5h', usedPercent: 95, resetsAt: resetAt }
const week: UsageWindow = { name: '7d', usedPercent: 96, resetsAt: resetAt + 86_400_000 }
const preferences = { autoCompaction: true, warningThresholdPercent: 95 }
const target = { sessionId: 'ses_test', terminalId: 'term_test', workspaceId: 'workspace', label: 'Test' }
const state = (...windows: UsageWindow[]): AccountsState => ({
  activeAccountId: 'a', updatedAt: Date.now(), error: null,
  accounts: [{ id: 'a', active: true, label: 'Account', error: null, windows }]
})
const roster = (id = 'a') => ({ data: [{
  id, label: 'Account', active: true, integrationID: 'openai',
  value: { type: 'oauth', methodID: 'chatgpt-browser', access: 'mock' }
}] })
const match = (path: string) => path === '/api/session/ses_test'
  ? { data: { id: target.sessionId, model: { providerID: 'openai' } } }
  : { data: [{ type: 'assistant', credentialID: 'a', model: { providerID: 'openai' } }] }

test('only fresh, unexpired active ChatGPT quota at the threshold triggers discovery', async () => {
  let scans = 0
  const api: AccountTransport['api'] = async () => { throw new Error('unexpected CLI call') }
  const context = { async listTargets() { scans++; return [] } }
  const quota = createQuotaActions(api, preferences, context)
  await createQuotaActions(api, { ...preferences, autoCompaction: false }, context).observe(state(fiveHours))
  await quota.observe({ ...state(fiveHours), updatedAt: null })
  await quota.observe({ ...state(fiveHours), error: 'Unavailable' })
  await quota.observe(state({ ...fiveHours, usedPercent: 94.99 }))
  await quota.observe(state({ ...fiveHours, resetsAt: Date.now() - 1 }))
  await quota.observe(state({ ...fiveHours, resetsAt: null }))
  await quota.observe(state({ ...fiveHours, name: '1h' }))
  assert.equal(scans, 0)
  await quota.observe(state(fiveHours))
  assert.equal(scans, 1)
})

test('the current service must still use the account that triggered the quota check', async () => {
  const calls: string[] = []
  const quota = createQuotaActions(async (method, path) => {
    calls.push(`${method} ${path}`)
    return path === '/api/credential' ? roster('switched') : match(path)
  }, preferences, { async listTargets() { return [target] } })
  await quota.observe(state(fiveHours))
  assert.ok(calls.includes('get /api/credential'))
  assert.ok(calls.every((call) => call.startsWith('get ')))
})

test('never queues compaction when an undo was staged during verification', async () => {
  let records = 0
  let staged = false
  let posts = 0
  const quota = createQuotaActions(async (method, path) => {
    if (method === 'post') { posts++; return {} }
    if (path === '/api/credential') { staged = true; return roster() }
    if (path === '/api/session/ses_test') {
      records++
      if (staged) return { data: { id: 'ses_test', model: { providerID: 'openai' }, revert: { messageID: 'msg_undo' } } }
    }
    return match(path)
  }, preferences, { async listTargets() { return [target] } })
  await quota.observe(state(fiveHours))
  assert.equal(posts, 0)
  assert.equal(records, 2)
})

test('verifies inherited models using the OpenCode agent and model catalog in the session location', async () => {
  const posts: string[] = []
  let configuredProvider: string | undefined
  const quota = createQuotaActions(async (method, path) => {
    if (method === 'post') { posts.push(path); return {} }
    if (path === '/api/credential') return roster()
    if (path === '/api/session/ses_test') return { data: {
      id: 'ses_test', agent: 'build', location: { directory: '/project' }
    } }
    if (path === '/api/agent/build?location%5Bdirectory%5D=%2Fproject') return { data: {
      id: 'build', model: configuredProvider ? { providerID: configuredProvider, id: 'other' } : undefined
    } }
    if (path === '/api/model?location%5Bdirectory%5D=%2Fproject') {
      return { data: [{ providerID: 'openai', id: 'sol' }, { providerID: 'other', id: 'other' }] }
    }
    return { data: [{ type: 'assistant', credentialID: 'a', model: { providerID: 'openai', id: 'sol' } }] }
  }, preferences, { async listTargets() { return [target] } })
  configuredProvider = 'other'
  await quota.observe(state(fiveHours))
  assert.deepEqual(posts, [])
  configuredProvider = undefined
  await quota.observe(state(fiveHours))
  assert.deepEqual(posts, ['/api/session/ses_test/compact'])
})

test('does not queue compaction after the original terminal changes session', async () => {
  let scans = 0
  let posts = 0
  const quota = createQuotaActions(async (method, path) => {
    if (method === 'post') { posts++; return {} }
    return path === '/api/credential' ? roster() : match(path)
  }, preferences, {
    async listTargets() { return [++scans === 1 ? target : { ...target, sessionId: 'ses_replacement' }] }
  })
  await quota.observe(state(fiveHours))
  assert.equal(posts, 0)
  assert.equal(scans, 2)
})

test('a busy session must be owned by the shared service that will run compaction', async () => {
  const calls: string[] = []
  const quota = createQuotaActions(async (method, path) => {
    if (path === '/api/credential') return roster()
    if (path === '/api/session/active') return { data: { ses_owned: { type: 'running' } } }
    if (method === 'post') {
      calls.push(path)
      return { data: {} }
    }
    if (path.includes('/message?')) return match(path)
    return { data: { id: path.split('/').at(-1), model: { providerID: 'openai' }, time: { busy: 100, idle: 50 } } }
  }, preferences, {
    async listTargets() {
      return ['ses_owned', 'ses_foreign'].map((sessionId) => ({ ...target, sessionId, terminalId: sessionId }))
    }
  })
  await quota.observe(state(fiveHours))
  assert.deepEqual(calls, ['/api/session/ses_owned/compact'])
})

test('one request covers both high windows and lost admissions stay unconfirmed', async () => {
  const history = createQuotaHistory()
  const journal = new Map<string, number>()
  const attempts: string[] = []
  const api: AccountTransport['api'] = async (method, path, _, body) => {
    if (path === '/api/credential') return roster()
    if (method === 'get') return match(path)
    assert.equal(path, '/api/session/ses_test/compact')
    attempts.push(body!.id)
    throw new Error('Lost reply')
  }
  const context = { history, journal, async listTargets() { return [target] } }
  const quota = createQuotaActions(api, preferences, context)
  await quota.observe(state(fiveHours, week))
  await createQuotaActions(api, preferences, context).observe(state(week))
  assert.deepEqual(history.snapshot().attempts.map(({ status }) => status), ['unconfirmed'])
  assert.equal(attempts.length, 1)
  await createQuotaActions(api, preferences, { ...context, journal: new Map() }).observe(state(week, fiveHours))
  assert.equal(attempts.length, 2)
  assert.equal(attempts[0], attempts[1])
})

test('cancellation during account verification prevents a compact request', async () => {
  let started!: () => void
  const verifying = new Promise<void>((resolve) => { started = resolve })
  let posts = 0
  const quota = createQuotaActions(async (method, path, signal) => {
    if (method === 'post') { posts++; return {} }
    if (path === '/api/credential') return roster()
    started()
    await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }))
    return match(path)
  }, preferences, { async listTargets() { return [target] } })
  const observing = quota.observe(state(fiveHours))
  await verifying
  await quota.cancel()
  await observing
  assert.equal(posts, 0)
})
