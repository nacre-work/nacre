import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Pool } from 'pg'

import { createPool } from '@nacre.work/core'

import { PostgresSkills } from '../skills.js'
import type { AuthContext } from '../auth.js'

/**
 * A page of skill history is up to two hundred versions of a megabyte each, and
 * the listings only count and name the files. So no body leaves the database
 * for them.
 */

const url = process.env.NACRE_PG_URL
if (!url && process.env.CI) throw new Error('NACRE_PG_URL is not set and CI is; the listings would go untested.')
const when = url ? describe : describe.skip

const ORG = randomUUID()
const WS = randomUUID()
const LAYER = randomUUID()
const PROVIDER = randomUUID()
const BODY = 'A-BODY-THE-LISTING-MUST-NOT-LOAD'

when('the skill listings', () => {
  let pool: Pool
  let returned: unknown[] = []
  let skills: PostgresSkills
  const admin: AuthContext = { orgId: ORG, principal: { type: 'user', id: randomUUID() }, role: 'org_admin' }
  const level = { kind: 'layer' as const, layerId: LAYER }

  beforeAll(async () => {
    pool = createPool({ connectionString: url as string, max: 4 })
    const slug = `skilllist-${ORG.slice(0, 8)}`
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
    const watched = {
      connect: async () => {
        const client = await pool.connect()
        return new Proxy(client, {
          get(target, key) {
            if (key === 'query') {
              return async (...args: unknown[]) => {
                const result = await (target.query as (...a: unknown[]) => Promise<{ rows: unknown[] }>)(...args)
                returned.push(result.rows)
                return result
              }
            }
            const value = Reflect.get(target, key) as unknown
            return typeof value === 'function' ? (value as () => unknown).bind(target) : value
          },
        })
      },
    } as unknown as Pool
    skills = new PostgresSkills(watched)
    const written = await skills.write(
      admin,
      level,
      { 'SKILL.md': `---\nname: n\ndescription: d\n---\n${BODY}\n`, 'reference/a.md': BODY },
      0,
      'rest',
    )
    expect(written.kind).toBe('written')
  })

  afterAll(async () => {
    await pool.query('DELETE FROM organizations WHERE id = $1', [ORG])
    await pool.end()
  })

  it('count and name the files without reading them', async () => {
    returned = []
    const history = await skills.versions(admin, level, { limit: 200, after: undefined })
    const listing = await skills.list(admin, { limit: 200, after: undefined })
    expect(history?.items.map((v) => v.fileCount)).toEqual([2])
    expect([...(listing.layers.items[0]?.paths ?? [])].sort()).toEqual(['SKILL.md', 'reference/a.md'])
    expect(JSON.stringify(returned)).not.toContain(BODY)
  })
})
