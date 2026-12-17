import { DateTime } from '@butinapp/sdk/libs'
import { members } from '@butinapp/sdk/presets'
import { resultValidator, validateSamples } from '@butinapp/sdk/testing'
import { currentMonthKey } from '@butinapp/sdk/util'
import { expect, test } from 'vitest'

import {
  buildInfisicalBilling,
  buildInfisicalBillingResult,
  buildInfisicalMembers,
  buildInfisicalSummary,
  buildInfisicalUsage,
  humanizeMetric,
  type InfisicalBillingInput,
  infisicalPlugin,
  jidFromSetCookie,
  setCookieValue,
  type InfisicalUsageInput
} from './main.js'

const validateCapabilityResult = resultValidator('USD')

test('every capability declares a sample that is contract-valid', () => {
  expect(validateSamples(infisicalPlugin)).toEqual([])
})

// All fixtures below are SYNTHETIC — invented org ids, amounts, and Stripe-shaped ids (no real account
// data). Dates that must be "this month" are derived from the structure, not hard-coded.
const thisMonth15 = DateTime.fromISO(`${currentMonthKey()}-15`).toFormat('LLLL d, yyyy', { locale: 'en-US' })

const billingFixture: InfisicalBillingInput = {
  overview: {
    overview: {
      subState: 'active',
      planName: 'Team_pro',
      billing: { monthlyRecurring: 30 },
      payment: { brand: 'visa', last4: '1111', expMonth: 8, expYear: 2099 },
      billingDetails: { name: 'Sample Org', email: 'billing@example.com' },
      // DOLLARS + display dates. Out of order on purpose — build*() sorts newest-first.
      invoices: [
        {
          id: 'in_aaa',
          number: 'A-1',
          date: 'January 10, 2026',
          amount: 12,
          paid: true,
          pdfUrl: 'https://example.com/in_aaa.pdf'
        },
        {
          id: 'in_ccc',
          number: 'A-3',
          date: thisMonth15,
          amount: 25,
          paid: true,
          pdfUrl: 'https://example.com/in_ccc.pdf'
        },
        { id: 'in_bbb', number: 'A-2', date: 'February 9, 2026', amount: 12, paid: false, pdfUrl: null }
      ],
      entitlements: {
        // A product the org is not on carries no seats.
        other_product: { entitled: false, dimensions: [{ key: 'identities', used: 99, onDemandRate: 1 }] },
        secret_management: {
          entitled: true,
          renewsOn: 'July 1, 2026',
          dimensions: [{ key: 'identities', used: 3, onDemandRate: 10 }]
        }
      }
    }
  },
  identities: { breakdown: { total: 3, userCount: 2, scopedCount: 1 } }
}

// --- auth helpers (rotating-refresh cookie write-back) ---

test('setCookieValue replaces an existing jid and appends a missing one, preserving other pairs', () => {
  expect(setCookieValue('jid=old; other=keep', 'jid', 'new')).toBe('jid=new; other=keep')
  expect(setCookieValue('other=keep', 'jid', 'new')).toBe('other=keep; jid=new')
})

test('jidFromSetCookie pulls the rotated jid from a string or an array of Set-Cookie lines', () => {
  expect(jidFromSetCookie('jid=rotated123; Path=/api; HttpOnly')).toBe('rotated123')
  expect(jidFromSetCookie(['session=x; Path=/', 'jid=rotated456; HttpOnly'])).toBe('rotated456')
  expect(jidFromSetCookie(undefined)).toBeUndefined()
  expect(jidFromSetCookie(['nojid=here'])).toBeUndefined()
})

// --- billing normalization ---

test('billing parses display dates, sorts invoices newest-first, and reads seats off the entitled product', () => {
  const r = buildInfisicalBilling(billingFixture)

  expect(r.invoices.map((i) => i.number)).toEqual(['A-3', 'A-2', 'A-1'])
  expect(r.invoices[0]).toMatchObject({ amount: 25, status: 'paid', pdfUrl: 'https://example.com/in_ccc.pdf' })
  expect(r.invoices[1]).toMatchObject({ id: 'in_bbb', date: '2026-02-09', amount: 12, status: 'open' }) // unpaid → open
  expect(r.invoices[2]).toMatchObject({ id: 'in_aaa', date: '2026-01-10' })

  expect(r.subscription).toEqual({
    plan: 'Team Pro',
    status: 'active',
    unitAmount: 10,
    quantity: 3,
    users: 2,
    identities: 1,
    monthlySubtotal: 30,
    renewsOn: '2026-07-01'
  })

  expect(r.paymentMethod).toEqual({ brand: 'visa', last4: '1111', expMonth: 8, expYear: 2099 })
  expect(r.contact).toEqual({ name: 'Sample Org', email: 'billing@example.com' })
})

test('billing leaves an unparseable invoice date undated rather than guessing', () => {
  const r = buildInfisicalBilling({
    overview: { overview: { invoices: [{ id: 'in_x', date: '2026-13-45', amount: 1 }] } }
  })

  expect(r.invoices[0]?.date).toBeUndefined()
})

test('billing currentMtd sums only invoices dated to the current calendar month', () => {
  const r = buildInfisicalBilling(billingFixture)

  expect(r.currentMtd).toBe(25) // only this month's invoice (A-3, $25); A-1/A-2 are older
})

test('billing tolerates empty input and produces a valid summary + billing result', () => {
  const empty = buildInfisicalBilling({})

  expect(empty.invoices).toEqual([])
  expect(empty.currentMtd).toBe(0)
  expect(empty.paymentMethod).toBeNull()
  expect(empty.subscription).toMatchObject({ plan: 'unknown', quantity: 0, monthlySubtotal: 0 })

  expect(validateCapabilityResult(buildInfisicalSummary({}))).toEqual([])
  expect(validateCapabilityResult(buildInfisicalBillingResult({}))).toEqual([])
})

test('summary is a valid billing result carrying spend.mtd + the monthly spark + plan/seat stats', () => {
  const result = buildInfisicalSummary(billingFixture)

  expect(validateCapabilityResult(result)).toEqual([])
  expect(result.summaries?.[0]?.section).toBe('spend')
  expect(result.summaries?.[0]?.value).toBe(25)
  expect(result.summaries?.[0]?.spark).toMatchObject({ dataset: 'monthly', x: 'month', y: 'amount' })

  const account = result.datasets.find((d) => d.id === 'account')

  expect(account?.shape).toBe('record')

  if (account?.shape === 'record') {
    expect(account.value.plan).toBe('Team Pro')
    expect(account.value.seats).toBe(3)
    expect(account.value.baseFee).toBe(30)
  }

  expect(result.summaries?.[0]?.basis).toBe('invoiced')
})

test('billing result exposes a downloadable invoices table + subscription/contact/card keyvalues', () => {
  const result = buildInfisicalBillingResult(billingFixture)

  expect(validateCapabilityResult(result)).toEqual([])

  const invoiceView = result.views?.find((v) => v.type === 'table' && v.dataset === 'invoices')

  expect(invoiceView).toMatchObject({ files: { source: { url: 'pdfUrl' }, ext: 'pdf' } })

  // keyed by the unique invoice number so an invoice's status accumulates as it flips open→paid.
  const invoices = result.datasets.find((d) => d.id === 'invoices')

  expect(invoices?.shape === 'table' && invoices.key).toBe('number')

  expect(result.datasets.map((d) => d.id)).toEqual(['subscription', 'contact', 'paymentMethod', 'invoices'])

  // The long invoices table renders last, after the compact context panels.
  expect(result.views?.at(-1)).toMatchObject({ type: 'table', dataset: 'invoices' })
})

test('billing result omits the payment-method keyvalue when no card is on file', () => {
  const overview = billingFixture.overview?.overview
  const result = buildInfisicalBillingResult({ overview: { overview: { ...overview, payment: null } } })

  expect(result.datasets.find((d) => d.id === 'paymentMethod')).toBeUndefined()
  expect(result.views?.some((v) => v.dataset === 'paymentMethod')).toBe(false)
})

// --- usage normalization ---

const usageFixture: InfisicalUsageInput = {
  plan: { plan: { workspacesUsed: 7, workspaceLimit: null, memberLimit: 10, identityLimit: 5 } },
  identities: { breakdown: { total: 6, userCount: 4, scopedCount: 2 } },
  productStats: {
    secretManager: { secretsCount: 128, environmentsCount: 3 },
    kms: { keysCount: 5 },
    customThing: { widgetsCount: 9 } // unknown group → humanized label
  }
}

test('humanizeMetric drops the Count suffix, splits camelCase, title-cases the head', () => {
  expect(humanizeMetric('secretsCount')).toBe('Secrets')
  expect(humanizeMetric('environmentsCount')).toBe('Environments')
  expect(humanizeMetric('widgetsCount')).toBe('Widgets')
})

test('usage maps the identity split + projects to count metrics and joins product counts', () => {
  const result = buildInfisicalUsage(usageFixture)

  expect(validateCapabilityResult(result)).toEqual([])

  const metrics = result.datasets.find((d) => d.id === 'metrics')

  expect(metrics?.shape).toBe('table')

  if (metrics?.shape === 'table') {
    expect(metrics.rows).toEqual([
      { label: 'Members', value: 4, unit: 'seats', limit: 10, cost: null },
      { label: 'Machine identities', value: 2, unit: 'seats', limit: 5, cost: null },
      { label: 'Projects', value: 7, unit: 'projects', limit: null, cost: null }
    ])
  }

  const products = result.datasets.find((d) => d.id === 'products')

  if (products?.shape === 'table') {
    expect(products.rows).toContainEqual({ product: 'Secret Manager', metric: 'Secrets', count: 128 })
    expect(products.rows).toContainEqual({ product: 'KMS', metric: 'Keys', count: 5 })
    expect(products.rows).toContainEqual({ product: 'Custom Thing', metric: 'Widgets', count: 9 })
    // (product, metric) uniquely identifies a resource row → the ledger key.
    expect(products.key).toEqual(['product', 'metric'])
  }
})

test('usage tolerates empty input and stays a valid result with no money summary', () => {
  const result = buildInfisicalUsage({})

  expect(validateCapabilityResult(result)).toEqual([])
  expect(result.summaries).toBeUndefined() // seats carry no cost → no usage.primary
  expect(result.datasets.find((d) => d.id === 'products')).toBeUndefined()
})

// --- members normalization (SYNTHETIC roster) ---

test('members maps membership.user first/last → name, plus email + top-level role', () => {
  const { members } = buildInfisicalMembers({
    users: [
      {
        id: 'mem_1',
        role: 'admin',
        user: { id: 'usr_1', firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.test' }
      },
      // No last name → name is just the first; no firstName → undefined name.
      {
        id: 'mem_2',
        role: 'member',
        user: { id: 'usr_2', firstName: 'Grace', lastName: null, email: 'grace@example.test' }
      },
      {
        id: 'mem_3',
        role: 'no-access',
        user: { id: 'usr_3', firstName: null, lastName: null, email: 'anon@example.test' }
      }
    ]
  })

  expect(members).toEqual([
    { id: 'mem_1', name: 'Ada Lovelace', email: 'ada@example.test', role: 'admin' },
    { id: 'mem_2', name: 'Grace', email: 'grace@example.test', role: 'member' },
    { id: 'mem_3', name: undefined, email: 'anon@example.test', role: 'no-access' }
  ])
})

test('members tolerates empty / missing input', () => {
  expect(buildInfisicalMembers({ users: [] }).members).toEqual([])
  expect(buildInfisicalMembers(undefined).members).toEqual([])
  expect(validateCapabilityResult(members.result(buildInfisicalMembers({ users: [] })))).toEqual([])
})

// --- descriptor ---

test('infisical is a rotating-refresh plugin over the jid cookie with an org config field', () => {
  expect(infisicalPlugin.auth.kind).toBe('rotating-refresh')
  expect('resolve' in infisicalPlugin.auth && typeof infisicalPlugin.auth.resolve === 'function').toBe(true)
  expect(infisicalPlugin.session?.requiredCookie).toBe('jid')
  expect(infisicalPlugin.session?.cookieDomains).toContain('infisical.com')
  expect(infisicalPlugin.transport?.engine ?? 'node').toBe('node')

  // The org id is auto-captured from the dashboard URL, so the config field is an optional override.
  const orgField = infisicalPlugin.config?.fields.find((f) => f.key === 'organizationId')

  expect(orgField).toMatchObject({ kind: 'text' })
  expect(orgField?.required).toBeFalsy()
  expect(infisicalPlugin.session?.captureFromUrl).toContainEqual({
    pattern: '/organizations/([0-9a-fA-F-]{36})',
    storeAs: 'organizationId'
  })

  expect(infisicalPlugin.capabilities.map((c) => c.id)).toEqual(['summary', 'billing', 'usage', 'members'])
})
