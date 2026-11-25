import { defineCheck } from 'orca/testing'

const base = { settings: { autoRefresh: false }, capabilities: ['settings:own'] }

export default defineCheck({
  accounts: {
    ...base,
    requests: {
      'accounts.get': {
        accounts: [
          {
            id: 'one',
            label: 'Personal',
            active: true,
            windows: [{ name: 'Weekly', usedPercent: 35, resetsAt: 2000000000000 }],
            error: null
          },
          {
            id: 'two',
            label: 'Work',
            active: false,
            windows: [{ name: 'Weekly', usedPercent: 80, resetsAt: null }],
            error: null
          }
        ],
        activeAccountId: 'one',
        updatedAt: 1900000000000,
        error: null
      }
    }
  },
  unavailable: {
    ...base,
    requests: {
      'accounts.get': {
        accounts: [],
        activeAccountId: null,
        updatedAt: null,
        error: 'Unable to contact OpenCode. Check the executable path and sign-in.'
      }
    }
  },
  empty: {
    ...base,
    requests: {
      'accounts.get': { accounts: [], activeAccountId: null, updatedAt: null, error: null }
    }
  }
})
