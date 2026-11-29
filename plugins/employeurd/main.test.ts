import type { RecordDataset, TableDataset } from '@butinapp/sdk/data'
import { resultValidator, validateSamples } from '@butinapp/sdk/testing'
import { describe, expect, test } from 'vitest'

import { buildPayStubs, buildTaxSlips, employeurdPlugin, parsePager, parsePayStubs, parseTaxSlips } from './main.js'

const validate = resultValidator('CAD')

// Synthetic list pages in the portal's markup shape: a WebForms form, the pager hidden inputs inside the table header,
// one `<tr id="<table>_Record__N">` per document, and the trailing hidden spacer row. Every value is invented.
const listPage = (tableId: string, header: string, rows: string[], pager = { total: rows.length, size: 30 }) => `
<html><body>
<form method="post" action="./MyList.aspx?Stamp=11111.2222&amp;FunctionId=SELF.TEST" id="aspnetForm">
<input type="hidden" name="__VIEWSTATE" id="__VIEWSTATE" value="vs-aaa+bbb/ccc=">
<input type="hidden" name="__VIEWSTATEGENERATOR" id="__VIEWSTATEGENERATOR" value="ABCD1234">
<table id="${tableId}" class="defaultTable"><thead>
<tr class="navHeader"><th colspan="2">
<input type="hidden" id="currentpage" name="currentpage" value="1">
<input type="hidden" id="maxrecord" name="maxrecord" value="${pager.size}">
<input type="hidden" id="totalrowscount" name="totalrowscount" value="${pager.total}">
</th></tr>
<tr>${header}</tr>
</thead><tbody>
${rows.map((r, i) => `<tr id="${tableId}_Record__${i}">${r}</tr>`).join('\n')}
<tr style="display: none;"><td colspan="2">&nbsp;</td></tr>
</tbody></table>
<input type="hidden" id="Action" name="Action">
</form></body></html>`

const stubRow = (date: string, net: string, childId: string) => `
  <td style="text-align : left;">
  <a href="#" onclick="javascript:ViewReport('${childId}','USERTYPE%2b111');return false;">${date}</a></td>
  <td style="text-align : right; ">
  ${net}</td>`

const slipRow = (year: string, type: string, childId: string) => `
  <td style="text-align : left; ">
  ${year}</td>
  <td style="text-align : left; ">
  <a href="#" onclick="javascript:ViewReport('${childId}');return false;">${type}</a></td>`

const PAY_STUBS_HTML = listPage(
  'tblMyPayStubList',
  '<th>Date de paiement</th><th>Paie nette</th>',
  [
    stubRow('2015/02/14', '1 500.00', 'STUB%2fCCC'),
    stubRow('2015/01/31', '1 000.25', 'STUB%2fBBB'),
    stubRow('2014/12/14', '2 000.50', 'STUB%2fAAA')
  ],
  { total: 45, size: 30 }
)

const TAX_SLIPS_HTML = listPage('tblMyTaxSlipList', "<th>Année d'imposition</th><th>Type</th>", [
  slipRow('2013', 'T4', 'SLIP%2f111'),
  slipRow('2014', 'Relevé 1', 'SLIP%2f222'),
  slipRow('2014', 'T4', 'SLIP%2f333')
])

const statsOf = (result: ReturnType<typeof buildPayStubs>) =>
  (result.datasets.find((d) => d.id === 'stats') as RecordDataset).value

const rowsOf = (result: ReturnType<typeof buildPayStubs>, id: string) =>
  (result.datasets.find((d) => d.id === id) as TableDataset).rows

test('employeurd plugin is well-formed', () => {
  expect(employeurdPlugin.meta.id).toBe('employeurd')
  expect(employeurdPlugin.capabilities.map((c) => c.id)).toEqual(['pay-stubs', 'tax-slips'])
})

test('every capability declares a sample that is contract-valid', () => {
  expect(validateSamples(employeurdPlugin)).toEqual([])
})

describe('parsePager', () => {
  test('reads the pager totals and every hidden input of the postback form', () => {
    const pager = parsePager(PAY_STUBS_HTML)

    expect(pager.totalRows).toBe(45)
    expect(pager.pageSize).toBe(30)
    expect(pager.action).toBe('./MyList.aspx?Stamp=11111.2222&FunctionId=SELF.TEST')
    expect(pager.fields).toMatchObject({
      __VIEWSTATE: 'vs-aaa+bbb/ccc=',
      __VIEWSTATEGENERATOR: 'ABCD1234',
      currentpage: '1',
      Action: ''
    })
  })
})

describe('pay stubs', () => {
  test('parses each record row, skipping the header and spacer rows', () => {
    expect(parsePayStubs(PAY_STUBS_HTML)).toEqual([
      { date: '2015/02/14', netPay: '1 500.00', childId: 'STUB%2fCCC', userType: 'USERTYPE%2b111' },
      { date: '2015/01/31', netPay: '1 000.25', childId: 'STUB%2fBBB', userType: 'USERTYPE%2b111' },
      { date: '2014/12/14', netPay: '2 000.50', childId: 'STUB%2fAAA', userType: 'USERTYPE%2b111' }
    ])
  })

  test('builds net pay per stub, per month and for the newest stub year', () => {
    const result = buildPayStubs(parsePayStubs(PAY_STUBS_HTML))

    expect(validate(result)).toEqual([])
    expect(statsOf(result)).toEqual({ latest: 1500, ytd: 2500.25, count: 3 })
    expect(rowsOf(result, 'monthly')).toEqual([
      { month: '2014-12', netPay: 2000.5 },
      { month: '2015-01', netPay: 1000.25 },
      { month: '2015-02', netPay: 1500 }
    ])
    expect(rowsOf(result, 'payStubs')[0]).toEqual({
      id: '2015-02-14',
      date: '2015-02-14',
      netPay: 1500,
      name: 'Pay stub 2015-02-14',
      url: 'https://employeurd.com/webreports/ViewReport.aspx?REPORTNAME=MyPayStub&Child_Id=STUB%2fCCC&USER_TYPE=USERTYPE%2b111'
    })
    expect(result.summaries).toEqual([
      expect.objectContaining({ section: 'other', label: 'Net pay (2015)', value: 2500.25, role: 'money' })
    ])
  })

  test('keeps two stubs paid on the same day distinct and sums them into the month', () => {
    const result = buildPayStubs([
      { date: '2015/03/15', netPay: '500.00', childId: 'A', userType: 'U' },
      { date: '2015/03/15', netPay: '1 000.00', childId: 'B', userType: 'U' }
    ])

    expect(rowsOf(result, 'payStubs').map((r) => r.id)).toEqual(['2015-03-15', '2015-03-15-2'])
    expect(rowsOf(result, 'monthly')).toEqual([{ month: '2015-03', netPay: 1500 }])
  })

  test('an empty list renders zeros and no trend chart', () => {
    const result = buildPayStubs([])

    expect(validate(result)).toEqual([])
    expect(statsOf(result)).toEqual({ latest: 0, ytd: 0, count: 0 })
    expect(result.views?.some((v) => v.type === 'timeseries')).toBe(false)
  })
})

describe('tax slips', () => {
  test('parses the year and the slip type off the link text', () => {
    expect(parseTaxSlips(TAX_SLIPS_HTML)).toEqual([
      { year: '2013', type: 'T4', childId: 'SLIP%2f111' },
      { year: '2014', type: 'Relevé 1', childId: 'SLIP%2f222' },
      { year: '2014', type: 'T4', childId: 'SLIP%2f333' }
    ])
  })

  test('builds a downloadable list, newest tax year first', () => {
    const result = buildTaxSlips(parseTaxSlips(TAX_SLIPS_HTML))

    expect(validate(result)).toEqual([])
    expect(rowsOf(result, 'taxSlips').map((r) => r.id)).toEqual(['2014-Relevé 1', '2014-T4', '2013-T4'])
    expect(rowsOf(result, 'taxSlips')[2]).toMatchObject({
      name: '2013 T4',
      url: 'https://employeurd.com/webreports/ViewReport.aspx?REPORTNAME=MyTaxSlip&Child_Id=SLIP%2f111&USER_TYPE=undefined'
    })
  })
})
