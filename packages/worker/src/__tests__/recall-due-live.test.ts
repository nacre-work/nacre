import { createPool } from '@nacre.work/core'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { deferCheck, dueChecks } from '../adapters.js'

/**
 * Which reindex checks are due, against a real PostgreSQL.
 *
 * A check that cannot run writes nothing, so without a note of the attempt the
 * same few layers head every batch for good and nobody else's migration is
 * ever scored. The whole rule is in the `SELECT`.
 */

const url = process.env.NACRE_PG_URL
if (!url && process.env.CI) {
  throw new Error('NACRE_PG_URL is not set and CI is; the recall schedule would go untested.')
}

const when = url ? describe : describe.skip
const SLUGS = ['recalldue-a', 'recalldue-b']

when('due recall checks', () => {
  let pool: Pool
  const orgs: string[] = []
  const layers: string[] = []

  const clear = () => pool.query('DELETE FROM organizations WHERE slug = ANY ($1)', [SLUGS])

  beforeAll(async () => {
    pool = createPool({ connectionString: url as string })
    await clear()
    for (const [index, slug] of SLUGS.entries()) {
      const org = await pool.query<{ id: string }>(
        `INSERT INTO organizations (slug, name, vector_collection) VALUES ($1, $2, $3) RETURNING id`,
        [slug, slug, slug],
      )
      const orgId = org.rows[0]!.id
      orgs.push(orgId)
      const ws = await pool.query<{ id: string }>(
        `INSERT INTO workspaces (org_id, slug, name) VALUES ($1,'w','w') RETURNING id`,
        [orgId],
      )
      const provider = await pool.query<{ id: string }>(
        `INSERT INTO embedding_providers (org_id, name, endpoint, model, dimensions)
         VALUES ($1, 'p', 'http://embedder', 'm', 4) RETURNING id`,
        [orgId],
      )
      // Two layers in the first organization, one in the second.
      for (const name of index === 0 ? ['one', 'two'] : ['three']) {
        const layer = await pool.query<{ id: string }>(
          `INSERT INTO layers (org_id, workspace_id, slug, name, provider_id, vector_name, reindex_state)
           VALUES ($1, $2, $3, $4, $5, 'v1',
                   '{"status":"running","phase":"embedding","shadow_vector":"v2"}') RETURNING id`,
          [orgId, ws.rows[0]!.id, name, name, provider.rows[0]!.id],
        )
        layers.push(layer.rows[0]!.id)
        await pool.query(
          `INSERT INTO reference_queries (org_id, layer_id, ordinal, query, expected)
           VALUES ($1, $2, 1, 'q', ARRAY['doc'])`,
          [orgId, layer.rows[0]!.id],
        )
      }
    }
  })

  afterAll(async () => {
    if (pool !== undefined) {
      await clear()
      await pool.end()
    }
  })

  const due = async () =>
    (await dueChecks(pool, 1000)).filter((t) => orgs.includes(t.orgId)).map((t) => t.layerId)

  const fail = (layerId: string, org: number) => deferCheck(pool, orgs[org]!, layerId, 'v2')

  it('takes one layer per organization, and moves past one that could not run', async () => {
    const first = await due()
    expect(first).toHaveLength(2)
    const [one, two, three] = layers as [string, string, string]
    const stuck = first.find((id) => id === one || id === two) as string

    await fail(stuck, 0)
    const second = await due()
    expect(second.sort()).toEqual([stuck === one ? two : one, three].sort())

    await fail(one, 0)
    await fail(two, 0)
    await fail(three, 1)
    expect(await due()).toEqual([])
  })

  it('tries again once the wait is over', async () => {
    await pool.query(
      `UPDATE layers SET reindex_state = jsonb_set(reindex_state, '{check_attempted_at}',
              to_jsonb(now() - interval '2 hours'))
        WHERE org_id = ANY ($1)`,
      [orgs],
    )
    expect(await due()).toHaveLength(2)
  })
})
