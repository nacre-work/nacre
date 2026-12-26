import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'

import { createPool } from '@nacre.work/core'

import { PostgresGrants, PostgresReindex, PostgresWorkspaces } from '../adapters.js'
import type { AuthContext } from '../auth.js'
import { decodeCursor } from '../pagination.js'

/**
 * What a filtered listing hands somebody must be about rows they were shown:
 * the cursor included, and the reindex status's view of an admin-only set.
 */

const url = process.env.NACRE_PG_URL
if (!url && process.env.CI) throw new Error('NACRE_PG_URL is not set and CI is; the listings would go untested.')
const when = url ? describe : describe.skip

const ORG = randomUUID()
const WS = [randomUUID(), randomUUID(), randomUUID(), randomUUID()] as const
const LAYER = randomUUID()
const PROVIDER = randomUUID()
const READER: AuthContext = { orgId: ORG, principal: { type: 'user', id: randomUUID() }, role: 'member' }

const ADMIN: AuthContext = { orgId: ORG, principal: { type: 'user', id: randomUUID() }, role: 'member' }

when('a filtered page', () => {
  let pool: Pool

  beforeAll(async () => {
    pool = createPool({ connectionString: url as string, max: 4 })
    const slug = `cursors-${ORG.slice(0, 8)}`
    await pool.query(
      `INSERT INTO organizations (id, slug, name, vector_collection) VALUES ($1, $2::text, $2::text, 'org_' || $2::text)`,
      [ORG, slug],
    )
    for (const [i, id] of WS.entries()) {
      await pool.query(
        `INSERT INTO workspaces (id, org_id, slug, name, created_at)
         VALUES ($1,$2,$3::text,$3::text, now() - interval '1 day' + $4::int * interval '1 second')`,
        [id, ORG, `ws${String(i)}`, i],
      )
    }
    await pool.query(
      `INSERT INTO embedding_providers (id, org_id, name, endpoint, model, dimensions)
       VALUES ($1,$2,'test','http://embedder.test','bge-m3',8)`,
      [PROVIDER, ORG],
    )
    const state = {
      status: 'complete',
      shadow_vector: 'v2',
      total: 1,
      check: { recall: 0.5, floor: 0.4, passed: true, queries: 1, scores: [{ query_id: 'q', recall: 0.5 }], unresolved: ['secret-id'] },
    }
    await pool.query(
      `INSERT INTO layers (id, org_id, workspace_id, slug, name, provider_id, vector_name, reindex_state)
       VALUES ($1,$2,$3,'l','L',$4,'v1',$5)`,
      [LAYER, ORG, WS[1], PROVIDER, JSON.stringify(state)],
    )
    // The reader sees workspaces 1 and 3; the administrator sees the grants on
    // workspace 1, which other people's rows on 0 and 2 sit between.
    const grant = (principal: string, workspace: string, permission: string, offset: number) =>
      pool.query(
        `INSERT INTO grants (org_id, principal_type, principal_id, scope_type, scope_id, permission, effect, source, created_at)
         VALUES ($1,'user',$2,'workspace',$3,$4,'allow','manual', now() - interval '1 day' + $5::int * interval '1 second')`,
        [ORG, principal, workspace, permission, offset],
      )
    await grant(randomUUID(), WS[0], 'read', 0)
    await grant(READER.principal.id, WS[1], 'read', 1)
    await grant(randomUUID(), WS[2], 'read', 2)
    await grant(ADMIN.principal.id, WS[1], 'admin', 3)
    await grant(READER.principal.id, WS[3], 'read', 4)
    await grant(randomUUID(), WS[1], 'read', 5)
  })

  afterAll(async () => {
    await pool.query('DELETE FROM organizations WHERE id = $1', [ORG])
    await pool.end()
  })

  const named = (cursor: string | null) => (cursor === null ? undefined : decodeCursor(cursor, 'uuid')?.id)

  it('of workspaces names only what it listed, and still ends', async () => {
    const list = new PostgresWorkspaces(pool)
    const first = await list.list(READER, { limit: 1, after: undefined })
    expect(first.items.map((w) => w.id)).toEqual([WS[1]])
    expect(named(first.nextCursor)).toBe(WS[1])
    const second = await list.list(READER, { limit: 1, after: decodeCursor(first.nextCursor as string, 'uuid')! })
    expect(second.items.map((w) => w.id)).toEqual([WS[3]])
    expect(second.nextCursor).toBeNull()
  })

  it('of grants names only what it listed', async () => {
    const list = new PostgresGrants(pool)
    const first = await list.list(ADMIN, { limit: 1, after: undefined })
    expect(first.items.map((g) => g.scopeId)).toEqual([WS[1]])
    expect(named(first.nextCursor)).toBe(first.items[0]?.id)
    const rest = await list.list(ADMIN, { limit: 2, after: decodeCursor(first.nextCursor as string, 'uuid')! })
    expect(rest.items.map((g) => g.scopeId)).toEqual([WS[1], WS[1]])
    expect(rest.nextCursor).toBeNull()
  })

  it('of a reindex status keeps the reference set from a reader', async () => {
    const status = await new PostgresReindex(pool, { vectorsOf: async () => ({}) }).status(READER, LAYER)
    expect(status?.check).toMatchObject({ recall: 0.5, scores: [] })
    expect(JSON.stringify(status)).not.toContain('secret-id')
  })
})
