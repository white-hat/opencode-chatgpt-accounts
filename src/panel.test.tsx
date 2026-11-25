import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { AccountsState } from './protocol'

test('moves the active account to the top after the worker acknowledges a switch', async () => {
  const initial: AccountsState = {
    accounts: [
      { id: 'first-id', label: 'First', active: true, windows: [], error: null },
      { id: 'second-id', label: 'Second', active: false, windows: [], error: null }
    ],
    activeAccountId: 'first-id',
    updatedAt: null,
    error: null
  }
  let selected: string | undefined
  const host = mockHost({
    requests: {
      'accounts.get': () => initial,
      'accounts.select': ({ accountId }) => {
        selected = accountId
        return {
          ...initial,
          activeAccountId: 'second-id',
          accounts: [
            { id: 'first-id', label: 'First', active: false, windows: [], error: null },
            { id: 'second-id', label: 'Second', active: true, windows: [], error: null }
          ]
        }
      }
    }
  })
  const view = await mount(panel, { host })
  const displayedAccounts = () =>
    view.findAll({ type: 'Text', text: /^(First|Second)$/ }).map(({ text }) => text)
  assert.deepEqual(displayedAccounts(), ['First', 'Second'])
  await view.press({ text: 'Switch to Second' })
  assert.deepEqual(displayedAccounts(), ['Second', 'First'])
  assert.equal(selected, 'second-id')
  assert.equal(view.find({ text: 'Switch to Second' }), null)
  assert.ok(view.find({ text: 'Switch to First' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
