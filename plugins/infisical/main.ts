import {
  defineCapability,
  defineConfigSchema,
  definePlugin,
  type AuthAttachment,
  type AuthContext,
  type CollectContext,
  type ConfigOf
} from '@butinapp/sdk'
import { addSections, capabilityResult, record, table, type CapabilityResult } from '@butinapp/sdk/data'
import { DateTime } from '@butinapp/sdk/libs'
import { billing, members, usage, type BillingInvoiceInput, type MembersInput } from '@butinapp/sdk/presets'
import { byDayDesc, fullName, startCase } from '@butinapp/sdk/util'

import { sampleInfisicalBilling, sampleInfisicalMembers, sampleInfisicalUsage } from './sample.js'

// Infisical (app.infisical.com secret manager) — read-only billing + usage off the dashboard's own REST
// API. The org billing routes (`/organizations/<org>/billing/v2/…`) are gated to a user JWT (a
// machine-identity access token 403s even for an org admin), so this replays the dashboard
// session: the durable credential is the `jid` refresh cookie (HttpOnly, Path=/api, 90-day, org-scoped).
// Per fetch it's exchanged at POST /api/v1/auth/token for a ~10-day Bearer and a freshly rotated `jid`,
// then the rotated cookie is written back — Infisical rotates the refresh cookie on every mint, so skipping
// the write-back trips refresh-reuse detection on the next fetch. app.infisical.com is AWS-fronted (not
// Cloudflare), so plain Node axios is accepted.
const BASE_URL = 'https://app.infisical.com'

// ── types: Raw* wire shapes + normalized domain types (the data dictionary) ────────────

// billing — the org's billing overview (GET /api/v1/organizations/<org>/billing/v2/overview): the invoice
// history, the card + contact on file, the recurring charge, and one entitlement per product. Money is in
// DOLLARS; dates are display strings ('March 1, 2026').
type RawInvoice = {
  id?: string
  number?: string
  date?: string // 'March 1, 2026'
  amount?: number // dollars
  paid?: boolean
  pdfUrl?: string | null // Stripe-hosted PDF
}

// One billed dimension of a product — `identities` is the seat count (users + machine identities).
type RawDimension = {
  key?: string
  used?: number
  onDemandRate?: number // per-unit price, dollars
}

type RawEntitlement = {
  entitled?: boolean
  renewsOn?: string | null // 'April 1, 2026'
  dimensions?: RawDimension[]
}

export type RawBillingOverview = {
  overview?: {
    subState?: string // 'active'
    planName?: string // e.g. 'Team_pro'
    billing?: { monthlyRecurring?: number } // dollars
    payment?: { brand?: string; last4?: string; expMonth?: number; expYear?: number } | null
    billingDetails?: { name?: string; email?: string } | null
    invoices?: RawInvoice[]
    entitlements?: Record<string, RawEntitlement>
  }
}

// The billed-identity split (GET …/billing/v2/breakdowns/identities?scope=organization): `total` seats are
// `userCount` users + `scopedCount` machine identities.
export type RawIdentityBreakdown = {
  breakdown?: { total?: number; userCount?: number; scopedCount?: number }
}

export type InfisicalBillingInput = {
  overview?: RawBillingOverview
  identities?: RawIdentityBreakdown
}

type RawUsagePlan = {
  plan?: {
    workspacesUsed?: number
    workspaceLimit?: number | null
    memberLimit?: number | null
    identityLimit?: number | null
  }
}

// product-stats: each product group is a record of `<thing>Count` numbers.
type RawProductStats = Record<string, Record<string, number> | undefined>

export type InfisicalUsageInput = {
  plan?: RawUsagePlan
  identities?: RawIdentityBreakdown
  productStats?: RawProductStats
}

// ── auth: rotating-refresh over the `jid` refresh cookie ────────────────────────────────
// The token response carries no body refresh token — the rotated `jid` arrives in Set-Cookie, so we read
// response headers via client.request (client.post only returns the body) and patch the stored cookie.

type TokenResponse = {
  token?: string
}

// Replace (or append) `name`'s value in a `Cookie:`-header string, preserving every other pair.
export const setCookieValue = (cookieStr: string, name: string, value: string): string => {
  const pairs = cookieStr.split(/;\s*/).filter(Boolean)
  let found = false

  const next = pairs.map((p) => {
    const eq = p.indexOf('=')
    const key = eq === -1 ? p : p.slice(0, eq)

    if (key === name) {
      found = true

      return `${name}=${value}`
    }

    return p
  })

  if (!found) {
    next.push(`${name}=${value}`)
  }

  return next.join('; ')
}

// Pull the rotated `jid` value out of a Set-Cookie header (a single string or an array of lines).
export const jidFromSetCookie = (setCookie: string | string[] | undefined): string | undefined => {
  const lines = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : []

  for (const line of lines) {
    const m = /(?:^|,\s*)jid=([^;]+)/.exec(line)

    if (m) {
      return m[1]
    }
  }

  return undefined
}

// resolve(): exchange the durable `jid` refresh cookie for a ~10-day Bearer; persist the rotated `jid`
// back to creds. Never memoized (auth.kind === 'rotating-refresh'), so it runs every request — Infisical
// rotates the refresh cookie on every mint, so skipping the write-back breaks the next fetch.
export const resolveInfisicalToken = async ({ client, creds }: AuthContext): Promise<AuthAttachment> => {
  const cookie = creds.get('cookie')

  if (!cookie) {
    throw new Error('No Infisical dashboard session captured — sign in again.')
  }

  const res = await client.request<TokenResponse>({
    url: `${BASE_URL}/api/v1/auth/token`,
    method: 'POST',
    headers: { Cookie: cookie }
  })

  const token = res.data?.token

  if (!token) {
    throw new Error('[infisical] /auth/token returned no access token')
  }

  // Rotating refresh: the new `jid` lands in Set-Cookie — patch the stored cookie or the next mint fails.
  const newJid = jidFromSetCookie(res.headers['set-cookie'])
  const nextCookie = newJid ? setCookieValue(cookie, 'jid', newJid) : cookie

  if (newJid) {
    creds.set('cookie', nextCookie)
  }

  // Bearer authorizes; we also replay the (rotated) cookie verbatim — harmless and matches the dashboard XHR.
  return { headers: { Authorization: `Bearer ${token}` }, cookie: nextCookie }
}

// The org in every billing path. Auto-extracted from the dashboard URL at capture time (creds), overridable
// via config. Must be the org the captured `jid` is scoped to (a non-org `jid` mints a non-org token that
// 403s the org routes).
const orgIdOf = (ctx: CollectContext<InfisicalConfig>): string => {
  const id = ctx.config.organizationId?.trim() || ctx.creds.get('organizationId')

  if (!id) {
    throw new Error('Sign in to Infisical via Magic Login to capture your organization, or set it in Settings.')
  }

  return id
}

// ── billing: Stripe-backed invoice history + current subscription + contact + card ──────

export type InfisicalSubscription = {
  plan: string
  status: string
  unitAmount: number // per seat, dollars
  quantity: number // billed seats
  users: number
  identities: number // machine identities
  monthlySubtotal: number // the recurring monthly charge, dollars
  renewsOn?: string
}

export type InfisicalInvoice = BillingInvoiceInput & {
  id: string
  number: string
}

export type InfisicalBillingReport = {
  subscription: InfisicalSubscription
  invoices: InfisicalInvoice[]
  contact: { name: string; email: string }
  paymentMethod: { brand: string; last4: string; expMonth: number; expYear: number } | null
  currentMtd: number // invoice spend dated to the current calendar month, dollars
}

// A display date ('March 1, 2026') → its 'YYYY-MM-DD' day as written. Unparseable/missing → undefined.
const dayOfDisplayDate = (value?: string | null): string | undefined => {
  const d = DateTime.fromFormat(value ?? '', 'LLLL d, yyyy', { locale: 'en-US', zone: 'utc' })

  return d.isValid ? (d.toISODate() ?? undefined) : undefined
}

// Dollars throughout; display dates → day keys; invoices newest-first (the wire doesn't order them). Seats and
// the per-seat price come off the `identities` dimension of the org's entitled products, the users / machine
// identities split off the breakdown.
export const buildInfisicalBilling = (input: InfisicalBillingInput): InfisicalBillingReport => {
  const o = input.overview?.overview
  const entitled = Object.values(o?.entitlements ?? {}).filter((e) => e.entitled)
  const seats = entitled.flatMap((e) => e.dimensions ?? []).find((d) => d.key === 'identities')
  const split = input.identities?.breakdown

  const subscription: InfisicalSubscription = {
    plan: o?.planName ? startCase(o.planName) : 'unknown',
    status: o?.subState ?? 'unknown',
    unitAmount: seats?.onDemandRate ?? 0,
    quantity: seats?.used ?? 0,
    users: split?.userCount ?? 0,
    identities: split?.scopedCount ?? 0,
    monthlySubtotal: o?.billing?.monthlyRecurring ?? 0,
    renewsOn: dayOfDisplayDate(entitled[0]?.renewsOn)
  }

  const invoices = (o?.invoices ?? [])
    .map((inv): InfisicalInvoice => ({
      id: inv.id ?? 'unknown',
      number: inv.number ?? '—',
      date: dayOfDisplayDate(inv.date),
      status: inv.paid ? 'paid' : 'open',
      amount: inv.amount ?? 0,
      pdfUrl: inv.pdfUrl ?? null,
      hostedUrl: inv.pdfUrl ?? null
    }))
    .sort(byDayDesc)

  const card = o?.payment
  const paymentMethod = card
    ? {
        brand: card.brand ?? 'card',
        last4: card.last4 ?? '••••',
        expMonth: card.expMonth ?? 0,
        expYear: card.expYear ?? 0
      }
    : null

  return {
    subscription,
    invoices,
    contact: { name: o?.billingDetails?.name ?? 'unknown', email: o?.billingDetails?.email ?? 'unknown' },
    paymentMethod,
    currentMtd: billing.invoicedMtd(invoices)
  }
}

// Summary (its spend.mtd is what the cross-service Overview rolls up): the headline account
// stat (MTD + plan + seat/subtotal stats) + the monthly-spend chart synthesized from the invoice history.
export const buildInfisicalSummary = (input: InfisicalBillingInput): CapabilityResult => {
  const { subscription, invoices, currentMtd } = buildInfisicalBilling(input)

  return billing.summary({
    currentMtd,
    // The recurring monthly charge is the plan's floor → baseFee. currentMtd is invoiced spend this month
    // (basis 'invoiced'), so there's no meaningful metered overage to split out.
    baseFee: subscription.monthlySubtotal,
    mtdBasis: 'invoiced',
    plan: subscription.plan,
    invoices,
    stats: [{ key: 'seats', label: 'Seats', role: 'count', value: subscription.quantity }]
  })
}

// The Billing tab: the subscription record, the downloadable invoice table (each row's Stripe PDF), the
// billing contact + the card on file. The headline + monthly chart live on Summary.

type InfisicalSubscriptionRow = {
  plan: string
  status: string
  unitAmount: number
  quantity: number
  users: number
  identities: number
  monthlySubtotal: number
  renewsOn: string | null
}

type InfisicalContactRow = {
  name: string
  email: string
}

type InfisicalPaymentMethodRow = {
  brand: string | null
  last4: string | null
  expiry: string | null
}

type InfisicalInvoiceRow = {
  date: string | null
  number: string
  amount: number
  status: string
  pdfUrl: string | null
  // Hidden — carried for the download filename, declared not smuggled.
  name: string
}

export const buildInfisicalBillingResult = (input: InfisicalBillingInput): CapabilityResult => {
  const { subscription, invoices, contact, paymentMethod } = buildInfisicalBilling(input)

  const subscriptionView = record<InfisicalSubscriptionRow>({
    id: 'subscription',
    fields: [
      { key: 'plan', label: 'Plan', role: 'label' },
      { key: 'status', label: 'Status', role: 'status' },
      { key: 'unitAmount', label: 'Per seat', role: 'money' },
      { key: 'quantity', label: 'Seats', role: 'count' },
      { key: 'users', label: 'Users', role: 'count' },
      { key: 'identities', label: 'Machine identities', role: 'count' },
      { key: 'monthlySubtotal', label: 'Monthly', role: 'money' },
      { key: 'renewsOn', label: 'Renews', role: 'timestamp' }
    ],
    value: { ...subscription, renewsOn: subscription.renewsOn ?? null }
  })

  const contactView = record<InfisicalContactRow>({
    id: 'contact',
    fields: [
      { key: 'name', label: 'Name', role: 'label' },
      { key: 'email', label: 'Email', role: 'label' }
    ],
    value: { name: contact.name, email: contact.email }
  })

  const cardView = paymentMethod
    ? record<InfisicalPaymentMethodRow>({
        id: 'paymentMethod',
        fields: [
          { key: 'brand', label: 'Card', role: 'label' },
          { key: 'last4', label: 'Last 4', role: 'label' },
          { key: 'expiry', label: 'Expires', role: 'label' }
        ],
        value: {
          brand: paymentMethod.brand,
          last4: paymentMethod.last4,
          expiry: paymentMethod.expMonth ? `${paymentMethod.expMonth}/${paymentMethod.expYear}` : null
        }
      })
    : null

  // Compact context panels first; the long invoices table renders last.
  const invoicesView = table<InfisicalInvoiceRow>({
    id: 'invoices',
    columns: [
      { key: 'date', label: 'Date', role: 'timestamp' },
      { key: 'number', label: 'Number', role: 'identifier' },
      { key: 'amount', label: 'Amount', role: 'money' },
      { key: 'status', label: 'Status', role: 'status' },
      { key: 'pdfUrl', label: 'Invoice', role: 'url' },
      { key: 'name', role: 'label', hidden: true }
    ],
    rows: invoices.map((i) => ({
      date: i.date ?? null,
      number: i.number,
      amount: i.amount,
      status: i.status,
      pdfUrl: i.pdfUrl ?? null,
      name: `Invoice ${i.number}`
    })),
    // The Stripe invoice number is unique + present on the finalized history → the ledger key, so an invoice's
    // status accumulates as it flips open→paid past the fetch window.
    key: 'number'
  })

  return capabilityResult({
    sections: [
      subscriptionView.keyvalue({ title: 'Subscription' }),
      contactView.keyvalue({ title: 'Billing contact' }),
      cardView?.keyvalue({ title: 'Payment method' }),
      invoicesView.fileTable({
        title: 'Invoices',
        name: 'name',
        source: { url: 'pdfUrl' },
        ext: 'pdf',
        category: 'Invoices'
      })
    ]
  })
}

// The users / machine-identities split, shared by Billing and Usage (the core query cache dedupes it). A
// detail on both tabs, so a failure degrades to absent counts.
const fetchIdentityBreakdown = (ctx: CollectContext<InfisicalConfig>): Promise<RawIdentityBreakdown | undefined> =>
  ctx.client
    .get<RawIdentityBreakdown>(
      `${BASE_URL}/api/v1/organizations/${orgIdOf(ctx)}/billing/v2/breakdowns/identities?scope=organization`
    )
    .catch(() => undefined)

// Summary + Billing both read the billing overview (the core query cache dedupes it). The overview is the
// whole substance of both tabs, so its failure surfaces as an error rather than an empty tab.
const fetchInfisicalBilling = async (ctx: CollectContext<InfisicalConfig>): Promise<InfisicalBillingInput> => {
  const [overview, identities] = await Promise.all([
    ctx.client.get<RawBillingOverview>(`${BASE_URL}/api/v1/organizations/${orgIdOf(ctx)}/billing/v2/overview`),
    fetchIdentityBreakdown(ctx)
  ])

  return { overview, identities }
}

// ── usage: seat consumption against the plan's limits + per-product resource counts ────

// product-stats group key → display name; everything else is camelCase-humanized.
const PRODUCT_LABELS: Record<string, string> = {
  secretManager: 'Secret Manager',
  certificateManager: 'Certificate Manager',
  kms: 'KMS',
  secretScanning: 'Secret Scanning',
  pam: 'PAM'
}

// `<thing>Count` → 'Thing' (drop the Count suffix, then title-case the camelCase head).
export const humanizeMetric = (field: string): string => startCase(field.replace(/Count$/, ''))

// Seats (members / machine identities, off the billed-identity split) and projects render as the usage
// metrics against the plan's limits; per-product counts join into a resource table.

type InfisicalProductRow = {
  product: string
  metric: string
  count: number
}

export const buildInfisicalUsage = (input: InfisicalUsageInput): CapabilityResult => {
  const plan = input.plan?.plan
  const split = input.identities?.breakdown

  const result = usage.result({
    metrics: [
      { label: 'Members', value: split?.userCount ?? 0, unit: 'seats', limit: plan?.memberLimit ?? null },
      {
        label: 'Machine identities',
        value: split?.scopedCount ?? 0,
        unit: 'seats',
        limit: plan?.identityLimit ?? null
      },
      { label: 'Projects', value: plan?.workspacesUsed ?? 0, unit: 'projects', limit: plan?.workspaceLimit ?? null }
    ]
  })

  const productRows: InfisicalProductRow[] = []

  for (const [group, counts] of Object.entries(input.productStats ?? {})) {
    if (!counts) {
      continue
    }

    const product = PRODUCT_LABELS[group] ?? humanizeMetric(group)

    for (const [field, value] of Object.entries(counts)) {
      productRows.push({ product, metric: humanizeMetric(field), count: typeof value === 'number' ? value : 0 })
    }
  }

  const products = productRows.length
    ? table<InfisicalProductRow>({
        id: 'products',
        columns: [
          { key: 'product', label: 'Product', role: 'label' },
          { key: 'metric', label: 'Resource', role: 'label' },
          { key: 'count', label: 'Count', role: 'count' }
        ],
        rows: productRows,
        // (product, metric) is unique per row (one entry per product-group × resource field) → the ledger key.
        key: ['product', 'metric']
      }).table({ title: 'Resources' })
    : null

  return addSections(result, products)
}

const fetchInfisicalUsage = async (ctx: CollectContext<InfisicalConfig>): Promise<InfisicalUsageInput> => {
  const api = `${BASE_URL}/api/v1`
  const [plan, identities, productStats] = await Promise.all([
    ctx.client.get<RawUsagePlan>(`${api}/organizations/${orgIdOf(ctx)}/plan`).catch(() => undefined),
    fetchIdentityBreakdown(ctx),
    // product-stats has no org in the path — it reads the token context.
    ctx.client.get<RawProductStats>(`${api}/organization/product-stats`).catch(() => undefined)
  ])

  return { plan, identities, productStats }
}

// ── members: org roster off the same user-JWT org route family ──────────────────────────
// GET /api/v2/organizations/<org>/memberships → { users: [...] }. The membership nests the person under
// `user: { id, firstName, lastName, email }` with the org `role` at the top level. Same org route family
// as the billing routes above, so it's reachable with the very same minted user JWT.

type RawMembership = {
  id?: string
  role?: string
  user?: {
    id?: string
    firstName?: string | null
    lastName?: string | null
    email?: string | null
  } | null
}

export type RawMemberships = {
  users?: RawMembership[]
}

// One membership → one MemberInput (id = membership id, name = joined first/last, email, role). Memberships
// with no usable id/email are dropped.
export const buildInfisicalMembers = (raw: RawMemberships | undefined): MembersInput => {
  const members = (raw?.users ?? [])
    .map((m) => {
      const name = fullName(m.user?.firstName, m.user?.lastName)

      return {
        id: m.id ?? m.user?.id ?? '',
        name: name || undefined,
        email: m.user?.email ?? undefined,
        role: m.role ?? undefined
      }
    })
    .filter((m) => m.id !== '' || m.email !== undefined)

  return { members }
}

const fetchInfisicalMembers = (ctx: CollectContext<InfisicalConfig>): Promise<RawMemberships> =>
  ctx.client.get<RawMemberships>(`${BASE_URL}/api/v2/organizations/${orgIdOf(ctx)}/memberships`)

export const buildInfisicalMembersResult = (raw: RawMemberships | undefined): CapabilityResult =>
  members.result(buildInfisicalMembers(raw))

// ── descriptor ──────────────────────────────────────────────────────────────────────
export const infisicalConfigSchema = defineConfigSchema([
  {
    key: 'organizationId',
    label: 'Organization ID',
    kind: 'text',
    help: 'Auto-filled from the dashboard URL when you sign in. Override only to read a different org (it must match the org you signed into).'
  }
])

export type InfisicalConfig = ConfigOf<typeof infisicalConfigSchema>

export const infisicalPlugin = definePlugin({
  reportingCurrency: 'USD',
  meta: {
    id: 'infisical',
    name: 'Infisical',
    vendor: 'Infisical',
    category: 'devtools',
    color: '#ffc700',
    description: 'Infisical billing, subscription, and resource usage.',
    homepage: 'https://infisical.com',
    dashboardUrl: 'https://app.infisical.com'
  },
  // Magic Login lands on the org-scoped billing page so SAML/SSO selects the org and the minted `jid` is
  // org-scoped (a non-org `jid` → non-org access token → 403 on the org billing routes).
  session: {
    loginUrl: 'https://app.infisical.com/login',
    dashboardMarkers: ['/organization', '/projects', '/billing'],
    cookieDomains: ['infisical.com'],
    requiredCookie: 'jid',
    // The org id is the UUID in the dashboard URL (/organizations/<uuid>/…) — capture it so the user needn't
    // paste it. It's the org the captured jid is scoped to, which is exactly what the billing routes need.
    captureFromUrl: [{ pattern: '/organizations/([0-9a-fA-F-]{36})', storeAs: 'organizationId' }]
  },
  // rotating-refresh: the `jid` refresh cookie mints a ~10-day Bearer per fetch and rotates itself; the
  // resolve() above writes the rotated cookie back. app.infisical.com is AWS-fronted → plain node axios.
  auth: { kind: 'rotating-refresh', resolve: resolveInfisicalToken },
  transport: {
    defaultHeaders: {
      Accept: 'application/json, text/plain, */*',
      Origin: BASE_URL,
      Referer: `${BASE_URL}/`,
      'Sec-Fetch-Site': 'same-origin',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Dest': 'empty'
    }
  },
  config: infisicalConfigSchema,
  capabilities: [
    // Summary + Billing share one billing fetch (the core query cache dedupes the underlying reads) and the
    // same synthetic bundle; each draws its own build off it.
    defineCapability({
      id: 'summary',
      label: 'Summary',
      fetch: fetchInfisicalBilling,
      build: buildInfisicalSummary,
      sample: sampleInfisicalBilling
    }),
    defineCapability({
      id: 'billing',
      label: 'Billing',
      fetch: fetchInfisicalBilling,
      build: buildInfisicalBillingResult,
      sample: sampleInfisicalBilling
    }),
    defineCapability({
      id: 'usage',
      label: 'Usage',
      fetch: fetchInfisicalUsage,
      build: buildInfisicalUsage,
      sample: sampleInfisicalUsage
    }),
    defineCapability({
      id: 'members',
      label: 'Members',
      fetch: fetchInfisicalMembers,
      build: buildInfisicalMembersResult,
      sample: sampleInfisicalMembers
    })
  ],
  probe: async (ctx) => {
    // /plan is the cheapest authed org route — a 200 proves the rotating-refresh mint produced a valid
    // user Bearer (and wrote the rotated `jid` back) without pulling the whole invoice history.
    await ctx.client.get(`${BASE_URL}/api/v1/organizations/${orgIdOf(ctx)}/plan`)
  }
})
