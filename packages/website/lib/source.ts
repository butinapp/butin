import { loader } from 'fumadocs-core/source'
import { metaSchema, pageSchema } from 'fumadocs-core/source/schema'
import { defineDocs } from 'fumadocs-mdx/macro'

const docs = defineDocs({ dir: 'content/docs', docs: { schema: pageSchema }, meta: { schema: metaSchema } })
const docsFr = defineDocs({ dir: 'content/docs-fr', docs: { schema: pageSchema }, meta: { schema: metaSchema } })

export const source = loader(docs.toFumadocsSource(), { baseUrl: '/docs' })

export const sourceFr = loader(docsFr.toFumadocsSource(), { baseUrl: '/fr/docs' })
