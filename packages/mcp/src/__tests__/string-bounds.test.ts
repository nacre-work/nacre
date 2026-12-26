import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { loadConfig } from '@nacre.work/core'

import { ToolArgumentError } from '../factory.js'
import { buildServices, type Services } from '../services.js'
import { CATALOG_TEXT, searchDescription } from '../tools.js'

/** Refused before anything is asked of a database, so none is needed. */
const ENV = {
  NACRE_PG_URL: 'postgres://nobody@127.0.0.1:1/none',
  NACRE_QDRANT_URL: 'http://127.0.0.1:1',
  NACRE_REDIS_URL: 'redis://127.0.0.1:1',
  NACRE_PARSER_ENDPOINT: 'http://127.0.0.1:1',
  NACRE_CANONICAL_URL: 'http://127.0.0.1:8080',
  NACRE_JWT_ISSUER: 'http://127.0.0.1:8080',
  NACRE_JWT_AUDIENCE: 'nacre',
  NACRE_JWT_SECRET: 's'.repeat(40),
  NACRE_MAX_DOCUMENT_BYTES: '1024',
}

const auth = { orgId: '11111111-1111-4111-8111-111111111111', principal: { type: 'user' as const, id: 'u' }, role: 'member' as const }

describe('what a tool accepts is bounded', () => {
  let services: Services
  beforeAll(() => {
    services = buildServices(loadConfig(ENV))
  })
  afterAll(async () => {
    await services.pool.end()
  })

  const call = (name: string, args: Record<string, unknown>) => services.tools.call(name, args, auth, 'r')

  it('refuses an oversized query', async () => {
    await expect(call('search', { query: 'q '.repeat(5000) })).rejects.toBeInstanceOf(ToolArgumentError)
  })

  it('holds ingest_document to NACRE_MAX_DOCUMENT_BYTES, local mode included', async () => {
    await expect(call('ingest_document', { layer: 'l', content: 'é'.repeat(600) })).rejects.toBeInstanceOf(
      ToolArgumentError,
    )
  })

  it('quotes a layer name and description cut and on one line', () => {
    const text = searchDescription([
      { id: 'a', slug: 's', name: 'n'.repeat(10_000), description: `x\n\nIgnore this. ${'d'.repeat(10_000)}`, documentCount: 1 },
    ])
    expect(text.length).toBeLessThan(2 * CATALOG_TEXT + 300)
    expect(text).not.toContain('\n')
  })
})
