import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createWorker } from './usage-worker'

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
