// Synthetic sample GENERATORS for the demo seed — each builds a raw service-response bundle purely from the
// seeded synthetic toolkit (no literal data), and `pnpm seed-demo` draws it through the SAME `build` the live
// collector uses. Invoice totals on the wire are CENTS; the costs report's `amount.value` and the *_usd limits
// are already dollars; created/last_use are unix SECONDS. The build normalizes cents→USD.
// `documents` caps invoice history + key/usage lists; `users` drives the org roster.

import type { SampleConfig, SampleGen } from '@butinapp/sdk/testing'

import type { OpenaiBillingRaw, OpenaiKeysRaw, OpenaiMembersRaw, RawCostPage, RawInvoice } from './main.js'

// A masked key hint in OpenAI's already-redacted wire shape (sk-<segment>…<4>) — never a real secret.
const maskedSk = (g: SampleGen): string => `sk-${g.pick(['svcac', 'proj', 'user'])}${'*'.repeat(4)}${g.last4()}`

// One arrears invoice per month, issued the 1st of the month after the usage it bills. Totals climb so the
// monthly-spend chart has a visible trend.
const invoiceHistory = (g: SampleGen, n: number, baseCents: number, growthCents: number): RawInvoice[] =>
  g.repeat(n, (i) => {
    const total = baseCents + i * growthCents
    const id = g.id('in')

    return {
      id,
      number: `INV-00${40 + i}`,
      total,
      amount_due: total,
      tax: Math.round(total * 0.05),
      created: g.monthsAgo(i).startEpochSec,
      status: 'finalized',
      payment_status: 'paid',
      download_url: `/v1/dashboard/billing/invoices/${id}/pdf?download_token=${g.id('tok')}`
    }
  })

// Current-month daily costs in DOLLARS, deterministic walk, as the report returns them under each grouping:
// two projects per day by project, a few model line items per day by line item.
const costDays = (g: SampleGen, orgId: string, days: number, base: number, slope: number) => {
  const bucket = (i: number, results: Array<{ value: number; project?: [string, string]; lineItem?: string }>) => ({
    start_time_iso: `${g.day(days - i).date}T00:00:00`,
    results: results.map((r) => ({
      amount: { value: r.value, currency: 'usd' },
      organization_id: orgId,
      project_id: r.project?.[0] ?? null,
      project_name: r.project?.[1] ?? null,
      line_item: r.lineItem ?? null
    }))
  })
  const spend = (i: number) => base + i * slope

  const byProject: RawCostPage = {
    data: g.repeat(days, (i) =>
      bucket(i, [
        { value: spend(i) * 1.6, project: ['proj_default', 'Default'] },
        { value: spend(i) * 0.25, project: ['proj_rt', 'Realtime'] }
      ])
    )
  }
  const byLineItem: RawCostPage = {
    data: g.repeat(days, (i) =>
      bucket(i, [
        { value: spend(i), lineItem: 'gpt, input' },
        { value: spend(i) * 0.6, lineItem: 'gpt, output' },
        { value: spend(i) * 0.25, lineItem: 'reasoning, input' }
      ])
    )
  }

  return { byProject, byLineItem }
}

export const sampleOpenaiBilling = (g: SampleGen, config: SampleConfig): OpenaiBillingRaw => {
  const n = Math.min(config.documents, 5)
  const prod = g.company()
  const internal = g.company()

  return {
    capturedAt: g.pastDate(0),
    period: g.dayString(0).slice(0, 7),
    limits: { softLimitUsd: 5000, hardLimitUsd: 20_000, planTitle: 'Pay-as-you-go' },
    perOrgInvoices: [
      { orgId: 'org-prod', orgName: prod, invoices: invoiceHistory(g, n, g.amountCents(40_000, 80_000), 8_000) },
      { orgId: 'org-int', orgName: internal, invoices: invoiceHistory(g, n, g.amountCents(5_000, 12_000), 1_500) }
    ],
    perOrgUsage: [
      {
        org: { id: 'org-prod', title: prod, personal: false },
        ...costDays(g, 'org-prod', config.days, g.money(10, 20), 0.6)
      },
      {
        org: { id: 'org-int', title: internal, personal: false },
        ...costDays(g, 'org-int', config.days, g.money(1.5, 3.5), 0.1)
      }
    ]
  }
}

export const sampleOpenaiKeys = (g: SampleGen, config: SampleConfig): OpenaiKeysRaw => {
  const prod = g.company()
  const svc = g.person()
  const human = g.person()
  const legacyOwner = g.person()

  return {
    orgKeyLists: [
      {
        data: g.repeat(Math.min(config.documents, 4), (i) => ({
          sensitive_id: maskedSk(g),
          name: g.pick(['integration-production', 'realtime-bot', 'batch-worker', 'eval-runner']),
          tracking_id: g.id('key'),
          created: g.pastEpochSec(g.int(30, 400)),
          last_use: g.maybe(g.pastEpochSec(g.int(0, 30)), 0.8) ?? null,
          enabled: i !== 1,
          deleted_at: null,
          organization: { id: 'org-prod', title: prod },
          project: { id: i === 0 ? 'proj_default' : 'proj_rt', title: i === 0 ? 'Default' : 'Realtime' },
          user:
            i === 0
              ? { id: svc.id, name: svc.name, is_service_account: true }
              : { id: human.id, name: human.name, is_service_account: false }
        }))
      }
    ],
    userKeys: {
      data: [
        {
          sensitive_id: maskedSk(g),
          name: 'legacy-app',
          tracking_id: g.id('key'),
          created: g.pastEpochSec(g.int(400, 700)),
          last_use: null,
          enabled: true,
          deleted_at: null,
          organization: null,
          project: null,
          user: { id: legacyOwner.id, name: legacyOwner.name, is_service_account: false }
        }
      ]
    }
  }
}

export const sampleOpenaiMembers = (g: SampleGen, config: SampleConfig): OpenaiMembersRaw => {
  const roster = g.people(config.users)
  const first = roster[0]

  return {
    lists: [
      {
        members: {
          data: roster.map((p, i) => ({
            role: i === 0 ? 'owner' : 'reader',
            user: { id: p.id, name: p.name, email: p.email }
          }))
        }
      },
      {
        // The first member also belongs to the second org — first occurrence wins; one member has no name set,
        // and the service account is left out of the roster.
        members: {
          data: [
            ...(first ? [{ role: 'reader', user: { id: first.id, name: first.name, email: first.email } }] : []),
            { role: 'reader', user: { id: g.id('usr'), name: null, email: g.person().email } },
            { role: 'owner', is_service_account: true, user: { id: g.id('usr'), name: 'deploy-bot' } }
          ]
        }
      }
    ]
  }
}
