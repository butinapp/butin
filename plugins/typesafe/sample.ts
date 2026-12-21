// Synthetic sample GENERATORS for the demo seed — each builds a raw service payload purely from the seeded
// synthetic toolkit, and `pnpm seed-demo` draws it through the SAME `build` the live collector uses.
// `documents` caps the credit-grant history; `users` drives the key count; `days` the usage history.

import type { SampleConfig, SampleGen } from '@butinapp/sdk/testing'
import { dayMinus, round2 } from '@butinapp/sdk/util'

import type { RawApiKey, RawCreditGrant, RawPayment, RawTypesafeBilling, RawTypesafeKeys, RawUsage } from './main.js'

// The service's trailing daily-spend window.
const SPEND_DAYS = 60

const KEY_NAMES = ['production', 'staging', 'evals', 'batch-jobs', 'ci', 'notebooks'] as const

const charge = (g: SampleGen, day: string, amount: number, reason: string, status: string): RawPayment => {
  const id = g.id('in')

  return {
    id,
    invoiceUrl: g.url('invoices', id),
    createdAt: `${day}T15:00:00Z`,
    reason,
    description: reason === 'auto_reload' ? 'Auto-recharge' : 'Purchased',
    amount,
    status
  }
}

// Billing bundle: a pay-as-you-go account whose credit grants were each bought by a charge, a couple of loose
// charges (one failed), and the dense trailing daily-spend window. `spent` is the open month's slice of it.
export const sampleTypesafeBilling = (g: SampleGen, config: SampleConfig): RawTypesafeBilling => {
  const today = g.day(0).date
  const month = g.monthsAgo(0)
  const spend = g.repeat(SPEND_DAYS, (i) => ({ day: dayMinus(today, SPEND_DAYS - 1 - i), cost: g.money(1, 45) }))

  const credits: RawCreditGrant[] = g.repeat(Math.min(config.documents, 12), (i) => {
    const day = dayMinus(today, i * 9 + 2)
    const amount = g.pick([100, 200, 500])

    return {
      id: g.id('grant'),
      amount,
      // Grants draw down oldest-first, so only the newest still holds credit.
      remaining: i === 0 ? round2(amount * g.float(0.2, 0.9)) : 0,
      createdAt: `${day}T15:00:00Z`,
      expiresAt: `${dayMinus(day, -365)}T00:00:00Z`,
      reason: 'purchased_credits',
      payment: charge(g, day, amount, g.pick(['auto_reload', 'manual_payment']), 'Paid')
    }
  })

  const purchased = round2(credits.reduce((sum, c) => sum + (c.remaining ?? 0), 0))
  const free = g.pick([0, 0, 5])

  return {
    overview: {
      billing: {
        plan: 'pay_as_you_go',
        spent: round2(spend.filter((d) => d.day.startsWith(month.yearMonth)).reduce((sum, d) => sum + d.cost, 0)),
        freeCreditsRemaining: free,
        balance: round2(purchased + free),
        purchased,
        resetsInDays: g.int(1, 28),
        cycleLabel: month.label,
        paymentMethod: {
          kind: 'card',
          brand: g.pick(['Visa', 'Mastercard', 'Amex']),
          last4: g.last4(),
          expMonth: g.int(1, 12),
          expYear: 2099
        },
        autoPay: g.maybe({ threshold: 25, refillTo: 100 }) ?? null,
        invoiceEmail: g.person().email
      },
      payments: [
        charge(g, dayMinus(today, 1), g.pick([100, 200]), 'manual_payment', 'Failed'),
        charge(g, dayMinus(today, 40), g.pick([100, 200]), 'manual_payment', 'Paid')
      ],
      credits
    },
    spend
  }
}

const sampleKeys = (g: SampleGen, config: SampleConfig): RawApiKey[] =>
  g.repeat(Math.min(Math.max(config.users, 2), KEY_NAMES.length), (i) => {
    const owner = g.person(i)

    return {
      id: g.id('key'),
      name: KEY_NAMES[i],
      workspace_id: 'ws_default',
      api_key_redacted: `apikey_${g.last4()}...${g.last4()}`,
      active: i < 3 || g.bool(0.6),
      created: g.pastDate(200).replace('Z', ''),
      created_by: owner.name,
      created_by_email: owner.email,
      expires_at: null,
      available_actions: ['delete', 'deactivate']
    }
  })

// One bucket per day × key the key ran that day, plus the occasional keyless bucket from a signed-in user.
const sampleBuckets = (g: SampleGen, config: SampleConfig, apiKeys: RawApiKey[]): RawUsage => {
  const today = g.day(0).date
  const user = g.person(0)

  return {
    buckets: g
      .repeat(config.days, (i) => dayMinus(today, config.days - 1 - i))
      .flatMap((day) => [
        ...apiKeys
          .filter((k) => k.active && g.bool(0.75))
          .map((k) => {
            const requests = g.int(5, 400)

            return {
              day,
              workspaceId: 'ws_default',
              apiKeyId: k.id ?? null,
              apiKeyName: k.name ?? null,
              apiKeyCreatorEmail: k.created_by_email ?? null,
              userId: null,
              userEmail: null,
              requests,
              inputTokens: requests * g.int(300, 1200),
              outputTokens: requests * g.int(40, 200)
            }
          }),
        ...(g.bool(0.2)
          ? [
              {
                day,
                workspaceId: 'ws_default',
                apiKeyId: null,
                apiKeyName: null,
                apiKeyCreatorEmail: null,
                userId: user.id,
                userEmail: user.email,
                requests: g.int(1, 20),
                inputTokens: g.int(500, 8000),
                outputTokens: g.int(100, 2000)
              }
            ]
          : [])
      ])
  }
}

export const sampleTypesafeUsage = (g: SampleGen, config: SampleConfig): RawUsage =>
  sampleBuckets(g, config, sampleKeys(g, config))

export const sampleTypesafeKeys = (g: SampleGen, config: SampleConfig): RawTypesafeKeys => {
  const apiKeys = sampleKeys(g, config)

  return { keys: { api_keys: apiKeys }, usage: sampleBuckets(g, config, apiKeys) }
}
