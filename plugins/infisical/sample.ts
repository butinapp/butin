// Synthetic sample GENERATORS for the demo seed — each builds a raw service payload purely from the seeded
// synthetic toolkit (no literal data), and `pnpm seed-demo` draws it through the SAME `build` the live
// collector uses. `documents` caps the invoice history; `users` drives the org roster + seat counts.

import { DateTime } from '@butinapp/sdk/libs'
import type { SampleConfig, SampleGen } from '@butinapp/sdk/testing'

import type { InfisicalBillingInput, InfisicalUsageInput, RawIdentityBreakdown, RawMemberships } from './main.js'

// The wire's display-date form ('June 1, 2026') for the 1st of the month `monthsAgo` back.
const displayDate = (g: SampleGen, monthsAgo: number): string =>
  DateTime.fromMillis(g.monthsAgo(monthsAgo).startEpochMs, { zone: 'utc' }).toFormat('LLLL d, yyyy', {
    locale: 'en-US'
  })

// The billed-identity split: every member is a seat, plus a few machine identities.
const identitySplit = (g: SampleGen, config: SampleConfig): RawIdentityBreakdown => {
  const machines = g.int(1, 4)

  return { breakdown: { total: config.users + machines, userCount: config.users, scopedCount: machines } }
}

// Billing bundle: the billing overview (a Stripe-backed invoice history in DOLLARS, unordered on the wire, + the
// recurring charge + the card and contact on file + one entitled per-seat product) and the identity split.
export const sampleInfisicalBilling = (g: SampleGen, config: SampleConfig): InfisicalBillingInput => {
  const n = Math.min(config.documents, 36)
  const identities = identitySplit(g, config)
  const seats = identities.breakdown?.total ?? 0
  const rate = g.int(25, 45)

  return {
    overview: {
      overview: {
        subState: 'active',
        planName: 'pro',
        billing: { monthlyRecurring: rate * seats },
        payment: {
          brand: g.pick(['visa', 'mastercard', 'amex']),
          last4: g.last4(),
          expMonth: g.int(1, 12),
          expYear: 2099
        },
        billingDetails: { name: g.company(), email: g.person().email },
        invoices: g.repeat(n, (i) => ({
          id: g.id('in'),
          number: g.seqId('INV-2026-', n - i, 3),
          date: displayDate(g, i),
          amount: rate * seats,
          paid: true,
          pdfUrl: `https://example.invalid/invoices/${g.id('inv')}.pdf`
        })),
        entitlements: {
          secret_management: {
            entitled: true,
            renewsOn: displayDate(g, -1),
            dimensions: [{ key: 'identities', used: seats, onDemandRate: rate }]
          }
        }
      }
    },
    identities
  }
}

// Usage bundle: the plan's project count + limits, the identity split (members / machine identities), and
// per-product resource counts.
export const sampleInfisicalUsage = (g: SampleGen, config: SampleConfig): InfisicalUsageInput => ({
  plan: { plan: { workspacesUsed: g.int(3, 12), memberLimit: config.users + g.int(2, 8), identityLimit: null } },
  identities: identitySplit(g, config),
  productStats: {
    secretManager: { secretsCount: g.int(40, 300), environmentsCount: g.int(2, 5) },
    certificateManager: { certificatesCount: g.int(2, 30) },
    kms: { keysCount: g.int(1, 12) },
    secretScanning: { findingsCount: g.int(0, 20) }
  }
})

// Org roster: memberships nesting the person under `user`, with the org role at the top level. The first
// member is admin, the rest members.
export const sampleInfisicalMembers = (g: SampleGen, config: SampleConfig): RawMemberships => ({
  users: g.people(config.users).map((p, i) => ({
    id: g.id('mem'),
    role: i === 0 ? 'admin' : 'member',
    user: { id: p.id, firstName: p.firstName, lastName: p.lastName, email: p.email }
  }))
})
