import { assert, test } from 'orca/testing'
import { createAccountService } from './accounts'

test('normalizes ChatGPT accounts and quota without exposing credentials', async () => {
  const service = createAccountService({
    api: async () => ({
      data: [
        {
          id: 'a',
          integrationID: 'openai',
          label: 'Personal',
          active: true,
          value: {
            type: 'oauth',
            methodID: 'chatgpt-browser',
            access: 'secret-token',
            expires: null,
            metadata: { accountID: 'account-id' }
          }
        },
        { id: 'other', integrationID: 'other', value: {} }
      ]
    }),
    usage: async () => ({
      rate_limit: {
        primary_window: { used_percent: 18, limit_window_seconds: 18000, reset_at: 1700000000 },
        secondary_window: { used_percent: 30, limit_window_seconds: 604800, reset_at: 1700000100 }
      }
    })
  })
  const state = await service.refresh()
  const [active] = state.accounts
  assert.ok(typeof active.usageStartedAt === 'number' && active.usageStartedAt <= state.updatedAt!)
  assert.deepEqual(state.accounts, [
    {
      id: 'a',
      label: 'Personal',
      active: true,
      windows: [
        { name: '5h', usedPercent: 18, resetsAt: 1700000000000 },
        { name: '7d', usedPercent: 30, resetsAt: 1700000100000 }
      ],
      usageStartedAt: active.usageStartedAt,
      error: null
    }
  ])
  assert.equal(state.activeAccountId, 'a')
  assert.equal(JSON.stringify(state).includes('secret-token'), false)
})

test('selects only a listed account and verifies activation', async () => {
  let active = 'a'
  const service = createAccountService({
    api: async (method, path) => {
      if (method === 'post') {
        assert.equal(path, '/api/credential/b%2Fid/activate')
        active = 'b/id'
        return {}
      }
      return {
        data: ['a', 'b/id'].map((id) => ({
          id,
          integrationID: 'openai',
          label: id,
          active: id === active,
          value: { type: 'oauth', methodID: 'chatgpt-headless', access: 'token' }
        }))
      }
    },
    usage: async () => ({ rate_limit: {} })
  })
  assert.equal((await service.select('b/id')).activeAccountId, 'b/id')
  assert.equal((await service.select('unknown')).activeAccountId, 'b/id')
})

test('activation errors retain selection and never expose transport errors', async () => {
  const service = createAccountService({
    api: async (method) => {
      if (method === 'post') {
        throw new Error('secret-token')
      }
      return {
        data: ['a', 'b'].map((id) => ({
          id,
          integrationID: 'openai',
          label: id,
          active: id === 'a',
          value: { type: 'oauth', methodID: 'chatgpt-token-sharing', access: 'token' }
        }))
      }
    },
    usage: async () => {
      throw new Error('secret-token')
    }
  })
  await service.refresh()
  const state = await service.select('b')
  assert.equal(state.activeAccountId, 'a')
  assert.equal(state.accounts.length, 2)
  assert.equal(JSON.stringify(state).includes('secret-token'), false)
  assert.equal(typeof state.error, 'string')
})

test('expired credentials and invalid quota produce account errors without fabricated usage', async () => {
  const service = createAccountService({
    api: async () => ({
      data: ['expired', 'invalid'].map((id) => ({
        id,
        integrationID: 'openai',
        label: id,
        active: id === 'expired',
        value: {
          type: 'oauth',
          methodID: 'chatgpt-browser',
          access: 'token',
          expires: id === 'expired' ? 1 : null
        }
      }))
    }),
    usage: async () => ({
      rate_limit: { primary_window: { used_percent: 101, limit_window_seconds: 18000 } }
    })
  })
  const state = await service.refresh()
  assert.deepEqual(
    state.accounts.map((account) => account.windows),
    [[], []]
  )
  assert.notEqual(state.accounts[0].error, null)
  assert.notEqual(state.accounts[1].error, null)
})
