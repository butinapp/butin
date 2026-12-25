import type { CollectContext } from '@butinapp/sdk'
import { validateCapabilityResult } from '@butinapp/sdk/data'
import { validateSamples } from '@butinapp/sdk/testing'
import { expect, test } from 'vitest'

import {
  buildDesjardinsAccounts,
  buildStatementsTable,
  type DesjComptesResponse,
  desjardinsPlugin,
  fetchAllStatements,
  fetchStatementFile,
  parseCards,
  parseHoldings,
  relevesBodyForYear
} from './main.js'

// `releves-compte` is the browser-backed legacy debit flow — an imperative collector that can't be split into
// fetch/build, so it declares no sample and draws the seed's generic fallback.
test('every capability declares a sample that is contract-valid', () => {
  expect(validateSamples(desjardinsPlugin, { optional: ['releves-compte'] })).toEqual([])
})

test('ships an English map for its French banking vocabulary', () => {
  const en = desjardinsPlugin.meta.messages?.en

  expect(en?.['Cartes, prêts et marges']).toBe('Cards, loans & lines of credit')
  expect(en?.['Épargne et placements']).toBe('Savings & investments')
  expect(en?.['Avoir net']).toBe('Net worth')
})

// All fixtures below are SYNTHETIC — structurally faithful to the obtenirListeMesComptes response but
// with invented data (no real names, account numbers, balances, or cookies). The repo is public.

const RESPONSE: DesjComptesResponse = {
  dataTiroirComptesBancaires: {
    montantComptes: '5 000,00 $',
    listeCompte: [
      {
        descriptions: ['000000-EOP Compte d’opérations courantes', '', 'Démo'],
        type: 'EOP',
        montantAvecDevise: '4 000,00 $',
        codeISODevise: 'CAD'
      },
      {
        descriptions: ['000000-ET1 Compte d’épargne - CELI', '', 'Démo'],
        type: 'ET',
        montantAvecDevise: '1 000,00 $',
        codeISODevise: 'CAD'
      }
    ]
  },
  dataTiroirCartesPretsMarges: {
    montantPretsCartesMarges: '200 000,00 $',
    listeProduitFinancement: [
      {
        descriptions: ['CARTE DEMO', '', '**** **** **** 0000'],
        montantAvecDevise: '500,00 $',
        codeISODevise: 'CAD',
        produitFinancementRessourceType: 'COMPTE_VISA'
      },
      {
        descriptions: ['000000-PR6 Prêt hypothécaire résidentiel', '', 'Démo'],
        montantAvecDevise: '199 500,00 $',
        codeISODevise: 'CAD',
        produitFinancementRessourceType: 'COMPTE_PRET'
      }
    ]
  },
  dataTiroirEpargnePlacements: {
    montantTotal: '1 500,00 $',
    epargnePlacementRessources: [
      {
        descriptions: ['000000-ET2 Portefeuille garanti - 5 ans - REER', '', 'Démo'],
        montant: '1 500,00 $',
        type: 'PLACEMENT_GARANTIS',
        dateEcheance: '2029-04-18',
        numeroCompte: '000000'
      },
      {
        descriptions: ['Disnat', 'Cpt - 0000000'],
        montant: '0,00 $',
        type: 'PLACEMENT_VALEURS_MOBILIERES',
        dateEcheance: null,
        numeroCompte: '0000000'
      }
    ]
  }
}

// --- descriptor ---

test('desjardins is an electron spa-bearer session (Bearer captured off the accesdc.mouv SPA) keyed on atk_accesd', () => {
  const { auth } = desjardinsPlugin

  expect(auth.kind).toBe('spa-bearer')

  if (auth.kind === 'spa-bearer') {
    expect(auth.bootUrl).toBe('https://accesdc.mouv.desjardins.com/accueil')
    expect(auth.authCaptureUrlPatterns).toEqual(['https://accesdc.mouv.desjardins.com/api/*'])
  }

  expect(desjardinsPlugin.transport?.engine).toBe('electron')
  // The legacy debit flow drives one stateful AccèsWeb session, so downloads serialize.
  expect(desjardinsPlugin.transport?.download).toEqual({ concurrency: 1 })
  expect(desjardinsPlugin.session?.requiredCookie).toBe('atk_accesd')
  expect(desjardinsPlugin.session?.cookieDomains).toContain('desjardins.com')
  expect(desjardinsPlugin.meta.category).toBe('finance')
  expect(desjardinsPlugin.capabilities.map((c) => c.id)).toEqual(['accounts', 'statements', 'releves-compte'])
})

// --- parseHoldings ---

test('parseHoldings normalizes the three drawers and keeps the server totals verbatim', () => {
  const h = parseHoldings(RESPONSE)

  expect(h.accounts).toHaveLength(2)
  expect(h.accounts[0]).toMatchObject({ name: '000000-EOP Compte d’opérations courantes — Démo', amount: 4000 })
  expect(h.credit).toHaveLength(2)
  expect(h.credit[0]).toMatchObject({ name: 'CARTE DEMO — **** **** **** 0000', type: 'Carte de crédit', amount: 500 })
  expect(h.credit[1].type).toBe('Prêt')
  expect(h.investments).toHaveLength(2)
  expect(h.investments[0]).toMatchObject({
    name: '000000-ET2 Portefeuille garanti - 5 ans - REER — Démo',
    maturity: '2029-04-18',
    amount: 1500
  })
  expect(h.investments[1].maturity).toBe('')
  // server totals, NOT a sum of items
  expect(h.totals).toEqual({ bank: 5000, credit: 200000, investments: 1500 })
})

test('parseHoldings tolerates missing drawers', () => {
  const h = parseHoldings({ dataTiroirComptesBancaires: { montantComptes: '10,00 $', listeCompte: [] } })

  expect(h.accounts).toEqual([])
  expect(h.credit).toEqual([])
  expect(h.investments).toEqual([])
  expect(h.totals).toEqual({ bank: 10, credit: 0, investments: 0 })
})

// --- buildDesjardinsAccounts ---

test('buildDesjardinsAccounts produces a valid balance result with a net-worth summary and per-drawer tables', () => {
  const result = buildDesjardinsAccounts(parseHoldings(RESPONSE))

  expect(validateCapabilityResult(result)).toEqual([])
  // net = bank(5000) + investments(1500) - credit(200000) = -193500
  expect(result.summaries?.[0]).toMatchObject({ section: 'balance', value: -193500, role: 'money', currency: 'CAD' })
  expect(result.datasets.map((d) => d.id).sort()).toEqual(['accounts', 'credit', 'investments', 'totals'])

  // Each drawer accumulates its balance history keyed by the account label (its stable identity).
  for (const id of ['accounts', 'credit', 'investments']) {
    const ds = result.datasets.find((d) => d.id === id)

    expect(ds?.shape === 'table' && ds.key, id).toBe('name')
  }

  const totals = result.datasets.find((d) => d.id === 'totals')

  expect(totals?.shape).toBe('record')

  if (totals?.shape !== 'record') {
    throw new Error('expected totals record')
  }

  expect(totals.value.net).toBe(-193500)
})

test('buildDesjardinsAccounts omits empty drawers but always keeps the totals stat', () => {
  const result = buildDesjardinsAccounts({
    accounts: [],
    credit: [],
    investments: [],
    totals: { bank: 0, credit: 0, investments: 0 }
  })

  expect(validateCapabilityResult(result)).toEqual([])
  expect(result.datasets.map((d) => d.id)).toEqual(['totals'])
  expect(result.summaries?.[0]?.value).toBe(0)
})

// --- credit-card statements (downloadable table) ---

const card = (id: string, libelle: string, last4: string) => ({
  identificationCompte: id,
  libelle,
  carte: { numeroCarteMasque: `**** **** **** ${last4}` }
})

const CARDS = [card('key-a', 'Carte Démo Or', '1111'), card('key-b', 'Carte Démo Prépayée', '2222')]

const detention = (cards: unknown[]) => ({ detention: { comptes: cards } })

type Post = { url: string; body: { intervalleRecherche: { dateDebut: string }; identificationComptes: string[] } }

const listCtx = (
  answer: (year: number, page: number) => unknown,
  since?: string
): { ctx: CollectContext; posts: Post[] } => {
  const posts: Post[] = []
  const client = {
    post: async (url: string, body: Post['body']) => {
      posts.push({ url, body })

      return answer(
        Number(body.intervalleRecherche.dateDebut.slice(0, 4)),
        Number(new URL(url).searchParams.get('page'))
      )
    }
  }

  return { ctx: { client, since, log: () => undefined } as unknown as CollectContext, posts }
}

const yearsOf = (posts: Post[]): number[] => posts.map((p) => Number(p.body.intervalleRecherche.dateDebut.slice(0, 4)))

test('parseCards reads the detention envelope and names each card', () => {
  expect(parseCards(detention(CARDS))).toEqual([
    { id: 'key-a', name: 'Carte Démo Or' },
    { id: 'key-b', name: 'Carte Démo Prépayée' }
  ])
  expect(parseCards({})).toEqual([])
  expect(parseCards(null)).toEqual([])
})

test('parseCards tells cards of the same product apart by their last four digits', () => {
  const twins = [card('key-a', 'Carte Démo Or', '1111'), card('key-b', 'Carte Démo Or', '2222')]

  expect(parseCards(detention(twins)).map((c) => c.name)).toEqual(['Carte Démo Or 1111', 'Carte Démo Or 2222'])
})

test('relevesBodyForYear asks for one calendar year across every card', () => {
  expect(relevesBodyForYear(2021, parseCards(detention(CARDS)))).toEqual({
    nbreReleves: null,
    intervalleRecherche: { dateDebut: '2021-01-01', dateFin: '2021-12-31' },
    identificationComptes: ['key-a', 'key-b']
  })
})

test('buildStatementsTable yields a downloadable table, newest first, with no account key in its rows', () => {
  const result = buildStatementsTable([
    { statementId: 'Carte Démo Or|2021-04-15', card: 'Carte Démo Or', date: '2021-04-15' },
    { statementId: 'Carte Démo Or|2021-05-15', card: 'Carte Démo Or', date: '2021-05-15' }
  ])

  expect(validateCapabilityResult(result)).toEqual([])

  const view = result.views?.find((v) => v.type === 'table') as { files?: Record<string, unknown> }

  expect(view.files).toMatchObject({ name: 'name', source: { fetch: true }, ext: 'pdf', category: 'Relevés de carte' })

  const ds = result.datasets.find((d) => d.id === 'statements')

  if (ds?.shape !== 'table') {
    throw new Error('expected statements table')
  }

  expect(ds.key).toEqual(['card', 'date'])
  expect(ds.rows).toEqual([
    { date: '2021-05-15', card: 'Carte Démo Or', name: 'Relevé Carte Démo Or 2021-05-15' },
    { date: '2021-04-15', card: 'Carte Démo Or', name: 'Relevé Carte Démo Or 2021-04-15' }
  ])
})

test('fetchAllStatements follows pagination and resolves each statement to its card', async () => {
  const thisYear = new Date().getUTCFullYear()
  const { ctx } = listCtx((year, page) =>
    year === thisYear
      ? {
          releves: [{ identificationCompte: page === 1 ? 'key-a' : 'key-b', dateReleve: `${year}-01-0${page}` }],
          pagination: { pageSuivante: page === 1 }
        }
      : { releves: [], pagination: { pageSuivante: false } }
  )

  expect(await fetchAllStatements(ctx, parseCards(detention(CARDS)))).toEqual([
    { statementId: `Carte Démo Or|${thisYear}-01-01`, card: 'Carte Démo Or', date: `${thisYear}-01-01` },
    { statementId: `Carte Démo Prépayée|${thisYear}-01-02`, card: 'Carte Démo Prépayée', date: `${thisYear}-01-02` }
  ])
})

test('fetchAllStatements stops the back-scan below the ctx.since year', async () => {
  const sinceYear = new Date().getUTCFullYear() - 2
  const { ctx, posts } = listCtx(
    (year) => ({ releves: [{ identificationCompte: 'key-a', dateReleve: `${year}-06-01` }] }),
    `${sinceYear}-01-01`
  )

  await fetchAllStatements(ctx, parseCards(detention(CARDS)))

  expect(yearsOf(posts)).toEqual([sinceYear + 2, sinceYear + 1, sinceYear])
})

test('fetchAllStatements stops after a run of empty years', async () => {
  const { ctx, posts } = listCtx(() => ({ releves: [] }))

  await fetchAllStatements(ctx, parseCards(detention(CARDS)))

  expect(posts).toHaveLength(3)
})

test('fetchAllStatements keeps what it gathered when an older year fails, but raises when it has nothing', async () => {
  const thisYear = new Date().getUTCFullYear()
  const failBelow = (floor: number) =>
    listCtx((year) => {
      if (year < floor) {
        throw new Error('boom')
      }

      return { releves: [{ identificationCompte: 'key-a', dateReleve: `${year}-01-01` }] }
    }).ctx
  const cards = parseCards(detention(CARDS))

  expect(await fetchAllStatements(failBelow(thisYear), cards)).toHaveLength(1)
  await expect(fetchAllStatements(failBelow(thisYear + 1), cards)).rejects.toThrow('boom')
})

test('fetchAllStatements raises a 401 even mid-scan, so the dead session is reported', async () => {
  const thisYear = new Date().getUTCFullYear()
  const { ctx } = listCtx((year) => {
    if (year < thisYear) {
      throw Object.assign(new Error('unauthorized'), { status: 401 })
    }

    return { releves: [{ identificationCompte: 'key-a', dateReleve: `${year}-01-01` }] }
  })

  await expect(fetchAllStatements(ctx, parseCards(detention(CARDS)))).rejects.toThrow('unauthorized')
})

const fileCtx = (body: string): { ctx: CollectContext; requests: Record<string, unknown>[] } => {
  const requests: Record<string, unknown>[] = []
  const client = {
    get: async () => detention(CARDS),
    request: async (opts: Record<string, unknown>) => {
      requests.push(opts)

      return { status: 200, headers: {}, data: new TextEncoder().encode(body).buffer }
    }
  }

  return { ctx: { client, log: () => undefined } as unknown as CollectContext, requests }
}

test('fetchStatementFile posts the statement under the card key AccèsD currently issues', async () => {
  const { ctx, requests } = fileCtx('%PDF-1.4\nbody\n%%EOF')
  const pdf = await fetchStatementFile(ctx, { card: 'Carte Démo Prépayée', date: '2021-05-15' })

  expect(new TextDecoder().decode(pdf as Uint8Array)).toBe('%PDF-1.4\nbody\n%%EOF')
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatchObject({
    method: 'POST',
    responseType: 'arraybuffer',
    body: [{ identificationCompte: 'key-b', dateReleve: '2021-05-15' }]
  })
})

test('fetchStatementFile refuses a body that is not a PDF, and a card AccèsD no longer lists', async () => {
  await expect(
    fetchStatementFile(fileCtx('<html></html>').ctx, { card: 'Carte Démo Or', date: '2021-05-15' })
  ).rejects.toThrow('did not download as a PDF')
  await expect(fetchStatementFile(fileCtx('%PDF').ctx, { card: 'Carte Disparue', date: '2021-05-15' })).rejects.toThrow(
    'Carte Disparue'
  )
})
