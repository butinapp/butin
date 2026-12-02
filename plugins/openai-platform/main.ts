import {
  defineCapability,
  definePlugin,
  type AuthAttachment,
  type AuthContext,
  type CollectContext
} from '@butinapp/sdk'
import { capabilityResult, table, type CapabilityResult } from '@butinapp/sdk/data'
import { DateTime } from '@butinapp/sdk/libs'
import {
  billing,
  keys,
  members,
  type ApiKeysInput,
  type BillingStat,
  type MemberInput,
  type MembersInput
} from '@butinapp/sdk/presets'
import {
  byDayAsc,
  byDayDesc,
  centsToMajor,
  currentMonthKey,
  epochSecDay,
  getReportingZone,
  isoDay,
  isPdfBytes,
  monthMinus,
  round2
} from '@butinapp/sdk/util'

import { sampleOpenaiBilling, sampleOpenaiKeys, sampleOpenaiMembers } from './sample.js'

// OpenAI Platform (platform.openai.com) — the real API spend + API-key inventory. This is the developer
// platform only; the ChatGPT seat subscription + Codex usage live behind a SEPARATE credential — those
// surfaces share the brand, not a session.
//
// Read-only tabs over one transport / one mint:
//   • summary  — the overview: the live month-to-date spend (org → project → model) + the month-over-month
//                chart (from the arrears invoice history) + spend-limit headline stats. The ONLY tab that
//                emits the cross-service Overview rollup (spend.mtd).
//   • billing  — the detail: the per-org billed breakdown + the downloadable invoice history.
//   • usage    — where the current-month spend goes: the per-project + per-model $ breakdown across all work
//                orgs (a project's month-to-date total, uncapped) plus a stacked daily-by-project chart. A
//                detail tab — Summary owns the spend headline, so usage emits no rollup summary of its own.
//                (OpenAI exposes no per-KEY dollar figure; keys live in projects, so project is the finest $ axis.)
//   • apiKeys  — every standard key across the user's orgs + the legacy user-level keys (inventory, not
//                spend: OpenAI exposes no per-key dollar figure).
//   • members  — the org roster merged across the user's work orgs.
// Summary + Billing + Usage share one billing fetch (the query cache dedupes it).
//
// AUTH is a minted JWT: the durable session is the platform.openai.com cookie (it carries cf_clearance),
// but the API needs a short-lived `sess-` token minted from the platform's OAuth access_token. The SPA keeps
// its token set in localStorage under `oai-auth:onboard`, so Magic Login captures `.accessToken` from it
// (storeAs 'accessToken'); resolve() then POSTs /v1/dashboard/onboarding/login with
// `Authorization: Bearer <accessToken>` + body {app:'api'} to mint the `sess-` token (and the org list). Each
// per-org GET carries `openai-organization: <orgId>`.
//
// TRANSPORT needs the browser engine → Electron net.request. On that transport `origin`/`sec-fetch-*` are
// forbidden headers (→ net::ERR_FAILED) — only `referer` is settable — so we never declare Origin.
//
// MONEY: invoice totals are in CENTS → centsToMajor. The costs report's `amount.value` and the subscription
// *_usd limits are already dollars.

// ── constants ───────────────────────────────────────────────────────────────────────

const API = 'https://api.openai.com'
const REFERER = 'https://platform.openai.com/'
// The invoice list pages by an opaque `next_cursor`, sent back as `starting_after`; the cap bounds a cursor
// that never runs out.
const INVOICE_PAGE_SIZE = 10
const MAX_INVOICE_PAGES = 50

// ── types (the data dictionary) ───────────────────────────────────────────────────────

// One org the mint returns; only non-personal orgs carry billable API spend.
export type PlatformOrg = {
  id: string
  title: string
  personal?: boolean
}

// billing — invoices (GET /v1/dashboard/billing/invoices?system=api&limit=…[&starting_after=…], per org)
export type RawInvoice = {
  id?: string
  number?: string | null
  total?: number // CENTS
  amount_due?: number // CENTS
  tax?: number // CENTS
  created?: number // unix seconds (issue date)
  status?: string // document lifecycle ('finalized')
  payment_status?: string // 'paid' | …
  download_url?: string | null // API-relative PDF path carrying a short-lived download_token
}
export type RawInvoiceList = {
  data?: RawInvoice[]
  has_more?: boolean
  next_cursor?: string | null
}
// One org's invoice list bundled with its identity (assembled in collect()).
export type RawOrgInvoices = {
  orgId: string
  orgName: string
  invoices: RawInvoice[]
}

// billing — the costs report (GET /v1/dashboard/organization/costs, current month, 1-day buckets), one call
// per grouping: `project_id` carries the per-project + daily figures, `line_item` the per-model split.
export type RawCostResult = {
  amount?: { value?: number | string; currency?: string } // value in DOLLARS
  line_item?: string | null // e.g. 'gpt-5.5, input' — filled under group_by=line_item
  project_id?: string | null
  project_name?: string | null
  organization_id?: string | null
}
export type RawCostBucket = {
  start_time_iso?: string // the bucket's UTC day, e.g. '2026-06-01T00:00:00'
  results?: RawCostResult[]
}
export type RawCostPage = {
  data?: RawCostBucket[]
}
// One org's costs under both groupings (assembled in collect()).
export type RawOrgUsage = {
  org: PlatformOrg
  byProject: RawCostPage
  byLineItem: RawCostPage
}

export type SpendLimits = {
  softLimitUsd: number | null
  hardLimitUsd: number | null
  planTitle: string | null
}

// apiKeys
export type RawApiKey = {
  sensitive_id?: string
  name?: string | null
  tracking_id?: string
  created?: number // unix seconds
  last_use?: number | null
  enabled?: boolean
  deleted_at?: number | null
  project?: { id: string; title?: string } | null
  organization?: { id: string; title?: string } | null
  user?: { id: string; name?: string | null; is_service_account?: boolean } | null
}
export type RawApiKeyList = {
  data?: RawApiKey[]
}

// normalized domain types
export type PlatformInvoice = {
  id: string
  number: string | null
  orgId: string
  orgName: string
  date?: string // YYYY-MM-DD (issue day)
  status: string
  amount: number // USD
  amountDue: number // USD
  tax: number // USD
}
export type OrgInvoiceSummary = {
  orgId: string
  name: string
  total: number
  count: number
}
export type PlatformBilling = {
  invoices: PlatformInvoice[] // merged across orgs, newest-first
  orgs: OrgInvoiceSummary[] // per-org totals, descending
  limits: SpendLimits
}

export type SpendReport = {
  period: string // 'YYYY-MM'
  grandTotal: number // USD
  currentMtd: number | null // USD — grandTotal when the report covers the current month, else null
  daily: Array<{ date: string; value: number }>
}

// usage — the current-month $ breakdown, read from the SAME costs report the spend report reads but keeping the
// per-project and per-model dimensions the Summary/Overview roll away.
export type UsageProjectRow = {
  orgName: string
  project: string
  spend: number // USD, month-to-date
  share: number // 0..1 of the month's total
  key: string // hidden — `<orgId>:<projectId>`, the stable per-project ledger key (→ a monthly-MTD trend)
}
export type UsageModelRow = {
  model: string
  spend: number // USD, month-to-date
  share: number // 0..1
}
export type UsageDayPoint = {
  date: string // YYYY-MM-DD
  project: string // project name, or 'Other' for projects past the chart's top-N
  value: number // USD
}
export type UsageBreakdown = {
  total: number // USD, month-to-date across all projects
  byProject: UsageProjectRow[]
  byModel: UsageModelRow[]
  daily: UsageDayPoint[] // long-format (one row per date × project) for the stacked chart
}

export type ApiKeyRow = {
  id: string
  name: string
  keyHint: string // masked, e.g. sk-svcac…5x0A
  orgTitle: string | null
  projectTitle: string | null
  legacy: boolean
  creator: string | null
  isServiceAccount: boolean
  created: string | null // YYYY-MM-DD
  lastUsed: string | null // YYYY-MM-DD
  enabled: boolean
}
export type ApiKeyInventory = {
  keys: ApiKeyRow[]
  totalKeys: number
  legacyKeys: number
  disabledKeys: number
}

// members — one org's roster (GET /v1/organizations/<orgId>/users)
export type RawOrgMember = {
  role?: string // 'owner' | 'reader'
  is_service_account?: boolean
  user?: { id?: string; name?: string | null; email?: string } | null
}
export type RawOrgUserList = {
  members?: { data?: RawOrgMember[] }
}

// ── billing: invoice history ──────────────────────────────────────────────────────────
// Pure transform — fixture-tested. Money is CENTS → USD; invoices merge across orgs, newest-first; per-org
// summaries sort by descending total. Each invoice is dated by its issue day (`created`); the Summary books it
// into the month before, since the API is billed in arrears. The status shown is `payment_status` ('paid') —
// `status` is only the document lifecycle ('finalized').

export const buildOpenaiBilling = (
  perOrg: RawOrgInvoices[] | null | undefined,
  limits: SpendLimits
): PlatformBilling => {
  const invoices: PlatformInvoice[] = []
  const orgSummaries: OrgInvoiceSummary[] = []

  for (const bundle of perOrg ?? []) {
    let orgTotal = 0
    let count = 0

    for (const raw of bundle.invoices ?? []) {
      const amount = centsToMajor(raw.total)

      invoices.push({
        id: raw.id ?? `${bundle.orgId}-${count}`,
        number: raw.number ?? null,
        orgId: bundle.orgId,
        orgName: bundle.orgName,
        date: epochSecDay(raw.created),
        status: raw.payment_status ?? raw.status ?? 'unknown',
        amount,
        amountDue: centsToMajor(raw.amount_due),
        tax: centsToMajor(raw.tax)
      })
      orgTotal += amount
      count += 1
    }

    orgSummaries.push({ orgId: bundle.orgId, name: bundle.orgName, total: orgTotal, count })
  }

  invoices.sort(byDayDesc)
  orgSummaries.sort((a, b) => b.total - a.total)

  return {
    invoices,
    orgs: orgSummaries,
    limits: limits ?? { softLimitUsd: null, hardLimitUsd: null, planTitle: null }
  }
}

// ── billing: current-month spend (org → project → model) ───────────────────────────────
// Pure transform — fixture-tested. The costs report is already in dollars. The grand total is the live
// month-to-date figure; `currentMtd` is non-null only when the report covers the current calendar month
// (a past-month view isn't MTD). This is how the cross-service Overview gets OpenAI's running spend —
// the invoice list is arrears (no current-month row), so the live figure lives here.

// Model = the line-item name up to the first comma ("gpt-5.5, input" → "gpt-5.5").
const modelOf = (name: string): string => {
  const comma = name.indexOf(',')

  return (comma === -1 ? name : name.slice(0, comma)).trim() || 'unknown'
}

// One org's cost results flattened to { date, cost, result }. A bucket's day is its UTC day as written, so a
// UTC-midnight bucket never slides onto the previous reporting-zone day. Only rows attributed to the queried
// org count — the report may carry rows for other orgs.
const orgCosts = (org: PlatformOrg, page: RawCostPage) =>
  (page.data ?? []).flatMap((bucket) =>
    (bucket.results ?? [])
      .filter((result) => !result.organization_id || result.organization_id === org.id)
      .map((result) => ({ date: isoDay(bucket.start_time_iso), cost: Number(result.amount?.value) || 0, result }))
  )

export const buildOpenaiSpend = (
  perOrg: RawOrgUsage[] | null | undefined,
  capturedAt: string,
  period: string
): SpendReport => {
  const dailyMap = new Map<string, number>()
  let grandTotal = 0

  for (const bundle of perOrg ?? []) {
    for (const { date, cost } of orgCosts(bundle.org, bundle.byProject)) {
      grandTotal += cost

      if (date) {
        dailyMap.set(date, (dailyMap.get(date) ?? 0) + cost)
      }
    }
  }

  const daily = [...dailyMap.entries()].map(([date, value]) => ({ date, value: round2(value) })).sort(byDayAsc)

  return {
    period,
    grandTotal: round2(grandTotal),
    // Compare the report's period to the capture month in the SAME (reporting) zone — capturedAt is a UTC
    // instant, so slicing it raw would read the next month near the boundary and null out a valid current-month total.
    currentMtd: period === currentMonthKey(new Date(capturedAt)) ? round2(grandTotal) : null,
    daily
  }
}

// ── billing: the Summary result (its spend.mtd is what the cross-service Overview rolls up) ────────────────────────────────────────
// The cross-service Overview rollup tab — lean by design: the headline currentMtd (the live month-to-date
// spend from buildOpenaiSpend), the monthly-spend chart (from the arrears invoice history), and the
// spend-limit / budget-used headline stats. The per-org breakdown + the downloadable invoice list are the
// Billing tab's detail — not here.

export const buildOpenaiSummaryResult = (billingData: PlatformBilling, spend: SpendReport): CapabilityResult => {
  const stats: BillingStat[] = []

  if (billingData.orgs.length) {
    stats.push({ key: 'orgs', label: 'Organizations', role: 'count', value: billingData.orgs.length })
  }

  if (billingData.limits.softLimitUsd != null) {
    stats.push({ key: 'softLimit', label: 'Soft limit', role: 'money', value: billingData.limits.softLimitUsd })
  }

  if (billingData.limits.hardLimitUsd != null) {
    stats.push({ key: 'hardLimit', label: 'Hard limit', role: 'money', value: billingData.limits.hardLimitUsd })
  }

  // How close month-to-date spend is to the hard cap — the actionable "am I about to hit my ceiling" figure.
  // percent role expects a 0..1 fraction. Only when a positive cap and a spend figure both exist.
  if (billingData.limits.hardLimitUsd != null && billingData.limits.hardLimitUsd > 0 && spend.currentMtd != null) {
    stats.push({
      key: 'budgetUsed',
      label: 'Budget used',
      role: 'percent',
      value: spend.currentMtd / billingData.limits.hardLimitUsd
    })
  }

  return billing.summary({
    currentMtd: spend.currentMtd,
    // The usage report's grand total for the current calendar month — a running open-period accrual, so the
    // open month (no invoice yet, since bills post in arrears) is seeded from its captured peak via backfill.
    mtdBasis: 'accrued',
    plan: billingData.limits.planTitle ?? undefined,
    // The monthly-spend chart + the cross-service Overview bucket by the period the spend was INCURRED, not the
    // issue date. OpenAI issues each dashboard invoice a day or two into a month, billing the PREVIOUS month in
    // arrears. Book it into the month before the issue month so June's bill (issued Jul 2) buckets under June,
    // and the current month (no invoice yet) reads the live MTD headline instead of a phantom bar equal to last
    // month's.
    invoices: billingData.invoices.map((i) => ({
      date: i.date ? monthMinus(i.date, 1) : undefined,
      amount: i.amount,
      status: i.status
    })),
    stats
  })
}

// ── billing: the Billing detail tab (no Overview rollup; headline + chart live on Summary) ──────────────
// The financial detail: the per-org billed breakdown and the downloadable invoice history. An invoice's PDF
// sits behind a signed download URL that expires within hours, so the list is a fileTable whose bytes come
// from fetchFile, which lists the invoice again for a fresh URL. Each section is dropped when it has no rows.

type OrgRow = {
  name: string
  total: number
  count: number
  // Hidden — the org id (unique, always present) rides as the ledger key so per-org totals accumulate.
  orgId: string
}

// `name` is hidden — carried for the download filename, not rendered.
type InvoiceRow = {
  date: string | null
  org: string
  amount: number
  status: string
  name: string
  // Hidden — the invoice id (unique, always present via the org-scoped fallback) rides as the ledger key.
  id: string
  // Hidden — the issuing org, which fetchFile lists the invoice back from.
  orgId: string
}

export const buildOpenaiBillingTab = (billing: PlatformBilling): CapabilityResult => {
  const orgs = table<OrgRow>({
    id: 'orgs',
    columns: [
      { key: 'name', label: 'Organization', role: 'label' },
      { key: 'total', label: 'Billed', role: 'money' },
      { key: 'count', label: 'Invoices', role: 'count' },
      { key: 'orgId', role: 'identifier', hidden: true }
    ],
    rows: billing.orgs.map((o) => ({ name: o.name, total: o.total, count: o.count, orgId: o.orgId })),
    key: 'orgId'
  })

  const invoices = table<InvoiceRow>({
    id: 'invoices',
    columns: [
      { key: 'date', label: 'Date', role: 'timestamp' },
      { key: 'org', label: 'Organization', role: 'label' },
      { key: 'amount', label: 'Amount', role: 'money' },
      { key: 'status', label: 'Status', role: 'status' },
      { key: 'name', role: 'label', hidden: true },
      { key: 'id', role: 'identifier', hidden: true },
      { key: 'orgId', role: 'identifier', hidden: true }
    ],
    rows: billing.invoices.map((i) => ({
      date: i.date ?? null,
      org: i.orgName,
      amount: i.amount,
      status: i.status,
      name: `Invoice ${i.date ?? 'unknown'}`,
      id: i.id,
      orgId: i.orgId
    })),
    key: 'id'
  })

  return capabilityResult({
    sections: [
      orgs.dataset.rows.length > 0 ? orgs.table({ title: 'By organization' }) : null,
      invoices.dataset.rows.length > 0
        ? invoices.fileTable({
            title: 'Invoices',
            name: 'name',
            source: { fetch: true },
            ext: 'pdf',
            category: 'Invoices'
          })
        : null
    ]
  })
}

// ── usage: the current-month $ breakdown (project × model) ───────────────────────────────
// Pure transform — fixture-tested. Reads the SAME costs report the spend report reads: the by-project grouping
// gives the total, the projects and the daily series; the by-line-item grouping gives the models. A project
// keys on `<orgId>:<projectId>` so its month-to-date total is a stable, monthly-resetting counter the ledger
// can trend per row. The daily series is long-format (one row per date × project) for a stacked chart, with
// projects past the top-N folded into one 'Other' band so the legend stays legible — the by-project table
// itself stays uncapped, so no spend is hidden.

const TOP_PROJECTS_IN_CHART = 6

export const buildOpenaiUsage = (perOrg: RawOrgUsage[] | null | undefined): UsageBreakdown => {
  const projects = new Map<string, { orgName: string; project: string; spend: number }>()
  const models = new Map<string, number>()
  const dailyByProject = new Map<string, Map<string, number>>() // date → projectKey → USD
  let total = 0

  for (const bundle of perOrg ?? []) {
    for (const { date, cost, result } of orgCosts(bundle.org, bundle.byProject)) {
      if (cost <= 0) {
        continue
      }

      total += cost

      const projectKey = `${bundle.org.id}:${result.project_id ?? result.project_name ?? 'unknown'}`
      const project = projects.get(projectKey) ?? {
        orgName: bundle.org.title,
        project: result.project_name ?? result.project_id ?? 'Unknown project',
        spend: 0
      }

      project.spend += cost
      projects.set(projectKey, project)

      if (date) {
        const perProject = dailyByProject.get(date) ?? new Map<string, number>()

        perProject.set(projectKey, (perProject.get(projectKey) ?? 0) + cost)
        dailyByProject.set(date, perProject)
      }
    }

    for (const { cost, result } of orgCosts(bundle.org, bundle.byLineItem)) {
      if (cost > 0) {
        const model = modelOf(result.line_item ?? 'unknown')

        models.set(model, (models.get(model) ?? 0) + cost)
      }
    }
  }

  const share = (value: number): number => (total > 0 ? value / total : 0)

  const byProject = [...projects.entries()]
    .map(([key, p]) => ({ key, orgName: p.orgName, project: p.project, spend: round2(p.spend), share: share(p.spend) }))
    .sort((a, b) => b.spend - a.spend)

  const byModel = [...models.entries()]
    .map(([model, spend]) => ({ model, spend: round2(spend), share: share(spend) }))
    .sort((a, b) => b.spend - a.spend)

  // Only the top projects keep their own stack band; everything else sums into 'Other'.
  const topKeys = new Set(byProject.slice(0, TOP_PROJECTS_IN_CHART).map((p) => p.key))
  const labelOf = (key: string): string => (topKeys.has(key) ? (projects.get(key)?.project ?? 'Other') : 'Other')

  const daily: UsageDayPoint[] = []

  for (const [date, perProject] of [...dailyByProject.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const byLabel = new Map<string, number>()

    for (const [key, value] of perProject) {
      const label = labelOf(key)

      byLabel.set(label, (byLabel.get(label) ?? 0) + value)
    }

    for (const [project, value] of byLabel) {
      daily.push({ date, project, value: round2(value) })
    }
  }

  return { total: round2(total), byProject, byModel, daily }
}

// The Usage tab: the stacked daily-by-project chart leads, then the ranked by-project and by-model tables.
// No summary — Summary owns the single spend rollup; this is pure detail. Each section drops when empty.
export const buildOpenaiUsageTab = (usage: UsageBreakdown): CapabilityResult => {
  const daily = table<UsageDayPoint>({
    id: 'usageByProjectDaily',
    columns: [
      { key: 'date', label: 'Date', role: 'timestamp' },
      { key: 'project', label: 'Project', role: 'label' },
      { key: 'value', label: 'Spend', role: 'money' }
    ],
    rows: usage.daily
  })

  const byProject = table<UsageProjectRow>({
    id: 'usageByProject',
    columns: [
      { key: 'orgName', label: 'Organization', role: 'label' },
      { key: 'project', label: 'Project', role: 'label' },
      // Month-to-date per project → a monthly-resetting cumulative counter, so the renderer adds a per-row Trend.
      { key: 'spend', label: 'Spend (MTD)', role: 'money', accrual: 'cumulative', resetPeriod: 'monthly' },
      { key: 'share', label: 'Share', role: 'percent' },
      { key: 'key', role: 'identifier', hidden: true }
    ],
    rows: usage.byProject,
    key: 'key'
  })

  const byModel = table<UsageModelRow>({
    id: 'usageByModel',
    columns: [
      { key: 'model', label: 'Model', role: 'label' },
      { key: 'spend', label: 'Spend', role: 'money' },
      { key: 'share', label: 'Share', role: 'percent' }
    ],
    rows: usage.byModel,
    key: 'model'
  })

  return capabilityResult({
    sections: [
      usage.daily.length > 0
        ? daily.timeseries({
            x: 'date',
            y: 'value',
            stackBy: 'project',
            granularity: 'daily',
            title: 'Spend by project over time'
          })
        : null,
      byProject.dataset.rows.length > 0 ? byProject.table({ title: 'Spend by project' }) : null,
      byModel.dataset.rows.length > 0 ? byModel.table({ title: 'Spend by model' }) : null
    ]
  })
}

// ── apiKeys: inventory ──────────────────────────────────────────────────────────────────
// Pure transform — fixture-tested. Per-org standard keys + the legacy user-level keys, flattened into one
// inventory: deleted keys dropped, deduped by id, sorted by last-used (most recent first, never-used last).
// OpenAI returns an already-masked `sensitive_id` (e.g. sk-svcac…5x0A) — never the full secret — so there's
// no secret to redact here.

const day = (ts?: number | null): string | null => epochSecDay(ts) ?? null

const toRow = (k: RawApiKey, orgFallback: string | null): ApiKeyRow => ({
  id: k.tracking_id ?? k.sensitive_id ?? k.name ?? 'unknown',
  name: k.name || '(unnamed)',
  keyHint: k.sensitive_id ?? '',
  orgTitle: k.organization?.title ?? orgFallback,
  projectTitle: k.project?.title ?? null,
  legacy: !k.project,
  creator: k.user?.name ?? null,
  isServiceAccount: k.user?.is_service_account ?? false,
  created: day(k.created),
  lastUsed: day(k.last_use),
  enabled: k.enabled ?? true
})

export const buildOpenaiKeys = (
  orgKeyLists: RawApiKeyList[] | null | undefined,
  userKeys: RawApiKeyList | null | undefined
): ApiKeyInventory => {
  const byId = new Map<string, ApiKeyRow>()

  const add = (k: RawApiKey, orgFallback: string | null) => {
    if (k.deleted_at) {
      return
    }

    const row = toRow(k, orgFallback)

    if (!byId.has(row.id)) {
      byId.set(row.id, row)
    }
  }

  for (const list of orgKeyLists ?? []) {
    for (const k of list.data ?? []) {
      add(k, null)
    }
  }

  for (const k of userKeys?.data ?? []) {
    add(k, null)
  }

  const keys = [...byId.values()].sort((a, b) => {
    // last-used desc; never-used (null) sinks to the bottom.
    if (a.lastUsed === b.lastUsed) {
      return a.name.localeCompare(b.name)
    }

    if (!a.lastUsed) {
      return 1
    }

    if (!b.lastUsed) {
      return -1
    }

    return b.lastUsed.localeCompare(a.lastUsed)
  })

  return {
    keys,
    totalKeys: keys.length,
    legacyKeys: keys.filter((k) => k.legacy).length,
    disabledKeys: keys.filter((k) => !k.enabled).length
  }
}

// Map the inventory onto the shared apiKeys result. orgTitle/projectTitle are folded into the name hint so
// the generic key table stays one row per key (the preset's columns are name/key/created/last-used/status).
export const buildOpenaiKeysResult = (inventory: ApiKeyInventory): CapabilityResult => {
  const input: ApiKeysInput = {
    keys: inventory.keys.map((k) => ({
      id: k.id,
      name: k.projectTitle ? `${k.name} · ${k.projectTitle}` : k.name,
      masked: k.keyHint || '—',
      createdAt: k.created ?? undefined,
      lastUsedAt: k.lastUsed ?? undefined,
      revoked: !k.enabled
    }))
  }

  return keys.result(input)
}

// ── auth: mint the `sess-` token from the captured OAuth access_token ───────────────────
// POST /v1/dashboard/onboarding/login with the access_token as a Bearer → a `sess-` token + the org list. The
// token MUST be the one issued for platform.openai.com's own OAuth client (the audience the captured
// access_token carries); an access_token from a different client is rejected 403 unsupported_client. The
// resulting `sess-` token is the Bearer for every dashboard call; the org list drives the per-org loop.
// Both the token (`user.session.sensitive_id`) and the org list (`user.orgs.data`) hang off `user`.

type RawLoginResponse = {
  // The dashboard session token (`sess-` prefix) and the org list both hang off `user`. A flat `session`
  // shape is tolerated for the token.
  user?: {
    session?: { sensitive_id?: string }
    orgs?: { data?: Array<{ id: string; title?: string; name?: string; personal?: boolean }> }
  }
  session?: { sensitive_id?: string }
}

export type MintedSession = {
  sessToken: string
  orgs: PlatformOrg[]
}

// Pure shape-extraction so the mint parse is fixture-tested independent of the network.
export const parseMintedSession = (resp: RawLoginResponse | null | undefined): MintedSession => {
  const sessToken = resp?.user?.session?.sensitive_id ?? resp?.session?.sensitive_id ?? ''
  const orgs: PlatformOrg[] = (resp?.user?.orgs?.data ?? []).map((o) => ({
    id: o.id,
    title: o.title ?? o.name ?? o.id,
    personal: o.personal ?? false
  }))

  return { sessToken, orgs }
}

const mintSession = async (ctx: AuthContext | CollectContext): Promise<MintedSession> => {
  const accessToken = ctx.creds.get('accessToken')

  if (!accessToken) {
    throw new Error('OpenAI: no access token captured — re-run Magic Login on platform.openai.com.')
  }

  const resp = await ctx.client.post<RawLoginResponse>(
    `${API}/v1/dashboard/onboarding/login`,
    { app: 'api' },
    { Authorization: `Bearer ${accessToken}`, Referer: REFERER }
  )

  const minted = parseMintedSession(resp)

  if (!minted.sessToken) {
    throw new Error('OpenAI: login did not return a session token — the captured access token may be stale.')
  }

  return minted
}

// resolve() attaches the minted `sess-` token as the Bearer. Core may memoize this per client lifetime
// (the `sess-` token is stable across a fetch run); the per-org `openai-organization` header is set
// per-call inside collect() since it varies by org.
const resolveOpenaiAuth = async (ctx: AuthContext): Promise<AuthAttachment> => {
  const { sessToken } = await mintSession(ctx)

  return { headers: { Authorization: `Bearer ${sessToken}` } }
}

// ── collect() bodies ─────────────────────────────────────────────────────────────────────
// resolve() already attached the minted Bearer; collect() adds the per-org `openai-organization` header.

const orgGet = <T>(ctx: CollectContext, orgId: string, path: string) =>
  ctx.client
    .request<T>({ url: `${API}${path}`, method: 'GET', headers: { 'openai-organization': orgId }, referer: REFERER })
    .then((r) => r.data)

// One org's full invoice history, newest-first, walking the `next_cursor` pages. A page that brings no unseen
// invoice ends the walk, so a cursor the server stops honouring can't loop to the cap.
const fetchOrgInvoices = async (ctx: CollectContext, orgId: string): Promise<RawInvoice[]> => {
  const invoices: RawInvoice[] = []
  const seen = new Set<string>()
  let cursor = ''

  for (let page = 0; page < MAX_INVOICE_PAGES; page += 1) {
    const after = cursor ? `&starting_after=${encodeURIComponent(cursor)}` : ''
    const list = await orgGet<RawInvoiceList>(
      ctx,
      orgId,
      `/v1/dashboard/billing/invoices?limit=${INVOICE_PAGE_SIZE}&system=api${after}`
    )
    const fresh = (list.data ?? []).filter((i) => !i.id || !seen.has(i.id))

    for (const invoice of fresh) {
      invoices.push(invoice)

      if (invoice.id) {
        seen.add(invoice.id)
      }
    }

    if (!fresh.length || !list.has_more || !list.next_cursor) {
      break
    }

    cursor = list.next_cursor
  }

  return invoices
}

// The bytes of one invoice row's PDF. Its `download_url` carries a token that expires within hours, so the
// invoice is listed back for a fresh one rather than replaying a URL captured at refresh time.
const fetchOpenaiInvoicePdf = async (ctx: CollectContext, row: Record<string, unknown>): Promise<Uint8Array> => {
  const orgId = typeof row.orgId === 'string' ? row.orgId : ''
  const invoiceId = typeof row.id === 'string' ? row.id : ''
  const path = (await fetchOrgInvoices(ctx, orgId)).find((i) => i.id === invoiceId)?.download_url

  if (!path) {
    throw new Error(`OpenAI: no download link for invoice ${invoiceId}`)
  }

  const res = await ctx.client.request<ArrayBuffer>({
    url: `${API}${path}`,
    method: 'GET',
    headers: { 'openai-organization': orgId, Accept: 'application/pdf,*/*' },
    referer: REFERER,
    responseType: 'arraybuffer'
  })
  const bytes = new Uint8Array(res.data)

  // A non-PDF body is an error document (an expired or rejected token) — fail rather than save it as a bill.
  if (!isPdfBytes(bytes)) {
    throw new Error(`OpenAI: invoice ${invoiceId} download wasn't a PDF (${bytes.length}b)`)
  }

  return bytes
}

// Re-mint to get the org list (collect() can't see resolve()'s minted orgs). Personal orgs carry no
// billable API spend, so only work orgs are walked.
const workOrgs = async (ctx: CollectContext): Promise<PlatformOrg[]> => {
  const { orgs } = await mintSession(ctx)

  return orgs.filter((o) => !o.personal)
}

type RawSubscription = {
  soft_limit_usd?: number
  hard_limit_usd?: number
  plan?: { title?: string }
}

// The raw billing bundle Summary + Billing both fetch: the per-org invoice/usage lists, the org spend
// limits, and the capture moment + current month (so the pure build can decide whether the spend report is
// MTD). `build` runs buildOpenaiBilling/buildOpenaiSpend over it.
export type OpenaiBillingRaw = {
  perOrgInvoices: RawOrgInvoices[]
  perOrgUsage: RawOrgUsage[]
  limits: SpendLimits
  capturedAt: string // ISO timestamp of the fetch
  period: string // 'YYYY-MM' — the usage report's month
}

// Summary, Billing, and Usage share the same per-org invoice/usage/subscription reads. All three capabilities
// fetch fetchOpenaiBilling; the core query cache dedupes the underlying GETs across the tabs.
const fetchOpenaiBilling = async (ctx: CollectContext): Promise<OpenaiBillingRaw> => {
  const orgs = await workOrgs(ctx)
  const now = new Date()
  const month = currentMonthKey(now)
  // The reporting-zone month as UTC-day bounds (the report buckets by UTC day): the 1st through today, with
  // `end_time` exclusive — so the window never spills an out-of-month day into the current-month total.
  const today = DateTime.fromJSDate(now, { zone: getReportingZone() })
  const startTime = DateTime.utc(today.year, today.month, 1).toUnixInteger()
  const endTime = DateTime.utc(today.year, today.month, today.day).plus({ days: 1 }).toUnixInteger()
  const costs = (groupBy: 'project_id' | 'line_item') =>
    `/v1/dashboard/organization/costs?bucket_width=1d&start_time=${startTime}&end_time=${endTime}&group_by=${groupBy}&limit=31`

  let limits: SpendLimits = { softLimitUsd: null, hardLimitUsd: null, planTitle: null }
  const perOrgInvoices: RawOrgInvoices[] = []
  const perOrgUsage: RawOrgUsage[] = []

  for (const org of orgs) {
    const [invoices, byProject, byLineItem] = await Promise.all([
      fetchOrgInvoices(ctx, org.id).catch(() => []),
      orgGet<RawCostPage>(ctx, org.id, costs('project_id')).catch(() => null),
      orgGet<RawCostPage>(ctx, org.id, costs('line_item')).catch(() => null)
    ])

    perOrgInvoices.push({ orgId: org.id, orgName: org.title, invoices })
    perOrgUsage.push({ org, byProject: byProject ?? {}, byLineItem: byLineItem ?? {} })

    // Limits are org-scoped; surface the first org's.
    if (limits.hardLimitUsd === null) {
      const sub = await orgGet<RawSubscription>(ctx, org.id, `/v1/dashboard/billing/subscription`).catch(() => null)

      if (sub) {
        limits = {
          softLimitUsd: sub.soft_limit_usd ?? null,
          hardLimitUsd: sub.hard_limit_usd ?? null,
          planTitle: sub.plan?.title ?? null
        }
      }
    }
  }

  return { perOrgInvoices, perOrgUsage, limits, capturedAt: now.toISOString(), period: month }
}

// Pure raw → result wrappers (the cents→USD + MTD normalization lives in buildOpenaiBilling/buildOpenaiSpend).
export const buildOpenaiSummary = (raw: OpenaiBillingRaw): CapabilityResult =>
  buildOpenaiSummaryResult(
    buildOpenaiBilling(raw.perOrgInvoices, raw.limits),
    buildOpenaiSpend(raw.perOrgUsage, raw.capturedAt, raw.period)
  )

export const buildOpenaiBillingResult = (raw: OpenaiBillingRaw): CapabilityResult =>
  buildOpenaiBillingTab(buildOpenaiBilling(raw.perOrgInvoices, raw.limits))

export const buildOpenaiUsageResult = (raw: OpenaiBillingRaw): CapabilityResult =>
  buildOpenaiUsageTab(buildOpenaiUsage(raw.perOrgUsage))

// The raw apiKeys bundle: each work org's standard-key list + the legacy user-level keys.
export type OpenaiKeysRaw = {
  orgKeyLists: RawApiKeyList[]
  userKeys: RawApiKeyList
}

const fetchOpenaiKeys = async (ctx: CollectContext): Promise<OpenaiKeysRaw> => {
  const orgs = await workOrgs(ctx)

  const orgKeyLists: RawApiKeyList[] = []

  for (const org of orgs) {
    const list = await orgGet<RawApiKeyList>(
      ctx,
      org.id,
      `/dashboard/organizations/${org.id}/api_keys?include_disabled=true&key_type=standard&limit=100`
    ).catch(() => null)

    if (list) {
      orgKeyLists.push(list)
    }
  }

  const userKeys =
    (await orgGet<RawApiKeyList>(ctx, orgs[0]?.id ?? '', `/dashboard/user/api_keys?include_disabled=true`).catch(
      () => null
    )) ?? {}

  return { orgKeyLists, userKeys }
}

export const buildOpenaiKeysTab = (raw: OpenaiKeysRaw): CapabilityResult =>
  buildOpenaiKeysResult(buildOpenaiKeys(raw.orgKeyLists, raw.userKeys))

// ── members: the org roster across the user's work orgs ─────────────────────────────────
// Pure transform — fixture-tested. Merge each org's member list into one roster, deduped by id (a person can
// belong to several orgs; first occurrence wins). Role is the org role ('owner' | 'reader'). The roster is
// people: service accounts (they hold API keys, not seats) and pending invites are left out.
export const buildOpenaiMembers = (lists: RawOrgUserList[] | null | undefined): MembersInput => {
  const byId = new Map<string, MemberInput>()

  for (const list of lists ?? []) {
    for (const { role, user, is_service_account } of list.members?.data ?? []) {
      const id = user?.id ?? user?.email

      if (id && !is_service_account && !byId.has(id)) {
        byId.set(id, { id, name: user?.name ?? undefined, email: user?.email, role: role ?? undefined })
      }
    }
  }

  return { members: [...byId.values()] }
}

// The raw members bundle: each work org's roster.
export type OpenaiMembersRaw = {
  lists: RawOrgUserList[]
}

const fetchOpenaiMembers = async (ctx: CollectContext): Promise<OpenaiMembersRaw> => {
  const orgs = await workOrgs(ctx)
  const lists = await Promise.all(
    orgs.map((o) => orgGet<RawOrgUserList>(ctx, o.id, `/v1/organizations/${o.id}/users`).catch(() => ({})))
  )

  return { lists }
}

export const buildOpenaiMembersResult = (raw: OpenaiMembersRaw): CapabilityResult =>
  members.result(buildOpenaiMembers(raw.lists))

// ── descriptor ──────────────────────────────────────────────────────────────────────────

export const openaiPlugin = definePlugin({
  reportingCurrency: 'USD',
  meta: {
    id: 'openai-platform',
    name: 'OpenAI Platform',
    vendor: 'OpenAI',
    category: 'ai',
    color: '#10a37f',
    description: 'OpenAI Platform — API spend (monthly invoices + current-month usage) and key inventory.',
    homepage: 'https://platform.openai.com',
    dashboardUrl: 'https://platform.openai.com/usage'
  },
  session: {
    // Open a deep authenticated page so the post-OAuth redirect returns HERE (a marker page) and auto-capture
    // fires — a generic landing (e.g. /home) settles on no marker and never captures.
    loginUrl: 'https://platform.openai.com/settings/organization/billing/overview',
    dashboardMarkers: ['/home', '/usage', '/api-keys', '/settings/organization'],
    cookieDomains: ['openai.com'],
    // The credential is NOT a cookie — it's the OAuth access_token in the SPA's localStorage token set (the
    // cookie only carries cf_clearance).
    localStorageTokens: [{ key: 'oai-auth:onboard', jsonPath: 'accessToken', storeAs: 'accessToken' }]
  },
  // minted-jwt: the durable cookie/access_token is exchanged for a short-lived `sess-` token per fetch run.
  auth: { kind: 'minted-jwt', resolve: resolveOpenaiAuth },
  transport: {
    requiresBrowserEngine: true,
    baseUrl: API
  },
  capabilities: [
    // Summary + Billing share one billing fetch (the query cache dedupes it); both bind the same sample.
    defineCapability({
      id: 'summary',
      label: 'Summary',
      fetch: fetchOpenaiBilling,
      build: buildOpenaiSummary,
      sample: sampleOpenaiBilling
    }),
    defineCapability({
      id: 'billing',
      label: 'Billing',
      fetch: fetchOpenaiBilling,
      build: buildOpenaiBillingResult,
      sample: sampleOpenaiBilling,
      fetchFile: fetchOpenaiInvoicePdf
    }),
    defineCapability({
      id: 'usage',
      label: 'Usage',
      fetch: fetchOpenaiBilling,
      build: buildOpenaiUsageResult,
      sample: sampleOpenaiBilling
    }),
    defineCapability({
      id: 'apiKeys',
      label: 'API Keys',
      fetch: fetchOpenaiKeys,
      build: buildOpenaiKeysTab,
      sample: sampleOpenaiKeys
    }),
    defineCapability({
      id: 'members',
      label: 'Members',
      fetch: fetchOpenaiMembers,
      build: buildOpenaiMembersResult,
      sample: sampleOpenaiMembers
    })
  ],
  probe: async (ctx) => {
    // Minting the `sess-` token proves the captured access_token still authenticates against the platform.
    await mintSession(ctx)
  }
})
