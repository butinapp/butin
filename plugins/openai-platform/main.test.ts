import { resultValidator, validateSamples } from '@butinapp/sdk/testing'
import { setReportingZone } from '@butinapp/sdk/util'
import { describe, expect, it, test } from 'vitest'

import {
  buildOpenaiBilling,
  buildOpenaiBillingTab,
  buildOpenaiKeys,
  buildOpenaiKeysResult,
  buildOpenaiMembers,
  buildOpenaiSpend,
  buildOpenaiSummaryResult,
  buildOpenaiUsage,
  buildOpenaiUsageTab,
  openaiPlugin,
  parseMintedSession,
  type RawApiKeyList,
  type RawCostBucket,
  type RawCostResult,
  type RawOrgInvoices,
  type RawOrgUserList,
  type RawOrgUsage,
  type SpendLimits
} from './main.js'

const validateCapabilityResult = resultValidator('USD')

test('openai plugin is well-formed', () => {
  expect(openaiPlugin.meta.id).toBe('openai-platform')
  expect(openaiPlugin.auth.kind).toBe('minted-jwt')
  expect(openaiPlugin.capabilities.map((c) => c.id)).toEqual(['summary', 'billing', 'usage', 'apiKeys', 'members'])
})

test('every capability declares a sample that is contract-valid', () => {
  expect(validateSamples(openaiPlugin)).toEqual([])
})

// ── members: org roster, merged + deduped across work orgs ─────────────────────────────────

describe('buildOpenaiMembers', () => {
  const orgA: RawOrgUserList = {
    members: {
      data: [
        { role: 'owner', user: { id: 'user-1', name: 'Jane Doe', email: 'jane@example.com' } },
        { role: 'reader', user: { id: 'user-2', name: 'John Doe', email: 'john@example.com' } }
      ]
    }
  }
  const orgB: RawOrgUserList = {
    // user-1 also belongs to the second org — first occurrence wins.
    members: {
      data: [
        { role: 'reader', user: { id: 'user-1', name: 'Jane Doe', email: 'jane@example.com' } },
        { role: 'reader', user: { id: 'user-3', name: null, email: 'test.user@example.com' } },
        { role: 'owner', is_service_account: true, user: { id: 'user-svc', name: 'deploy-bot' } }
      ]
    }
  }

  it('merges work-org user lists and dedupes by id (first wins)', () => {
    const { members } = buildOpenaiMembers([orgA, orgB])

    expect(members.map((m) => m.id)).toEqual(['user-1', 'user-2', 'user-3'])
    expect(members.find((m) => m.id === 'user-1')?.role).toBe('owner')
  })

  it('leaves service accounts out of the roster', () => {
    expect(buildOpenaiMembers([orgB]).members.map((m) => m.id)).not.toContain('user-svc')
  })

  it('maps name/email/role and tolerates a null name', () => {
    const member = buildOpenaiMembers([orgB]).members.find((m) => m.id === 'user-3')!

    expect(member).toMatchObject({ email: 'test.user@example.com', role: 'reader' })
    expect(member.name).toBeUndefined()
  })

  it('handles empty / absent input', () => {
    expect(buildOpenaiMembers(null).members).toEqual([])
    expect(buildOpenaiMembers([{}, { members: { data: [] } }]).members).toEqual([])
  })
})

// Synthetic fixtures. Invoice money fields (total/amount_due/tax) are in CENTS, the costs report's
// amount.value in dollars; created is unix seconds; sensitive_id is the already-masked key hint OpenAI
// returns. No real keys/orgs/emails.
const LIMITS: SpendLimits = { softLimitUsd: 4999.99998, hardLimitUsd: 19999.99998, planTitle: 'Pay-as-you-go' }

// ── billing: invoice history ─────────────────────────────────────────────────────────────

const SMALL_ORG: RawOrgInvoices = {
  orgId: 'org-small',
  orgName: 'Acme Dev',
  invoices: [
    {
      id: 'in_2',
      number: 'AAAA-0048',
      total: 26_924,
      amount_due: 26_924,
      tax: 1_282,
      created: 1_780_349_191, // 2026-06-01
      status: 'finalized',
      payment_status: 'paid',
      download_url: '/v1/dashboard/billing/invoices/in_2/pdf?download_token=tok2'
    },
    {
      id: 'in_1',
      number: 'AAAA-0047',
      total: 42_973,
      amount_due: 42_973,
      tax: 2_046,
      created: 1_777_674_083, // 2026-05-01
      status: 'finalized',
      payment_status: 'paid',
      download_url: '/v1/dashboard/billing/invoices/in_1/pdf?download_token=tok1'
    }
  ]
}

const BIG_ORG: RawOrgInvoices = {
  orgId: 'org-big',
  orgName: 'Acme Prod',
  invoices: [
    {
      id: 'in_b1',
      number: 'BBBB-0056',
      total: 8_018_914, // $80,189.14
      amount_due: 8_018_914,
      tax: 0,
      created: 1_781_040_000, // 2026-06-10
      status: 'finalized',
      payment_status: 'paid',
      download_url: null
    }
  ]
}

describe('buildOpenaiBilling', () => {
  it('normalizes cents → USD and the timestamp → YYYY-MM-DD', () => {
    const r = buildOpenaiBilling([SMALL_ORG], LIMITS)
    const first = r.invoices.find((i) => i.id === 'in_2')!

    expect(first.amount).toBeCloseTo(269.24, 2)
    expect(first.amountDue).toBeCloseTo(269.24, 2)
    expect(first.tax).toBeCloseTo(12.82, 2)
    expect(first.date).toBe('2026-06-01')
    expect(first.orgName).toBe('Acme Dev')
    expect(r.limits.softLimitUsd).toBeCloseTo(4999.99998, 4)
  })

  it('merges invoices across orgs and sorts newest-first', () => {
    const r = buildOpenaiBilling([SMALL_ORG, BIG_ORG], LIMITS)

    expect(r.invoices).toHaveLength(3)
    expect(r.invoices.map((i) => i.id)).toEqual(['in_b1', 'in_2', 'in_1'])
  })

  it('summarizes per-org totals, sorted by descending total', () => {
    const r = buildOpenaiBilling([SMALL_ORG, BIG_ORG], LIMITS)

    expect(r.orgs.map((o) => o.orgId)).toEqual(['org-big', 'org-small'])
    expect(r.orgs[0]!.total).toBeCloseTo(80189.14, 2)
    expect(r.orgs[0]!.count).toBe(1)
    expect(r.orgs[1]!.total).toBeCloseTo(269.24 + 429.73, 2)
    expect(r.orgs[1]!.count).toBe(2)
  })

  it('shows the payment status over the document lifecycle, falling back to the lifecycle', () => {
    const r = buildOpenaiBilling(
      [
        {
          orgId: 'org-x',
          orgName: 'X',
          invoices: [
            { id: 'in_paid', created: 1_780_349_191, status: 'finalized', payment_status: 'paid' },
            { id: 'in_draft', created: 1_777_674_083, status: 'draft' }
          ]
        }
      ],
      LIMITS
    )

    expect(r.invoices.map((i) => i.status)).toEqual(['paid', 'draft'])
  })

  it('returns a fully-shaped report for empty input', () => {
    const r = buildOpenaiBilling([], LIMITS)

    expect(r.invoices).toEqual([])
    expect(r.orgs).toEqual([])
    expect(r.limits).toEqual(LIMITS)
  })

  it('coalesces missing invoice fields to safe defaults', () => {
    const r = buildOpenaiBilling([{ orgId: 'org-x', orgName: 'X', invoices: [{ id: 'in_x' }] }], {
      softLimitUsd: null,
      hardLimitUsd: null,
      planTitle: null
    })
    const inv = r.invoices[0]!

    expect(inv.amount).toBe(0)
    expect(inv.status).toBe('unknown')
    expect(inv.number).toBeNull()
    expect(inv.date).toBeUndefined()
  })

  it('handles null input', () => {
    const r = buildOpenaiBilling(null, LIMITS)

    expect(r.invoices).toEqual([])
    expect(r.orgs).toEqual([])
  })
})

// ── billing: current-month spend ───────────────────────────────────────────────────────

// One costs-report bucket: its UTC day as the report writes it, plus results in dollars attributed to `org`.
const bucket = (day: string, org: string, results: RawCostResult[]): RawCostBucket => ({
  start_time_iso: `${day}T00:00:00`,
  results: results.map((r) => ({ organization_id: org, ...r }))
})
const usd = (value: number) => ({ value, currency: 'usd' })

// The same spend under both groupings: by project (Default 150 + Realtime 25 on Jun 1, Default 10 on Jun 2) and
// by line item (gpt-5.5 input 100 + output 50, o3 input 25 on Jun 1; gpt-5.5 input 10 on Jun 2).
const PROD: RawOrgUsage = {
  org: { id: 'org-PROD', title: 'Acme Prod', personal: false },
  byProject: {
    data: [
      bucket('2026-06-01', 'org-PROD', [
        { amount: usd(150), project_id: 'proj_A', project_name: 'Default' },
        { amount: usd(25), project_id: 'proj_B', project_name: 'Realtime' }
      ]),
      bucket('2026-06-02', 'org-PROD', [{ amount: usd(10), project_id: 'proj_A', project_name: 'Default' }])
    ]
  },
  byLineItem: {
    data: [
      bucket('2026-06-01', 'org-PROD', [
        { amount: usd(100), line_item: 'gpt-5.5, input' },
        { amount: usd(50), line_item: 'gpt-5.5, output' },
        { amount: usd(25), line_item: 'o3, input' }
      ]),
      bucket('2026-06-02', 'org-PROD', [{ amount: usd(10), line_item: 'gpt-5.5, input' }])
    ]
  }
}

const INTERNAL: RawOrgUsage = {
  org: { id: 'org-INT', title: 'Acme Internal', personal: false },
  byProject: {
    data: [bucket('2026-06-01', 'org-INT', [{ amount: usd(5), project_id: 'proj_C', project_name: 'Codex users' }])]
  },
  byLineItem: { data: [bucket('2026-06-01', 'org-INT', [{ amount: usd(5), line_item: 'gpt-5.5, input' }])] }
}

describe('buildOpenaiSpend', () => {
  it('sums a grand total across orgs from the by-project grouping (already dollars)', () => {
    const r = buildOpenaiSpend([PROD, INTERNAL], '2026-06-09T18:00:00.000Z', '2026-06')

    expect(r.grandTotal).toBe(190) // 150+25+10 + 5
    expect(r.currentMtd).toBe(190) // captured in the same month it covers → MTD
  })

  it('counts only rows attributed to the queried org, and reads a string amount', () => {
    const r = buildOpenaiSpend(
      [
        {
          org: { id: 'org-PARENT', title: 'Parent' },
          byProject: {
            data: [
              bucket('2026-06-01', 'org-PARENT', [{ amount: { value: '12.5', currency: 'usd' }, project_id: 'p' }]),
              bucket('2026-06-01', 'org-CHILD', [{ amount: usd(1000), project_id: 'q' }])
            ]
          },
          byLineItem: {}
        }
      ],
      '2026-06-09T18:00:00.000Z',
      '2026-06'
    )

    expect(r.grandTotal).toBe(12.5)
  })

  it('keeps each bucket on its UTC day whatever the reporting zone', () => {
    setReportingZone('America/Toronto')

    try {
      const r = buildOpenaiSpend([PROD], '2026-06-09T18:00:00.000Z', '2026-06')

      expect(r.daily.map((d) => d.date)).toEqual(['2026-06-01', '2026-06-02'])
    } finally {
      setReportingZone('utc')
    }
  })

  it('only reports MTD when the report covers the current (captured) month', () => {
    const past = buildOpenaiSpend([PROD, INTERNAL], '2026-06-09T18:00:00.000Z', '2026-05')

    expect(past.currentMtd).toBeNull()
    expect(past.grandTotal).toBe(190)
  })

  it('produces a daily total series summed across orgs, sorted by date', () => {
    const r = buildOpenaiSpend([PROD, INTERNAL], '2026-06-09T18:00:00.000Z', '2026-06')

    expect(r.daily).toEqual([
      { date: '2026-06-01', value: 180 }, // 100+50+25 (prod) + 5 (internal)
      { date: '2026-06-02', value: 10 }
    ])
  })

  it('handles empty input', () => {
    const r = buildOpenaiSpend(null, '2026-06-09T18:00:00.000Z', '2026-06')

    expect(r.grandTotal).toBe(0)
    expect(r.currentMtd).toBe(0) // current month, zero spend
    expect(r.daily).toEqual([])
  })
})

// ── usage: the current-month $ breakdown (project × model) ─────────────────────────────────

describe('buildOpenaiUsage', () => {
  it('aggregates spend by project across orgs, sorted desc with shares + a stable key', () => {
    const u = buildOpenaiUsage([PROD, INTERNAL])

    expect(u.total).toBe(190)
    expect(u.byProject.map((p) => [p.project, p.spend])).toEqual([
      ['Default', 160], // proj_A: 100 + 50 + 10
      ['Realtime', 25], // proj_B
      ['Codex users', 5] // proj_C (org-INT)
    ])
    expect(u.byProject[0]!.orgName).toBe('Acme Prod')
    expect(u.byProject[0]!.key).toBe('org-PROD:proj_A') // <orgId>:<projectId> — the per-project ledger key
    expect(u.byProject[0]!.share).toBeCloseTo(160 / 190, 4)
  })

  it('aggregates spend by model from the by-line-item grouping (name up to the first comma)', () => {
    const u = buildOpenaiUsage([PROD, INTERNAL])

    expect(u.byModel.map((m) => [m.model, m.spend])).toEqual([
      ['gpt-5.5', 165], // input + output across both orgs
      ['o3', 25]
    ])
    expect(u.byModel[0]!.share).toBeCloseTo(165 / 190, 4)
  })

  it('produces a long-format daily-by-project series for the stacked chart', () => {
    const u = buildOpenaiUsage([PROD, INTERNAL])

    expect(u.daily.filter((d) => d.date === '2026-06-01')).toEqual(
      expect.arrayContaining([
        { date: '2026-06-01', project: 'Default', value: 150 }, // 100 + 50
        { date: '2026-06-01', project: 'Realtime', value: 25 },
        { date: '2026-06-01', project: 'Codex users', value: 5 }
      ])
    )
    expect(u.daily).toContainEqual({ date: '2026-06-02', project: 'Default', value: 10 })
  })

  it('handles empty input', () => {
    expect(buildOpenaiUsage(null)).toEqual({ total: 0, byProject: [], byModel: [], daily: [] })
  })
})

describe('buildOpenaiUsageTab', () => {
  it('emits by-project + by-model tables and a stacked daily chart, contract-valid, no rollup summary', () => {
    const r = buildOpenaiUsageTab(buildOpenaiUsage([PROD, INTERNAL]))

    expect(validateCapabilityResult(r)).toEqual([]) // contract-valid
    expect(r.summaries ?? []).toEqual([]) // detail tab — Summary owns the single spend rollup

    const byProject = r.datasets.find((d) => d.id === 'usageByProject')
    const byModel = r.datasets.find((d) => d.id === 'usageByModel')
    const daily = (r.views ?? []).find((v) => v.type === 'timeseries')

    // The by-project table is keyed off the per-project id so its MTD spend accumulates a per-row Trend.
    expect(byProject?.shape === 'table' && byProject.key).toBe('key')
    expect(byModel?.shape === 'table' && byModel.key).toBe('model')
    expect(daily?.type === 'timeseries' && daily.stackBy).toBe('project')
  })

  it('drops every section when there is no usage', () => {
    const r = buildOpenaiUsageTab(buildOpenaiUsage([]))

    expect(r.datasets).toEqual([])
    expect(r.views ?? []).toEqual([])
  })
})

// ── billing: result composition ──────────────────────────────────────────────────────────

// ── Summary tab — lean: spend.mtd headline + monthly chart + spend-limit stats, no detail tables ────────

describe('buildOpenaiSummaryResult', () => {
  it('is lean: spend.mtd headline + monthly chart, no per-org / invoice detail datasets', () => {
    const billing = buildOpenaiBilling([SMALL_ORG, BIG_ORG], LIMITS)
    const spend = buildOpenaiSpend([PROD, INTERNAL], '2026-06-09T18:00:00.000Z', '2026-06')
    const r = buildOpenaiSummaryResult(billing, spend)

    expect(validateCapabilityResult(r)).toEqual([]) // contract-valid
    expect(r.summaries?.[0]?.section).toBe('spend')
    expect(r.summaries?.[0]?.basis).toBe('accrued') // a live open-period accrual, so backfill seeds the open month's bar
    expect(r.summaries?.[0]?.value).toBe(190) // the live MTD, not the arrears invoice total
    expect(r.datasets.find((d) => d.id === 'monthly')).toBeDefined() // the spark/chart stays

    // The detail tables belong to the Billing tab — they must NOT be on Summary.
    expect(r.datasets.find((d) => d.id === 'orgs')).toBeUndefined()
    expect(r.datasets.find((d) => d.id === 'invoices')).toBeUndefined()

    // budget used = MTD spend / hard limit, as a 0..1 fraction the percent role formats
    const account = r.datasets.find((d) => d.id === 'account')

    if (account?.shape === 'record') {
      expect(account.fields.find((f) => f.key === 'budgetUsed')?.role).toBe('percent')
      expect(account.value.budgetUsed).toBeCloseTo(190 / 19999.99998, 6)
    }
  })

  it('buckets each arrears invoice under the month it covers, not its issue month', () => {
    // OpenAI issues a day or two into a month billing the prior month: these are real issue instants — 2026-07-02
    // (covers June) and 2026-06-01 (covers May). The monthly chart / Overview must show them under June / May,
    // else the current month reads a phantom bar equal to last month's bill. A plain day-minus-1 wouldn't reach
    // the prior month from Jul 02.
    const arrears: RawOrgInvoices = {
      orgId: 'org-arrears',
      orgName: 'Arrears',
      invoices: [
        { id: 'jul', total: 7_757_168, created: 1_782_957_933, status: 'paid' }, // issued 2026-07-02 → covers June
        { id: 'jun', total: 8_018_914, created: 1_780_348_753, status: 'paid' } // issued 2026-06-01 → covers May
      ]
    }
    const billing = buildOpenaiBilling([arrears], LIMITS)
    const spend = buildOpenaiSpend([PROD, INTERNAL], '2026-07-14T18:00:00.000Z', '2026-07')
    const r = buildOpenaiSummaryResult(billing, spend)
    const monthly = r.datasets.find((d) => d.id === 'monthly')
    const months = monthly?.shape === 'table' ? monthly.rows.map((row) => row.month) : []

    expect(months).toContain('2026-06') // the Jul-01 invoice lands in June
    expect(months).toContain('2026-05') // the Jun-01 invoice lands in May
    expect(months).not.toContain('2026-07') // the current month has no invoice bar — the headline MTD stands
  })

  it('omits the spend summary when there is no current-month spend (past period)', () => {
    const billing = buildOpenaiBilling([SMALL_ORG], LIMITS)
    const spend = buildOpenaiSpend([PROD], '2026-06-09T18:00:00.000Z', '2026-05') // past month → currentMtd null
    const r = buildOpenaiSummaryResult(billing, spend)

    expect(r.summaries).toBeUndefined()
  })
})

// ── Billing tab — the detail: per-org breakdown + downloadable invoices, no spend.mtd rollup ────────────

describe('buildOpenaiBillingTab', () => {
  it('emits the per-org + invoice detail datasets, with no spend.mtd summary', () => {
    const billing = buildOpenaiBilling([SMALL_ORG, BIG_ORG], LIMITS)
    const r = buildOpenaiBillingTab(billing)

    expect(validateCapabilityResult(r)).toEqual([]) // contract-valid
    expect(r.summaries ?? []).toEqual([]) // detail tab — never feeds the Overview rollup
    expect(r.datasets.find((d) => d.id === 'orgs')).toBeDefined()
    expect(r.datasets.find((d) => d.id === 'invoices')).toBeDefined()
    expect(r.datasets.find((d) => d.id === 'monthly')).toBeUndefined() // the chart lives on Summary

    // Both detail tables carry a ledger key off the unique provider id (threaded hidden) so they accumulate.
    const orgs = r.datasets.find((d) => d.id === 'orgs')
    const invoices = r.datasets.find((d) => d.id === 'invoices')

    expect(orgs?.shape === 'table' && orgs.key).toBe('orgId')
    expect(invoices?.shape === 'table' && invoices.key).toBe('id')
    expect(invoices?.shape === 'table' && invoices.rows.find((row) => row.status === 'paid')?.id).toBe('in_b1')
  })

  it('downloads through fetchFile, each row carrying the org it is listed back from', () => {
    const r = buildOpenaiBillingTab(buildOpenaiBilling([SMALL_ORG], LIMITS))
    const invoices = r.datasets.find((d) => d.id === 'invoices')
    const view = (r.views ?? []).find((v) => v.type === 'table' && v.dataset === 'invoices')

    expect(view?.type === 'table' && view.files?.source).toEqual({ fetch: true })
    expect(invoices?.shape === 'table' && invoices.rows.map((row) => [row.id, row.orgId])).toEqual([
      ['in_2', 'org-small'],
      ['in_1', 'org-small']
    ])
  })

  it('drops a section with zero rows', () => {
    const r = buildOpenaiBillingTab(buildOpenaiBilling([], LIMITS))

    expect(r.datasets.find((d) => d.id === 'orgs')).toBeUndefined()
    expect(r.datasets.find((d) => d.id === 'invoices')).toBeUndefined()
  })
})

// ── apiKeys ────────────────────────────────────────────────────────────────────────────

// sensitive_id is the already-masked hint OpenAI returns (sk-…suffix) — synthetic here.
const ORG_KEYS: RawApiKeyList = {
  data: [
    {
      sensitive_id: 'sk-svcac****5x0A',
      name: 'integration-production',
      tracking_id: 'key_a',
      created: 1_780_075_593,
      last_use: 1_781_000_000,
      enabled: true,
      deleted_at: null,
      organization: { id: 'org-PROD', title: 'Acme Prod' },
      project: { id: 'proj_3', title: 'Integration' },
      user: { id: 'u1', name: 'svc prod', is_service_account: true }
    },
    {
      sensitive_id: 'sk-abc****dead',
      name: 'deleted key',
      tracking_id: 'key_del',
      created: 1_700_000_000,
      last_use: null,
      enabled: true,
      deleted_at: 1_779_000_000, // deleted → excluded
      organization: { id: 'org-PROD', title: 'Acme Prod' },
      project: { id: 'proj_3', title: 'Integration' },
      user: { id: 'u1', name: 'svc prod', is_service_account: true }
    }
  ]
}

const USER_KEYS: RawApiKeyList = {
  data: [
    {
      sensitive_id: 'sk-LCwdG****UecX',
      name: 'legacy-app',
      tracking_id: 'key_legacy',
      created: 1_683_731_406,
      last_use: 1_683_731_857,
      enabled: true,
      deleted_at: null,
      organization: null,
      project: null, // legacy / user-level key
      user: { id: 'uY', name: 'Sam Example', is_service_account: false }
    }
  ]
}

describe('buildOpenaiKeys', () => {
  it('flattens org + legacy keys, dropping deleted ones', () => {
    const r = buildOpenaiKeys([ORG_KEYS], USER_KEYS)

    expect(r.totalKeys).toBe(2) // deleted key excluded
    expect(r.keys.map((k) => k.id).sort()).toEqual(['key_a', 'key_legacy'])
  })

  it('marks project-less keys as legacy and counts them', () => {
    const r = buildOpenaiKeys([ORG_KEYS], USER_KEYS)
    const legacy = r.keys.find((k) => k.id === 'key_legacy')!

    expect(legacy.legacy).toBe(true)
    expect(legacy.projectTitle).toBeNull()
    expect(legacy.creator).toBe('Sam Example')
    expect(r.legacyKeys).toBe(1)
  })

  it('normalizes org/project/last-used for project keys', () => {
    const r = buildOpenaiKeys([ORG_KEYS], USER_KEYS)
    const k = r.keys.find((k) => k.id === 'key_a')!

    expect(k.orgTitle).toBe('Acme Prod')
    expect(k.projectTitle).toBe('Integration')
    expect(k.legacy).toBe(false)
    expect(k.isServiceAccount).toBe(true)
    expect(k.lastUsed).toBe('2026-06-09')
    expect(k.created).toBe('2026-05-29')
  })

  it('sorts by last used desc, never-used last', () => {
    const withNever: RawApiKeyList = {
      data: [
        {
          tracking_id: 'k_never',
          name: 'never',
          created: 1_700_000_000,
          last_use: null,
          enabled: true,
          project: { id: 'p', title: 'P' },
          organization: { id: 'o', title: 'O' }
        },
        {
          tracking_id: 'k_recent',
          name: 'recent',
          created: 1_700_000_000,
          last_use: 1_781_000_000,
          enabled: true,
          project: { id: 'p', title: 'P' },
          organization: { id: 'o', title: 'O' }
        }
      ]
    }
    const r = buildOpenaiKeys([withNever], { data: [] })

    expect(r.keys.map((k) => k.id)).toEqual(['k_recent', 'k_never'])
  })

  it('handles empty input', () => {
    const r = buildOpenaiKeys(null, null)

    expect(r.keys).toEqual([])
    expect(r.totalKeys).toBe(0)
  })
})

describe('buildOpenaiKeysResult', () => {
  it('maps the inventory onto the apiKeys table with masked hints', () => {
    const r = buildOpenaiKeysResult(buildOpenaiKeys([ORG_KEYS], USER_KEYS))
    const keysTable = r.datasets.find((d) => d.id === 'keys')!

    expect(keysTable.shape).toBe('table')
    const rows = keysTable.shape === 'table' ? keysTable.rows : []
    const masks = rows.map((row) => row.masked)

    expect(masks).toContain('sk-svcac****5x0A')
    expect(masks).toContain('sk-LCwdG****UecX')
  })

  it('folds the project title into the key name', () => {
    const r = buildOpenaiKeysResult(buildOpenaiKeys([ORG_KEYS], { data: [] }))
    const keysTable = r.datasets.find((d) => d.id === 'keys')!
    const rows = keysTable.shape === 'table' ? keysTable.rows : []

    expect(rows.some((row) => row.name === 'integration-production · Integration')).toBe(true)
  })

  it('emits a contract-valid result', () => {
    const r = buildOpenaiKeysResult(buildOpenaiKeys([ORG_KEYS], USER_KEYS))

    expect(validateCapabilityResult(r)).toEqual([])
  })
})

// ── auth mint ──────────────────────────────────────────────────────────────────────────

describe('parseMintedSession', () => {
  it('reads the sess token and org list (nested user.session shape)', () => {
    const r = parseMintedSession({
      user: {
        session: { sensitive_id: 'sess-abc123' },
        orgs: {
          data: [
            { id: 'org-1', title: 'Acme Prod', personal: false },
            { id: 'org-personal', title: 'Personal', personal: true }
          ]
        }
      }
    })

    expect(r.sessToken).toBe('sess-abc123')
    expect(r.orgs).toHaveLength(2)
    expect(r.orgs[0]).toEqual({ id: 'org-1', title: 'Acme Prod', personal: false })
    expect(r.orgs[1]!.personal).toBe(true)
  })

  it('tolerates the flat session shape', () => {
    const r = parseMintedSession({ session: { sensitive_id: 'sess-flat' }, user: { orgs: { data: [] } } })

    expect(r.sessToken).toBe('sess-flat')
    expect(r.orgs).toEqual([])
  })

  it('defaults org title to its id and personal to false', () => {
    const r = parseMintedSession({ user: { session: { sensitive_id: 'sess-x' }, orgs: { data: [{ id: 'org-9' }] } } })

    expect(r.orgs[0]).toEqual({ id: 'org-9', title: 'org-9', personal: false })
  })

  it('returns an empty session for missing/empty input', () => {
    expect(parseMintedSession(null).sessToken).toBe('')
    expect(parseMintedSession({}).orgs).toEqual([])
  })
})
