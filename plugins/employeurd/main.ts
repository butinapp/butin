import { type CollectContext, defineCapability, definePlugin } from '@butinapp/sdk'
import { type CapabilityResult, capabilityResult, record, table } from '@butinapp/sdk/data'
import { byDayDesc, isPdfBytes, parseFrAmount, round2, squish } from '@butinapp/sdk/util'
import * as cheerio from 'cheerio'

import { samplePayStubs, sampleTaxSlips } from './sample.js'

// Employeur D — Desjardins' payroll self-service portal, as seen by an employee. The portal is a classic ASP.NET
// WebForms app: every list is server-rendered HTML (ISO-8859-1), paged by a viewstate postback, and each row links to
// a `ViewReport.aspx` URL that streams the document's PDF straight back under the session cookie. Amounts are CAD,
// written with a space thousands separator and a dot decimal.

// ── constants ────────────────────────────────────────────────────────────────────────
const ORIGIN = 'https://employeurd.com'
const REPORTS = `${ORIGIN}/webreports`
const PAY_STUBS_PAGE = `${REPORTS}/menusubmit.aspx?menuSelect=SELF.MYPAY.DOC.STUB`
const TAX_SLIPS_PAGE = `${REPORTS}/menusubmit.aspx?menuSelect=SELF.MYPAY.DOC.TAXSLIPS`
const PAY_STUBS_TABLE = 'tblMyPayStubList'
const TAX_SLIPS_TABLE = 'tblMyTaxSlipList'

// A row's link is `ViewReport('<childId>'[, '<userType>'])`; the id arrives already URL-encoded.
const VIEW_REPORT_CALL = /ViewReport\('([^']*)'(?:\s*,\s*'([^']*)')?\)/

// ── types ────────────────────────────────────────────────────────────────────────────
// One pay-stub row as the list renders it: `date` is 'YYYY/MM/DD', `netPay` a string like '1 234.56'.
export type RawPayStub = { date: string; netPay: string; childId: string; userType: string }

// One tax-slip row: the tax year and the slip type ('T4', 'Relevé 1').
export type RawTaxSlip = { year: string; type: string; childId: string }

// The pager state + postback form a list page carries, enough to request any other page of the same list.
export type ListPager = { totalRows: number; pageSize: number; action: string; fields: Record<string, string> }

type PayStubRow = { id: string; date: string; netPay: number; name: string; url: string }
type MonthPoint = { month: string; netPay: number }
type PayStats = { latest: number; ytd: number; count: number }
type TaxSlipRow = { id: string; year: string; type: string; name: string; url: string }

// ── shared: list pages ───────────────────────────────────────────────────────────────
const viewReportUrl = (report: 'MyPayStub' | 'MyTaxSlip', childId: string, userType: string): string =>
  `${REPORTS}/ViewReport.aspx?REPORTNAME=${report}&Child_Id=${childId}&USER_TYPE=${userType}`

// The list's data rows (its header and the trailing hidden spacer row carry no record id).
const recordRows = (html: string, tableId: string) => {
  const $ = cheerio.load(html)

  return { $, rows: $(`#${tableId} tbody tr[id^="${tableId}_Record__"]`).toArray() }
}

// Suffix repeated ids (two documents on one pay date or of one slip type in one year) so each row stays distinct.
const uniqueIds = <T extends { id: string }>(rows: T[]): T[] => {
  const seen = new Map<string, number>()

  return rows.map((r) => {
    const n = (seen.get(r.id) ?? 0) + 1

    seen.set(r.id, n)

    return n > 1 ? { ...r, id: `${r.id}-${n}` } : r
  })
}

// Pure — fixture-tested. The pager totals plus every hidden input of the page's WebForms form; posting those back with
// `Action=NAVIGATION` and a `currentpage` is exactly what the page's own pager does.
export const parsePager = (html: string): ListPager => {
  const $ = cheerio.load(html)
  const fields: Record<string, string> = {}

  $('#aspnetForm input[type="hidden"]').each((_, el) => {
    const name = $(el).attr('name')

    if (name) {
      fields[name] = $(el).attr('value') ?? ''
    }
  })

  return {
    totalRows: Number($('#totalrowscount').attr('value')) || 0,
    pageSize: Number($('#maxrecord').attr('value')) || 0,
    action: $('#aspnetForm').attr('action') ?? '',
    fields
  }
}

// The portal answers in ISO-8859-1, which a UTF-8 decode would turn into mojibake ('Relevé' → 'RelevÃ©'). A page that
// lacks the list table is the sign-in page a dead session redirects to.
const decodeListPage = (bytes: ArrayBuffer, tableId: string): string => {
  const html = new TextDecoder('latin1').decode(new Uint8Array(bytes))

  if (!html.includes(`id="${tableId}"`)) {
    throw new Error('employeurd: the portal did not return the document list — the session has likely expired')
  }

  return html
}

const loadListPage = async (ctx: CollectContext, url: string, tableId: string): Promise<string> =>
  decodeListPage((await ctx.client.request<ArrayBuffer>({ url, responseType: 'arraybuffer' })).data, tableId)

// Every page of a list: the first by GET, the rest by replaying the pager postback. The postback rides the viewstate
// of the page before it, so pages are walked in order rather than in parallel.
const loadAllListPages = async (ctx: CollectContext, url: string, tableId: string): Promise<string[]> => {
  const pages = [await loadListPage(ctx, url, tableId)]
  const first = parsePager(pages[0])
  const pageCount = first.pageSize > 0 ? Math.ceil(first.totalRows / first.pageSize) : 1

  for (let page = 2; page <= pageCount; page++) {
    const pager = parsePager(pages[pages.length - 1])
    const body = new URLSearchParams({ ...pager.fields, Action: 'NAVIGATION', currentpage: String(page) })
    const response = await ctx.client.request<ArrayBuffer>({
      url: new URL(pager.action, url).toString(),
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ORIGIN },
      body: body.toString(),
      referer: url,
      responseType: 'arraybuffer',
      cache: false
    })

    pages.push(decodeListPage(response.data, tableId))
  }

  return pages
}

// A files-table row's PDF. The URL streams the bytes directly; anything else (the sign-in page) means the session died.
const fetchDocumentPdf = async (ctx: CollectContext, row: Record<string, unknown>): Promise<Uint8Array> => {
  const response = await ctx.client.request<ArrayBuffer>({
    url: String(row.url),
    responseType: 'arraybuffer',
    cache: false
  })
  const bytes = new Uint8Array(response.data)

  if (!isPdfBytes(bytes)) {
    throw new Error('employeurd: the document did not download as a PDF — the session has likely expired')
  }

  return bytes
}

// --- pay stubs: the pay-stub list (pay date + net pay), each row's PDF ---

// Pure — fixture-tested. One list page → its pay-stub rows, as rendered.
export const parsePayStubs = (html: string): RawPayStub[] => {
  const { $, rows } = recordRows(html, PAY_STUBS_TABLE)

  return rows.flatMap((tr) => {
    const cells = $(tr).children('td')
    const call = VIEW_REPORT_CALL.exec(cells.eq(0).find('a').attr('onclick') ?? '')

    return call
      ? [
          {
            date: squish(cells.eq(0).text()),
            netPay: squish(cells.eq(1).text()),
            childId: call[1],
            userType: call[2] ?? ''
          }
        ]
      : []
  })
}

// Pure — fixture-tested. Net pay per stub (newest first, downloadable), summed per month for the trend, with the
// year-to-date total measured in the calendar year of the newest stub.
export const buildPayStubs = (raw: RawPayStub[]): CapabilityResult => {
  const stubs: PayStubRow[] = uniqueIds(
    raw
      .map((s) => {
        const date = s.date.replaceAll('/', '-')

        return {
          id: date,
          date,
          netPay: parseFrAmount(s.netPay),
          name: `Pay stub ${date}`,
          url: viewReportUrl('MyPayStub', s.childId, s.userType)
        }
      })
      .filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s.date))
      .sort(byDayDesc)
  )

  const byMonth = new Map<string, number>()

  for (const s of stubs) {
    byMonth.set(s.date.slice(0, 7), (byMonth.get(s.date.slice(0, 7)) ?? 0) + s.netPay)
  }

  const months: MonthPoint[] = [...byMonth].map(([month, netPay]) => ({ month, netPay: round2(netPay) })).reverse()
  const year = stubs[0]?.date.slice(0, 4)
  const ytd = round2(stubs.filter((s) => s.date.startsWith(`${year}-`)).reduce((sum, s) => sum + s.netPay, 0))
  const ytdLabel = year ? `Net pay (${year})` : 'Net pay (YTD)'

  const stats = record<PayStats>({
    id: 'stats',
    fields: [
      { key: 'latest', label: 'Latest net pay', role: 'money' },
      { key: 'ytd', label: ytdLabel, role: 'money' },
      { key: 'count', label: 'Pay stubs', role: 'count' }
    ],
    value: { latest: stubs[0]?.netPay ?? 0, ytd, count: stubs.length }
  })

  const monthly = table<MonthPoint>({
    id: 'monthly',
    columns: [
      { key: 'month', label: 'Month', role: 'timestamp' },
      { key: 'netPay', label: 'Net pay', role: 'money' }
    ],
    rows: months,
    key: 'month'
  })

  const list = table<PayStubRow>({
    id: 'payStubs',
    columns: [
      { key: 'date', label: 'Pay date', role: 'timestamp' },
      { key: 'netPay', label: 'Net pay', role: 'money' },
      { key: 'id', role: 'identifier', hidden: true },
      { key: 'name', role: 'label', hidden: true },
      { key: 'url', role: 'url', hidden: true }
    ],
    rows: stubs,
    key: 'id'
  })

  return capabilityResult({
    sections: [
      stats.stat(),
      months.length > 0
        ? monthly.timeseries({ x: 'month', y: 'netPay', granularity: 'monthly', title: 'Monthly net pay' })
        : null,
      list.fileTable({ title: 'Pay stubs', name: 'name', source: { fetch: true }, ext: 'pdf', category: 'Pay stubs' })
    ],
    summaries: [
      monthly.summary({
        section: 'other',
        label: ytdLabel,
        value: ytd,
        ...(months.length > 0 ? { x: 'month', y: 'netPay' } : {})
      })
    ]
  })
}

const fetchPayStubs = async (ctx: CollectContext): Promise<RawPayStub[]> => {
  const pages = await loadAllListPages(ctx, PAY_STUBS_PAGE, PAY_STUBS_TABLE)

  return pages.flatMap(parsePayStubs)
}

// --- tax slips: the tax-slip list (year + slip type), each row's PDF ---

// Pure — fixture-tested. One list page → its tax-slip rows. The slip type is the link text.
export const parseTaxSlips = (html: string): RawTaxSlip[] => {
  const { $, rows } = recordRows(html, TAX_SLIPS_TABLE)

  return rows.flatMap((tr) => {
    const cells = $(tr).children('td')
    const link = cells.eq(1).find('a')
    const call = VIEW_REPORT_CALL.exec(link.attr('onclick') ?? '')

    return call ? [{ year: squish(cells.eq(0).text()), type: squish(link.text()), childId: call[1] }] : []
  })
}

// Pure — fixture-tested. Newest tax year first.
export const buildTaxSlips = (raw: RawTaxSlip[]): CapabilityResult => {
  const slips: TaxSlipRow[] = uniqueIds(
    raw
      .map((s) => ({
        id: `${s.year}-${s.type}`,
        year: s.year,
        type: s.type,
        name: `${s.year} ${s.type}`,
        // The portal's own link passes no user type for a tax slip, which its script renders as the literal 'undefined'.
        url: viewReportUrl('MyTaxSlip', s.childId, 'undefined')
      }))
      .sort((a, b) => b.year.localeCompare(a.year) || a.type.localeCompare(b.type))
  )

  const list = table<TaxSlipRow>({
    id: 'taxSlips',
    columns: [
      { key: 'year', label: 'Tax year', role: 'label' },
      { key: 'type', label: 'Slip', role: 'category' },
      { key: 'id', role: 'identifier', hidden: true },
      { key: 'name', role: 'label', hidden: true },
      { key: 'url', role: 'url', hidden: true }
    ],
    rows: slips,
    key: 'id'
  })

  return capabilityResult({
    sections: [
      list.fileTable({ title: 'Tax slips', name: 'name', source: { fetch: true }, ext: 'pdf', category: 'Tax slips' })
    ]
  })
}

const fetchTaxSlips = async (ctx: CollectContext): Promise<RawTaxSlip[]> => {
  const pages = await loadAllListPages(ctx, TAX_SLIPS_PAGE, TAX_SLIPS_TABLE)

  return pages.flatMap(parseTaxSlips)
}

// ── descriptor ──────────────────────────────────────────────────────────────────────
export const employeurdPlugin = definePlugin({
  reportingCurrency: 'CAD',
  meta: {
    id: 'employeurd',
    name: 'Employeur D',
    vendor: 'Desjardins',
    category: 'finance',
    color: '#00874e',
    homepage: 'https://employeurd.com',
    dashboardUrl: `${ORIGIN}/webportal/menusubmit.aspx?FunctionId=HOME.HOMEMOD.HOMESEC.HOMEPAGEMAIN&DirectMode=1`,
    description: 'Employeur D payroll self-service — pay stubs with net pay, and tax slips (T4, Relevé 1), as PDFs.'
  },
  session: {
    loginUrl: `${ORIGIN}/webportal/UserLogin.aspx`,
    // The portal home and the report pages; the device-validation step between sign-in and home is not authenticated yet.
    dashboardMarkers: ['/webportal/menusubmit.aspx', '/webreports/menusubmit.aspx'],
    cookieDomains: ['employeurd.com']
  },
  auth: { kind: 'cookie' },
  capabilities: [
    defineCapability({
      id: 'pay-stubs',
      label: 'Pay stubs',
      fetch: fetchPayStubs,
      build: buildPayStubs,
      sample: samplePayStubs,
      fetchFile: fetchDocumentPdf
    }),
    defineCapability({
      id: 'tax-slips',
      label: 'Tax slips',
      fetch: fetchTaxSlips,
      build: buildTaxSlips,
      sample: sampleTaxSlips,
      fetchFile: fetchDocumentPdf
    })
  ],
  // The tax-slip list is the lightest authed page; a dead session lands on the sign-in page instead and throws.
  probe: async (ctx) => {
    await loadListPage(ctx, TAX_SLIPS_PAGE, TAX_SLIPS_TABLE)
  }
})
