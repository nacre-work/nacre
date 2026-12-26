import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'

import { createPool } from '@nacre.work/core'

import { PostgresDocuments, NacreIngest, PostgresJobs } from '../adapters.js'
import type { AuthContext } from '../auth.js'

/**
 * A document somebody is explicitly denied stays denied however its id is
 * spelled, and by whichever name it is reached — including `external_id`, which
 * ingest turns into an update. The deny rows are inserted directly, the way a
 * module that issues them would.
 */

const url = process.env.NACRE_PG_URL
if (!url && process.env.CI) throw new Error('NACRE_PG_URL is not set and CI is; the denial would go untested.')
const when = url ? describe : describe.skip

let pool: Pool
const ORG = randomUUID()
const WS = randomUUID()
const LAYER = randomUUID()
const PROVIDER = randomUUID()
const USER = randomUUID()
// Letters, or capitals would spell the same string.
const DENIED = `abcdefab-${randomUUID().slice(9)}`
const DELETED = `fedcbafe-${randomUUID().slice(9)}`
const UPPER = DENIED.toUpperCase()

when('a document-scoped deny', () => {
  const written: string[] = []
  const unused = async (): Promise<never> => {
    throw new Error('a refused request reached the index or the store')
  }
  let documents: PostgresDocuments
  let ingest: NacreIngest
  const member: AuthContext = { orgId: ORG, principal: { type: 'user', id: USER }, role: 'member' }

  beforeAll(async () => {
    pool = createPool({ connectionString: url as string, max: 4 })
    const slug = `denycase-${ORG.slice(0, 8)}`
    await pool.query(
      `INSERT INTO organizations (id, slug, name, vector_collection) VALUES ($1, $2::text, $2::text, 'org_' || $2::text)`,
      [ORG, slug],
    )
    await pool.query(`INSERT INTO workspaces (id, org_id, slug, name) VALUES ($1,$2,'ws','WS')`, [WS, ORG])
    await pool.query(
      `INSERT INTO embedding_providers (id, org_id, name, endpoint, model, dimensions)
       VALUES ($1,$2,'test','http://embedder.test','bge-m3',8)`,
      [PROVIDER, ORG],
    )
    await pool.query(
      `INSERT INTO layers (id, org_id, workspace_id, slug, name, provider_id, vector_name)
       VALUES ($1,$2,$3,'l','L',$4,'v1')`,
      [LAYER, ORG, WS, PROVIDER],
    )
    await pool.query(
      `INSERT INTO documents (id, org_id, layer_id, external_id, source_type, title, content_hash, metadata, status, deleted_at)
       VALUES ($1,$2,$3,'denied','inline','Denied','sha256:a','{}','failed',NULL),
              ($4,$2,$3,'gone','inline','Gone','sha256:b','{}','indexed',now())`,
      [DENIED, ORG, LAYER, DELETED],
    )
    await pool.query(
      `INSERT INTO grants (org_id, principal_type, principal_id, scope_type, scope_id, permission, effect, source)
       VALUES ($1,'user',$2,'layer',$3,'read','allow','manual'),
              ($1,'user',$2,'layer',$3,'write','allow','manual'),
              ($1,'user',$2,'document',$4,'read','deny','manual'),
              ($1,'user',$2,'document',$4,'write','deny','manual'),
              ($1,'user',$2,'document',$5,'write','deny','manual')`,
      [ORG, USER, LAYER, DENIED, DELETED],
    )
    documents = new PostgresDocuments(pool, { setMetadata: async (_c, id) => void written.push(id) })
    ingest = new NacreIngest({ pool, tombstone: { tombstone: unused } as never, objects: { put: unused } as never })
  })

  afterAll(async () => {
    await pool.query('DELETE FROM organizations WHERE id = $1', [ORG])
    await pool.end()
  })

  it('holds for an id written in capitals, on every path that takes one', async () => {
    expect(await documents.read(member, UPPER)).toBeUndefined()
    expect(await documents.retry(member, UPPER)).toBe('unreachable')
    expect(await documents.updateMetadata(member, UPPER, { a: 'b' })).toBe(false)
    expect(await ingest.remove(member, UPPER)).toBe(false)
    expect(await new PostgresJobs(pool).read(member, UPPER)).toBeUndefined()
    expect(written).toEqual([])
  })

  it('holds for an ingest that names the document by external_id, deleted or not', async () => {
    for (const externalId of ['denied', 'gone']) {
      const outcome = await ingest.queue(member, { layer: 'l', externalId, content: 'replaced', metadata: {} })
      expect(outcome).toBeUndefined()
    }
    const { rows } = await pool.query(
      `SELECT title, content_hash, deleted_at IS NOT NULL AS deleted FROM documents WHERE org_id = $1 ORDER BY external_id`,
      [ORG],
    )
    expect(rows).toEqual([
      { title: 'Denied', content_hash: 'sha256:a', deleted: false },
      { title: 'Gone', content_hash: 'sha256:b', deleted: true },
    ])
  })

  it('refuses a name it cannot store before anything is written', async () => {
    for (const [externalId, title] of [['n'.repeat(3000), 't'], ['nul', 'a\u0000b'], ['ok', 't'.repeat(3000)]]) {
      const outcome = await ingest.queue(member, {
        layer: 'l',
        externalId: externalId as string,
        title: title as string,
        content: 'x',
        metadata: {},
      })
      expect(outcome).toMatchObject({ refused: true, status: 400 })
    }
  })
})
