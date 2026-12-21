import { defineCapability, definePlugin, type CollectContext, type DocumentBytes } from '@butinapp/sdk'
import { addSections, capabilityResult, record, table, type CapabilityResult } from '@butinapp/sdk/data'
import { fetchStripeHostedInvoicePdf } from '@butinapp/sdk/integrations'
import { billing, keys, usage, type ApiKeysInput, type TrendPoint } from '@butinapp/sdk/presets'
import { byDayAsc, byDayDesc, isoDay, round2, startCase } from '@butinapp/sdk/util'

import { sampleTypesafeBilling, sampleTypesafeKeys, sampleTypesafeUsage } from './sample.js'

// TypeSafe (console.typesafe.ai) — a pay-as-you-go LLM API billed against prepaid credit: card charges (manual
// top-ups or auto-recharge) buy credit grants, and daily token usage draws them down. Read-only, off the
// console's own JSON routes, which ride the `session` cookie (HttpOnly, ~2 weeks) the console sets after a
// Google or emailed-code sign-in. The console sits behind an edge that verifies a real browser — a challenge
// script on first load sets `cf_clearance`, bound to the browser's TLS identity and UA — so replay runs on the
// browser engine. Money is DOLLARS throughout (floats); timestamps are ISO.
const CONSOLE = 'https://console.typesafe.ai'
const USAGE_URL = `${CONSOLE}/api/usage?granularity=day`

// ── types: Raw* wire shapes + normalized domain types ───────────────────────────────

export type RawPayment = {
  id?: string // Stripe invoice id
  invoiceUrl?: string | null // the Stripe-hosted invoice page
  createdAt?: string
  reason?: string // 'auto_reload' · 'manual_payment' · 'invoice_payment'
  description?: string // 'Auto-recharge' · 'Purchased' · 'Payment'
  amount?: number
  status?: string // 'Paid' · 'Failed' · 'Pending' · 'Draft'
}

export type RawCreditGrant = {
  id?: string
  amount?: number
  remaining?: number
  createdAt?: string
  expiresAt?: string | null
  reason?: string // 'purchased_credits'
  payment?: RawPayment | null // the charge that bought the grant
}

// GET /api/billing/overview. The full charge history is `payments` plus each grant's `payment`.
export type RawBillingOverview = {
  billing?: {
    plan?: string // 'pay_as_you_go'
    spent?: number // usage spend in the open cycle
    balance?: number // credit left: purchased + free
    purchased?: number // purchased credit left
    freeCreditsRemaining?: number
    resetsInDays?: number
    cycleLabel?: string // the open cycle, e.g. 'March 2019'
    paymentMethod?: { kind?: string; brand?: string; last4?: string; expMonth?: number; expYear?: number } | null
    // null while auto-recharge is off; else the balance refills to `refillTo` once it drops below `threshold`.
    autoPay?: { threshold?: number; refillTo?: number } | null
    invoiceEmail?: string | null
  }
  payments?: RawPayment[]
  credits?: RawCreditGrant[]
}

// GET /api/billing/spend?granularity=day — usage cost per day over a fixed trailing window (no range parameter).
export type RawSpendDay = {
  day?: string // 'YYYY-MM-DD'
  cost?: number
}

export type RawTypesafeBilling = {
  overview: RawBillingOverview
  spend: RawSpendDay[]
}

// GET /api/usage?granularity=day — one bucket per day × API key, or per day × user for usage made without a key.
export type RawUsageBucket = {
  day?: string // 'YYYY-MM-DD'
  workspaceId?: string
  apiKeyId?: string | null
  apiKeyName?: string | null
  apiKeyCreatorEmail?: string | null
  userId?: string | null
  userEmail?: string | null
  requests?: number
  inputTokens?: number
  outputTokens?: number
}

export type RawUsage = {
  buckets?: RawUsageBucket[]
}

// GET /api/api-keys
export type RawApiKey = {
  id?: string
  name?: string
  workspace_id?: string
  api_key_redacted?: string // masked by the service ('apikey_1234...abcd')
  active?: boolean
  created?: string // ISO, no offset
  created_by?: string
  created_by_email?: string
  expires_at?: string | null
  available_actions?: string[]
}

export type RawApiKeys = {
  api_keys?: RawApiKey[]
}

export type RawTypesafeKeys = {
  keys: RawApiKeys
  usage: RawUsage | null
}

export type TypesafePayment = {
  id: string
  date?: string
  description: string
  amount: number
  status: string
  hostedUrl: string | null
}

export type TypesafeCredit = {
  id: string
  date?: string
  source: string
  amount: number
  remaining: number
  expiresAt?: string
}

export type TypesafeBilling = {
  plan: string
  cycle: string | null
  resetsInDays: number | null
  spent: number | null
  balance: number
  purchased: number
  freeCredits: number
  autoRecharge: { threshold: number; refillTo: number } | null
  card: string | null
  invoiceEmail: string | null
  payments: TypesafePayment[] // newest first
  credits: TypesafeCredit[] // newest first
  dailySpend: { date: string; cost: number }[] // oldest first
}

// ── billing: credit balance + charges + credit grants + daily spend ─────────────────

// A draft invoice and a zero-amount invoice payment are not charges.
const isCharge = (p: RawPayment): boolean => p.status !== 'Draft' && !(p.reason === 'invoice_payment' && !p.amount)

export const buildTypesafeBilling = (raw: RawTypesafeBilling): TypesafeBilling => {
  const b = raw.overview?.billing ?? {}
  const grants = raw.overview?.credits ?? []
  const charges = new Map<string, RawPayment>()

  for (const p of [...(raw.overview?.payments ?? []), ...grants.flatMap((c) => (c.payment ? [c.payment] : []))]) {
    if (p.id && isCharge(p) && !charges.has(p.id)) {
      charges.set(p.id, p)
    }
  }

  const payments = [...charges.values()]
    .map((p): TypesafePayment => ({
      id: p.id ?? '',
      date: isoDay(p.createdAt),
      description: p.description ?? startCase(p.reason ?? 'payment'),
      amount: p.amount ?? 0,
      status: p.status ?? 'unknown',
      hostedUrl: p.invoiceUrl ?? null
    }))
    .sort(byDayDesc)

  const credits = grants
    .map((c): TypesafeCredit => ({
      id: c.id ?? '',
      date: isoDay(c.createdAt),
      source: c.payment?.description ?? startCase(c.reason ?? 'credit'),
      amount: c.amount ?? 0,
      remaining: c.remaining ?? 0,
      expiresAt: isoDay(c.expiresAt)
    }))
    .sort(byDayDesc)

  const pm = b.paymentMethod
  const exp = pm?.expMonth && pm.expYear ? ` (exp ${pm.expMonth}/${pm.expYear})` : ''
  const card = pm?.last4 ? `${pm.brand ?? startCase(pm.kind ?? 'card')} •••• ${pm.last4}${exp}` : null

  const dailySpend = (Array.isArray(raw.spend) ? raw.spend : [])
    .flatMap((d) => (d.day ? [{ date: d.day, cost: d.cost ?? 0 }] : []))
    .sort(byDayAsc)

  return {
    plan: b.plan ? startCase(b.plan) : 'unknown',
    cycle: b.cycleLabel ?? null,
    resetsInDays: b.resetsInDays ?? null,
    spent: b.spent ?? null,
    balance: b.balance ?? 0,
    purchased: b.purchased ?? 0,
    freeCredits: b.freeCreditsRemaining ?? 0,
    autoRecharge: b.autoPay ? { threshold: b.autoPay.threshold ?? 0, refillTo: b.autoPay.refillTo ?? 0 } : null,
    card,
    invoiceEmail: b.invoiceEmail ?? null,
    payments,
    credits,
    dailySpend
  }
}

// Summary: the open cycle's accrued spend, the monthly-spend chart (daily usage cost summed per month), and the
// prepaid-health cards — balance, auto-recharge, and whether the latest charge went through.
export const buildTypesafeSummary = (raw: RawTypesafeBilling): CapabilityResult => {
  const b = buildTypesafeBilling(raw)
  const last = b.payments[0]
  const resets = b.resetsInDays != null ? ` · resets in ${b.resetsInDays} day${b.resetsInDays === 1 ? '' : 's'}` : ''

  return billing.summary({
    currentMtd: b.spent,
    currentMtdCaption: `accrued${resets}`,
    mtdBasis: 'accrued',
    // The chart's latest bar IS the open cycle, so a month-over-month delta would compare it with itself.
    showDelta: false,
    plan: b.plan,
    invoices: b.dailySpend.map((d) => ({ date: d.date, amount: d.cost, status: 'accrued' })),
    stats: [
      { key: 'balance', label: 'Credit balance', role: 'money', value: b.balance },
      { key: 'autoRecharge', label: 'Auto-recharge', role: 'status', value: b.autoRecharge ? 'on' : 'off' },
      { key: 'lastCharge', label: 'Last charge', role: 'status', value: last?.status ?? null, caption: last?.date }
    ]
  })
}

type TypesafeAccountRow = {
  plan: string
  cycle: string | null
  balance: number
  purchased: number
  freeCredits: number
  autoRecharge: string
  rechargeBelow: number | null
  refillTo: number | null
  card: string | null
  invoiceEmail: string | null
}

type TypesafeCreditRow = {
  id: string
  date: string | null
  source: string
  amount: number
  remaining: number
  expiresAt: string | null
}

type TypesafePaymentRow = {
  id: string
  date: string | null
  description: string
  amount: number
  status: string
  hostedUrl: string | null
  // Hidden — the download filename.
  name: string
}

// Billing: the account record, the credit grants, and the downloadable charge history (each row's Stripe-hosted
// invoice, resolved to its PDF by fetchFile). The headline + chart live on Summary.
export const buildTypesafeBillingTab = (raw: RawTypesafeBilling): CapabilityResult => {
  const b = buildTypesafeBilling(raw)

  const account = record<TypesafeAccountRow>({
    id: 'account',
    fields: [
      { key: 'plan', label: 'Plan', role: 'label' },
      { key: 'cycle', label: 'Billing cycle', role: 'label' },
      { key: 'balance', label: 'Credit balance', role: 'money' },
      { key: 'purchased', label: 'Purchased credit', role: 'money' },
      { key: 'freeCredits', label: 'Free credit', role: 'money' },
      { key: 'autoRecharge', label: 'Auto-recharge', role: 'status' },
      { key: 'rechargeBelow', label: 'Recharge below', role: 'money' },
      { key: 'refillTo', label: 'Refill to', role: 'money' },
      { key: 'card', label: 'Payment method', role: 'label' },
      { key: 'invoiceEmail', label: 'Invoice email', role: 'label' }
    ],
    value: {
      plan: b.plan,
      cycle: b.cycle,
      balance: b.balance,
      purchased: b.purchased,
      freeCredits: b.freeCredits,
      autoRecharge: b.autoRecharge ? 'on' : 'off',
      rechargeBelow: b.autoRecharge?.threshold ?? null,
      refillTo: b.autoRecharge?.refillTo ?? null,
      card: b.card,
      invoiceEmail: b.invoiceEmail
    }
  })

  const credits = table<TypesafeCreditRow>({
    id: 'credits',
    columns: [
      { key: 'date', label: 'Granted', role: 'timestamp' },
      { key: 'source', label: 'Source', role: 'category' },
      { key: 'amount', label: 'Amount', role: 'money' },
      { key: 'remaining', label: 'Remaining', role: 'money' },
      { key: 'expiresAt', label: 'Expires', role: 'timestamp' },
      { key: 'id', role: 'identifier', hidden: true }
    ],
    rows: b.credits.map((c) => ({ ...c, date: c.date ?? null, expiresAt: c.expiresAt ?? null })),
    // Keyed so a grant's remaining credit keeps updating in the ledger as usage draws it down.
    key: 'id'
  })

  const payments = table<TypesafePaymentRow>({
    id: 'payments',
    columns: [
      { key: 'date', label: 'Date', role: 'timestamp' },
      { key: 'description', label: 'Description', role: 'label' },
      { key: 'amount', label: 'Amount', role: 'money' },
      { key: 'status', label: 'Status', role: 'status' },
      { key: 'hostedUrl', label: 'Invoice', role: 'url' },
      { key: 'id', role: 'identifier', hidden: true },
      { key: 'name', role: 'label', hidden: true }
    ],
    rows: b.payments.map((p) => ({
      ...p,
      date: p.date ?? null,
      // Several charges can land on one day (a failed attempt and its retry), so the id keeps names unique.
      name: `Invoice ${p.date ?? 'undated'} ${p.id}`
    })),
    key: 'id'
  })

  return capabilityResult({
    sections: [
      account.keyvalue({ title: 'Account' }),
      b.credits.length ? credits.table({ title: 'Credit grants' }) : null,
      b.payments.length
        ? payments.fileTable({
            title: 'Charges',
            name: 'name',
            source: { fetch: true },
            ext: 'pdf',
            category: 'Invoices'
          })
        : null
    ]
  })
}

// Summary + Billing share this fetch (the core query cache dedupes it); only Summary reads the daily spend.
const fetchTypesafeBilling = async (ctx: CollectContext): Promise<RawTypesafeBilling> => {
  const [overview, spend] = await Promise.all([
    ctx.client.get<RawBillingOverview>(`${CONSOLE}/api/billing/overview`),
    ctx.client.get<RawSpendDay[]>(`${CONSOLE}/api/billing/spend?granularity=day`)
  ])

  return { overview, spend }
}

const fetchTypesafeInvoice = (ctx: CollectContext, row: Record<string, unknown>): Promise<DocumentBytes> =>
  fetchStripeHostedInvoicePdf(ctx.client, typeof row.hostedUrl === 'string' ? row.hostedUrl : null)

// ── usage: requests + tokens per day and per API key ───────────────────────────────

type TypesafeKeyUsageRow = {
  id: string
  name: string
  user: string | null
  requests: number
  inputTokens: number
  outputTokens: number
}

// The headline metrics and the per-key table cover the month of the newest bucket — the open cycle whenever
// anything ran this month; the daily token trend spans every bucket the service returns.
export const buildTypesafeUsage = (raw: RawUsage): CapabilityResult => {
  const buckets = Array.isArray(raw?.buckets) ? raw.buckets : []
  const latest = buckets.reduce((max, b) => (b.day && b.day > max ? b.day : max), '')
  const month = latest.slice(0, 7)
  const inMonth = month ? buckets.filter((b) => b.day?.startsWith(month)) : []
  const tokensOf = (b: RawUsageBucket): number => (b.inputTokens ?? 0) + (b.outputTokens ?? 0)

  const perDay = new Map<string, number>()

  for (const b of buckets) {
    if (b.day) {
      perDay.set(b.day, (perDay.get(b.day) ?? 0) + tokensOf(b))
    }
  }

  const daily: TrendPoint[] = [...perDay.entries()].map(([date, value]) => ({ date, value })).sort(byDayAsc)

  const byKey = new Map<string, TypesafeKeyUsageRow>()

  for (const b of inMonth) {
    const id = b.apiKeyId ?? `user:${b.userId ?? b.userEmail ?? 'unknown'}`
    const row = byKey.get(id) ?? {
      id,
      name: b.apiKeyName ?? b.apiKeyId ?? '(no API key)',
      user: b.apiKeyCreatorEmail ?? b.userEmail ?? null,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0
    }

    row.requests += b.requests ?? 0
    row.inputTokens += b.inputTokens ?? 0
    row.outputTokens += b.outputTokens ?? 0
    byKey.set(id, row)
  }

  const keyRows = [...byKey.values()].sort((x, y) => y.inputTokens + y.outputTokens - (x.inputTokens + x.outputTokens))
  const sum = (field: 'requests' | 'inputTokens' | 'outputTokens'): number =>
    keyRows.reduce((total, r) => total + r[field], 0)

  const result = usage.result({
    periodStart: month ? `${month}-01` : undefined,
    periodEnd: latest || undefined,
    metrics: [
      { label: 'Requests', value: sum('requests'), unit: 'requests' },
      { label: 'Input tokens', value: sum('inputTokens'), unit: 'tokens' },
      { label: 'Output tokens', value: sum('outputTokens'), unit: 'tokens' }
    ],
    daily,
    dailyTitle: 'Daily tokens'
  })

  const perKey = keyRows.length
    ? table<TypesafeKeyUsageRow>({
        id: 'byKey',
        columns: [
          { key: 'name', label: 'API key', role: 'label' },
          { key: 'user', label: 'User', role: 'label' },
          { key: 'requests', label: 'Requests', role: 'count' },
          { key: 'inputTokens', label: 'Input tokens', role: 'count' },
          { key: 'outputTokens', label: 'Output tokens', role: 'count' },
          { key: 'id', role: 'identifier', hidden: true }
        ],
        rows: keyRows,
        key: 'id'
      }).table({ title: 'By API key' })
    : null

  return addSections(result, perKey)
}

// ── API keys: the inventory, with each key's last-used day off the usage buckets ────

export const buildTypesafeKeys = (raw: RawTypesafeKeys): ApiKeysInput => {
  const lastUsed = new Map<string, string>()

  for (const b of raw.usage?.buckets ?? []) {
    if (b.apiKeyId && b.day && (b.requests ?? 0) > 0 && b.day > (lastUsed.get(b.apiKeyId) ?? '')) {
      lastUsed.set(b.apiKeyId, b.day)
    }
  }

  return {
    keys: (raw.keys?.api_keys ?? []).map((k) => ({
      id: k.id ?? '',
      name: k.name || '(unnamed)',
      masked: k.api_key_redacted,
      createdAt: k.created,
      lastUsedAt: k.id ? lastUsed.get(k.id) : undefined,
      revoked: k.active === false
    }))
  }
}

const fetchTypesafeKeys = async (ctx: CollectContext): Promise<RawTypesafeKeys> => {
  const [apiKeys, usageBuckets] = await Promise.all([
    ctx.client.get<RawApiKeys>(`${CONSOLE}/api/api-keys`),
    // Feeds only the last-used column, so a failure blanks that column rather than the key list.
    ctx.client.get<RawUsage>(USAGE_URL).catch(() => null)
  ])

  return { keys: apiKeys, usage: usageBuckets }
}

// ── descriptor ──────────────────────────────────────────────────────────────────────
export const typesafePlugin = definePlugin({
  reportingCurrency: 'USD',
  meta: {
    id: 'typesafe',
    name: 'TypeSafe',
    vendor: 'TypeSafe',
    category: 'ai',
    color: '#262626',
    description: 'TypeSafe API credit balance, spend, token usage, charges, and API keys.',
    homepage: 'https://typesafe.ai',
    dashboardUrl: CONSOLE
  },
  session: {
    loginUrl: `${CONSOLE}/login`,
    dashboardMarkers: [
      'console.typesafe.ai/home',
      'console.typesafe.ai/playground',
      'console.typesafe.ai/billing',
      'console.typesafe.ai/usage',
      'console.typesafe.ai/keys'
    ],
    cookieDomains: ['typesafe.ai'],
    requiredCookie: 'session',
    // The OAuth state cookie /login sets and the callback spends — a stale one fails the next sign-in's state check.
    clearCookiesBeforeCapture: ['__Host-oauth_state']
  },
  auth: { kind: 'cookie' },
  // The /api routes refuse any request that doesn't carry a same-origin fetch's Fetch Metadata (403 "Cross-origin
  // request refused"), so requests to the console go out as the console page's own fetch().
  transport: { engine: 'electron', requiresBrowserEngine: true, origin: CONSOLE },
  capabilities: [
    defineCapability({
      id: 'summary',
      label: 'Summary',
      fetch: fetchTypesafeBilling,
      build: buildTypesafeSummary,
      sample: sampleTypesafeBilling,
      // Every fetch returns the same trailing window; the stored union of days carries the history past it.
      incremental: { listKey: 'spend', id: 'day', timestamp: 'day' }
    }),
    defineCapability({
      id: 'billing',
      label: 'Billing',
      fetch: fetchTypesafeBilling,
      build: buildTypesafeBillingTab,
      sample: sampleTypesafeBilling,
      fetchFile: fetchTypesafeInvoice
    }),
    defineCapability({
      id: 'usage',
      label: 'Usage',
      fetch: (ctx) => ctx.client.get<RawUsage>(USAGE_URL),
      build: buildTypesafeUsage,
      sample: sampleTypesafeUsage
    }),
    defineCapability({
      id: 'apiKeys',
      label: 'API Keys',
      fetch: fetchTypesafeKeys,
      build: (raw) => keys.result(buildTypesafeKeys(raw)),
      sample: sampleTypesafeKeys
    })
  ],
  probe: async (ctx) => {
    // /api/me is the lightest authed route — a 200 proves the session cookie is live.
    await ctx.client.get(`${CONSOLE}/api/me`)
  }
})
