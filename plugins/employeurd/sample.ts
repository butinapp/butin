// Synthetic sample GENERATORS for the demo seed — each builds the parsed list rows purely from the seeded synthetic
// toolkit (no literal data), and `pnpm seed-demo` draws them through the SAME `build` the live collector uses.

import type { SampleConfig, SampleGen } from '@butinapp/sdk/testing'

import type { RawPayStub, RawTaxSlip } from './main.js'

// Pay lands twice a month, so each month back yields a mid-month and an end-of-month stub, in the wire's own
// 'YYYY/MM/DD' date and space-grouped amount format.
export const samplePayStubs = (g: SampleGen, config: SampleConfig): RawPayStub[] =>
  g.repeat(Math.min(config.documents, 48), (i) => {
    const [year, month] = g.monthsAgo(Math.floor(i / 2)).yearMonth.split('-')

    return {
      date: `${year}/${month}/${i % 2 === 0 ? '28' : '14'}`,
      netPay: g.moneyStr(1_000, 6_000).replace(/\B(?=(\d{3})+\.)/g, ' '),
      childId: g.id('stub'),
      userType: g.id('user')
    }
  })

export const sampleTaxSlips = (g: SampleGen): RawTaxSlip[] =>
  g
    .repeat(3, (i) => g.monthsAgo(12 * (i + 1)).yearMonth.slice(0, 4))
    .flatMap((year) => [
      { year, type: 'T4', childId: g.id('slip') },
      { year, type: 'Relevé 1', childId: g.id('slip') }
    ])
