import { keys } from '@butinapp/sdk/presets'
import { resultValidator, validateSamples } from '@butinapp/sdk/testing'
import { expect, test } from 'vitest'

import {
  buildTypesafeBilling,
  buildTypesafeBillingTab,
  buildTypesafeKeys,
  buildTypesafeSummary,
  buildTypesafeUsage,
  type RawTypesafeBilling,
  type RawTypesafeKeys,
  type RawUsage,
  typesafePlugin
} from './main.js'

const validate = resultValidator('USD')

test('every capability declares a sample that is contract-valid', () => {
  expect(validateSamples(typesafePlugin)).toEqual([])
})

test('the descriptor declares the four tabs, the incremental daily-spend union, and the invoice download', () => {
  expect(typesafePlugin.capabilities.map((c) => c.id)).toEqual(['summary', 'billing', 'usage', 'apiKeys'])

  const [summary, billingTab] = typesafePlugin.capabilities

  expect(summary?.incremental).toMatchObject({ listKey: 'spend', id: 'day', timestamp: 'day' })
  expect(billingTab?.fetchFile).toBeTypeOf('function')
  // The console API refuses requests without same-origin Fetch Metadata.
  expect(typesafePlugin.transport).toMatchObject({ requiresBrowserEngine: true, origin: 'https://console.typesafe.ai' })
})

// All fixtures are SYNTHETIC — the wire's field layout with invented ids, amounts, and dates.
const billingFixture: RawTypesafeBilling = {
  overview: {
    billing: {
      plan: 'pay_as_you_go',
      spent: 4.75,
      freeCreditsRemaining: 5,
      balance: 92.5,
      purchased: 87.5,
      resetsInDays: 1,
      cycleLabel: 'March 2019',
      paymentMethod: { kind: 'card', brand: 'Visa', last4: '1111', expMonth: 4, expYear: 2099 },
      autoPay: { threshold: 20, refillTo: 100 },
      invoiceEmail: 'billing@example.com'
    },
    payments: [
      {
        id: 'in_test_003',
        invoiceUrl: 'https://example.com/invoices/in_test_003',
        createdAt: '2019-03-02T10:00:00Z',
        reason: 'manual_payment',
        description: 'Purchased',
        amount: 50,
        status: 'Failed'
      },
      // A zero-amount invoice payment and a draft are not charges.
      { id: 'in_test_004', createdAt: '2019-03-02T09:00:00Z', reason: 'invoice_payment', amount: 0, status: 'Paid' },
      { id: 'in_test_005', createdAt: '2019-03-01T09:00:00Z', reason: 'manual_payment', amount: 25, status: 'Draft' },
      {
        id: 'in_test_006',
        invoiceUrl: null,
        createdAt: '2019-02-10T09:00:00Z',
        reason: 'invoice_payment',
        amount: 12.5,
        status: 'Pending'
      },
      // Also carried on its grant below — listed once.
      {
        id: 'in_test_002',
        invoiceUrl: 'https://example.com/invoices/in_test_002',
        createdAt: '2019-02-20T08:00:01Z',
        reason: 'manual_payment',
        description: 'Purchased',
        amount: 200,
        status: 'Paid'
      }
    ],
    credits: [
      {
        id: 'grant_test_1',
        amount: 100,
        remaining: 0,
        createdAt: '2019-01-15T12:00:00.000000Z',
        expiresAt: '2020-02-01T00:00:00Z',
        reason: 'purchased_credits',
        payment: {
          id: 'in_test_001',
          invoiceUrl: 'https://example.com/invoices/in_test_001',
          createdAt: '2019-01-15T12:00:01Z',
          reason: 'auto_reload',
          description: 'Auto-recharge',
          amount: 100,
          status: 'Paid'
        }
      },
      {
        id: 'grant_test_2',
        amount: 200,
        remaining: 87.5,
        createdAt: '2019-02-20T08:00:00.000000Z',
        expiresAt: '2020-03-01T00:00:00Z',
        reason: 'purchased_credits',
        payment: {
          id: 'in_test_002',
          invoiceUrl: 'https://example.com/invoices/in_test_002',
          createdAt: '2019-02-20T08:00:01Z',
          reason: 'manual_payment',
          description: 'Purchased',
          amount: 200,
          status: 'Paid'
        }
      },
      {
        id: 'grant_test_3',
        amount: 5,
        remaining: 5,
        createdAt: '2019-01-01T00:00:00Z',
        reason: 'free_credits',
        payment: null
      }
    ]
  },
  // Out of order on purpose — build sorts oldest-first.
  spend: [
    { day: '2019-03-01', cost: 0.75 },
    { day: '2019-02-27', cost: 1.25 },
    { day: '2019-03-02', cost: 4 },
    { day: '2019-02-28', cost: 2.5 }
  ]
}

// --- billing ---

test('billing unions the loose charges with the grant-bought ones, drops non-charges, and sorts newest-first', () => {
  const b = buildTypesafeBilling(billingFixture)

  expect(b.payments.map((p) => p.id)).toEqual(['in_test_003', 'in_test_002', 'in_test_006', 'in_test_001'])
  expect(b.payments[0]).toEqual({
    id: 'in_test_003',
    date: '2019-03-02',
    description: 'Purchased',
    amount: 50,
    status: 'Failed',
    hostedUrl: 'https://example.com/invoices/in_test_003'
  })
  // No description on the wire → the humanized reason.
  expect(b.payments[2]).toMatchObject({ description: 'Invoice Payment', status: 'Pending', hostedUrl: null })
})

test('billing maps credit grants (source off the buying charge) and the account fields', () => {
  const b = buildTypesafeBilling(billingFixture)

  expect(b.credits).toEqual([
    {
      id: 'grant_test_2',
      date: '2019-02-20',
      source: 'Purchased',
      amount: 200,
      remaining: 87.5,
      expiresAt: '2020-03-01'
    },
    {
      id: 'grant_test_1',
      date: '2019-01-15',
      source: 'Auto-recharge',
      amount: 100,
      remaining: 0,
      expiresAt: '2020-02-01'
    },
    { id: 'grant_test_3', date: '2019-01-01', source: 'Free Credits', amount: 5, remaining: 5, expiresAt: undefined }
  ])

  expect(b).toMatchObject({
    plan: 'Pay As You Go',
    cycle: 'March 2019',
    resetsInDays: 1,
    spent: 4.75,
    balance: 92.5,
    purchased: 87.5,
    freeCredits: 5,
    autoRecharge: { threshold: 20, refillTo: 100 },
    card: 'Visa •••• 1111 (exp 4/2099)',
    invoiceEmail: 'billing@example.com'
  })
  expect(b.dailySpend.map((d) => d.date)).toEqual(['2019-02-27', '2019-02-28', '2019-03-01', '2019-03-02'])
})

test('summary carries the accrued spend, the monthly chart summed from daily cost, and the prepaid cards', () => {
  const result = buildTypesafeSummary(billingFixture)

  expect(validate(result)).toEqual([])
  expect(result.summaries?.[0]).toMatchObject({ section: 'spend', value: 4.75, basis: 'accrued' })

  const monthly = result.datasets.find((d) => d.id === 'monthly')

  expect(monthly?.shape === 'table' && monthly.rows).toEqual([
    { month: '2019-02', amount: 3.75 },
    { month: '2019-03', amount: 4.75 }
  ])

  const account = result.datasets.find((d) => d.id === 'account')

  expect(account?.shape === 'record' && account.value).toEqual({
    currentMtd: 4.75,
    plan: 'Pay As You Go',
    balance: 92.5,
    autoRecharge: 'on',
    lastCharge: 'Failed'
  })

  const stat = result.views?.find((v) => v.type === 'stat')

  expect(stat?.type === 'stat' && stat.fields).toContainEqual({
    key: 'currentMtd',
    caption: 'accrued · resets in 1 day'
  })
  expect(stat?.type === 'stat' && stat.fields).toContainEqual({ key: 'lastCharge', caption: '2019-03-02' })
})

test('billing tab renders the account record, the keyed credit grants, and the downloadable charges', () => {
  const result = buildTypesafeBillingTab(billingFixture)

  expect(validate(result)).toEqual([])
  expect(result.datasets.map((d) => d.id)).toEqual(['account', 'credits', 'payments'])
  expect(result.summaries).toBeUndefined()

  const account = result.datasets.find((d) => d.id === 'account')

  expect(account?.shape === 'record' && account.value).toMatchObject({
    autoRecharge: 'on',
    rechargeBelow: 20,
    refillTo: 100,
    card: 'Visa •••• 1111 (exp 4/2099)'
  })

  const payments = result.datasets.find((d) => d.id === 'payments')

  expect(payments?.shape === 'table' && payments.key).toBe('id')
  expect(payments?.shape === 'table' && payments.rows[0]).toMatchObject({
    id: 'in_test_003',
    name: 'Invoice 2019-03-02 in_test_003'
  })
  expect(result.views?.find((v) => v.dataset === 'payments')).toMatchObject({
    files: { source: { fetch: true }, ext: 'pdf' }
  })
})

test('billing tolerates an empty overview: no chart rows, no tables, still contract-valid', () => {
  const empty: RawTypesafeBilling = { overview: {}, spend: [] }
  const b = buildTypesafeBilling(empty)

  expect(b).toMatchObject({ plan: 'unknown', spent: null, balance: 0, autoRecharge: null, card: null, payments: [] })
  expect(validate(buildTypesafeSummary(empty))).toEqual([])
  expect(buildTypesafeSummary(empty).summaries).toBeUndefined()

  const tab = buildTypesafeBillingTab(empty)

  expect(validate(tab)).toEqual([])
  expect(tab.datasets.map((d) => d.id)).toEqual(['account'])
  expect(tab.datasets[0]?.shape === 'record' && tab.datasets[0].value).toMatchObject({ autoRecharge: 'off' })
})

// --- usage ---

const usageFixture: RawUsage = {
  buckets: [
    {
      day: '2019-02-27',
      workspaceId: 'ws_test',
      apiKeyId: 'key_test_a',
      apiKeyName: 'alpha',
      apiKeyCreatorEmail: 'dev@example.com',
      userId: null,
      userEmail: null,
      requests: 10,
      inputTokens: 1000,
      outputTokens: 100
    },
    { day: '2019-03-01', apiKeyId: 'key_test_a', apiKeyName: 'alpha', requests: 3, inputTokens: 300, outputTokens: 30 },
    { day: '2019-03-02', apiKeyId: 'key_test_a', apiKeyName: 'alpha', requests: 2, inputTokens: 200, outputTokens: 20 },
    {
      day: '2019-03-02',
      apiKeyId: 'key_test_b',
      apiKeyName: 'beta',
      apiKeyCreatorEmail: 'ops@example.com',
      requests: 1,
      inputTokens: 5000,
      outputTokens: 500
    },
    // Keyless usage by a signed-in user.
    {
      day: '2019-03-01',
      apiKeyId: null,
      apiKeyName: null,
      userId: 'user_test_1',
      userEmail: 'dev@example.com',
      requests: 4,
      inputTokens: 40,
      outputTokens: 4
    }
  ]
}

test('usage sums the newest month into metrics + a per-key table, and every day into the token trend', () => {
  const result = buildTypesafeUsage(usageFixture)

  expect(validate(result)).toEqual([])

  const head = result.datasets.find((d) => d.id === 'usage')

  expect(head?.shape === 'record' && head.value).toEqual({ period: '2019-03-01 → 2019-03-02' })

  const metrics = result.datasets.find((d) => d.id === 'metrics')

  expect(metrics?.shape === 'table' && metrics.rows.map((r) => [r.label, r.value])).toEqual([
    ['Requests', 10],
    ['Input tokens', 5540],
    ['Output tokens', 554]
  ])

  const daily = result.datasets.find((d) => d.id === 'daily')

  expect(daily?.shape === 'table' && daily.rows).toEqual([
    { date: '2019-02-27', value: 1100 },
    { date: '2019-03-01', value: 374 },
    { date: '2019-03-02', value: 5720 }
  ])

  const byKey = result.datasets.find((d) => d.id === 'byKey')

  expect(byKey?.shape === 'table' && byKey.rows).toEqual([
    { id: 'key_test_b', name: 'beta', user: 'ops@example.com', requests: 1, inputTokens: 5000, outputTokens: 500 },
    { id: 'key_test_a', name: 'alpha', user: null, requests: 5, inputTokens: 500, outputTokens: 50 },
    {
      id: 'user:user_test_1',
      name: '(no API key)',
      user: 'dev@example.com',
      requests: 4,
      inputTokens: 40,
      outputTokens: 4
    }
  ])
})

test('usage with no buckets renders zeroed metrics and no per-key table', () => {
  const result = buildTypesafeUsage({})

  expect(validate(result)).toEqual([])
  expect(result.datasets.map((d) => d.id)).toEqual(['metrics'])
})

// --- API keys ---

const keysFixture: RawTypesafeKeys = {
  keys: {
    api_keys: [
      {
        id: 'key_test_a',
        name: 'alpha',
        api_key_redacted: 'apikey_1111...2222',
        active: true,
        created: '2019-01-02T03:04:05.123456'
      },
      {
        id: 'key_test_b',
        name: 'beta',
        api_key_redacted: 'apikey_3333...4444',
        active: false,
        created: '2019-01-05T00:00:00'
      },
      { id: 'key_test_c', name: '', active: true }
    ]
  },
  usage: {
    buckets: [
      { day: '2019-02-27', apiKeyId: 'key_test_a', requests: 10 },
      { day: '2019-03-02', apiKeyId: 'key_test_a', requests: 2 },
      { day: '2019-03-01', apiKeyId: 'key_test_b', requests: 1 },
      // A bucket with no requests is not a use.
      { day: '2019-03-02', apiKeyId: 'key_test_c', requests: 0 }
    ]
  }
}

test('keys take their last-used day off the newest usage bucket with requests; an inactive key reads revoked', () => {
  expect(buildTypesafeKeys(keysFixture).keys).toEqual([
    {
      id: 'key_test_a',
      name: 'alpha',
      masked: 'apikey_1111...2222',
      createdAt: '2019-01-02T03:04:05.123456',
      lastUsedAt: '2019-03-02',
      revoked: false
    },
    {
      id: 'key_test_b',
      name: 'beta',
      masked: 'apikey_3333...4444',
      createdAt: '2019-01-05T00:00:00',
      lastUsedAt: '2019-03-01',
      revoked: true
    },
    {
      id: 'key_test_c',
      name: '(unnamed)',
      masked: undefined,
      createdAt: undefined,
      lastUsedAt: undefined,
      revoked: false
    }
  ])

  const result = keys.result(buildTypesafeKeys(keysFixture))

  expect(validate(result)).toEqual([])

  const table = result.datasets.find((d) => d.id === 'keys')

  expect(table?.shape === 'table' && table.rows[0]).toMatchObject({ createdAt: '2019-01-02', lastUsedAt: '2019-03-02' })
})

test('keys still list when the usage read failed', () => {
  const k = buildTypesafeKeys({ ...keysFixture, usage: null })

  expect(k.keys).toHaveLength(3)
  expect(k.keys.every((key) => key.lastUsedAt === undefined)).toBe(true)
})
