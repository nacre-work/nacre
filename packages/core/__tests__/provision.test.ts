import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createPool } from '../db/client.js'
import { organizationSlugError, provisionInPostgres, provisionOrganization } from '../provision.js'
import { vectorName } from '../vector/query.js'

/**
 * Provisioning an organization.
 *
 * Idempotency is the property under test and the one that regresses without
 * anyone noticing, because a second run of something non-idempotent usually
 * still exits zero — it just leaves two organizations, or two providers, and
 * the failure surfaces days later as a search that returns nothing.
 *
 * A half-finished first install is the normal case rather than the unlucky one:
 * the collection created and the process killed before the workspace, a
 * connection dropped mid-run, an operator who is not sure whether it worked and
 * runs it again. All of those have to converge.
 */

const url = process.env.NACRE_PG_URL
if (!url && process.env.CI) {
  throw new Error('NACRE_PG_URL is not set and CI is; the init path would go untested.')
}
const when = url ? describe : describe.skip

const PROVIDER = { endpoint: 'http://embedder.test', model: 'bge-m3', dimensions: 8 }
const options = {
  slug: 'inittest',
  name: 'Init Test',
  email: 'admin@inittest.test',
  workspace: 'default',
}

// Stand-ins for a stored scrypt record. Sixteen characters at least — the
// schema refuses a shorter one, which is a floor against a column that got a
// truncated value rather than a hash.
const STORED_FIRST = 'scrypt$n=16384$first-run-hash'
const STORED_SECOND = 'scrypt$n=16384$second-run-hash'
const STORED_LATER = 'scrypt$n=16384$later-run-hash'

let pool: Pool

when('provisionInPostgres', () => {
  beforeAll(async () => {
    pool = createPool({ connectionString: url as string })
    // Start from nothing, so "created" means created.
    const c = await pool.connect()
    try {
      await c.query(`DELETE FROM organizations WHERE slug = $1`, [options.slug])
    } finally {
      c.release()
    }
  })

  afterAll(async () => {
    await pool?.end()
  })

  it('creates the organization, the admin, a provider and a workspace', async () => {
    const result = await provisionInPostgres(pool, options, PROVIDER, 'org_inittest')

    expect(result.created).toBe(true)
    expect(result.orgId).toBeTruthy()
    expect(result.userId).toBeTruthy()
    expect(result.workspaceId).toBeTruthy()
  })

  it('a second run changes nothing and says so', async () => {
    const first = await provisionInPostgres(pool, options, PROVIDER, 'org_inittest')
    const second = await provisionInPostgres(pool, options, PROVIDER, 'org_inittest')

    expect(second.created).toBe(false)
    expect(second.orgId).toBe(first.orgId)
    expect(second.userId).toBe(first.userId)
    expect(second.workspaceId).toBe(first.workspaceId)

    const c = await pool.connect()
    try {
      const { rows } = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM organizations WHERE slug = $1`,
        [options.slug],
      )
      expect(rows[0]?.n).toBe('1')
    } finally {
      c.release()
    }
  })

  it('says whether it set the password, and a second run says it did not', async () => {
    // The caller has a plaintext in hand on every run and only sometimes owns
    // it. Printing one the database did not accept is the most damaging thing
    // this command can say: an operator writes it down, discards the one that
    // works, and finds out an hour later when the token expires.
    const first = await provisionInPostgres(pool, { ...options, passwordHash: STORED_FIRST }, PROVIDER, 'org_inittest')
    expect(first.passwordSet).toBe(true)

    const second = await provisionInPostgres(pool, { ...options, passwordHash: STORED_SECOND }, PROVIDER, 'org_inittest')
    expect(second.passwordSet).toBe(false)

    // And the stored hash is still the first one. The report and the row have
    // to agree — a truthful `false` over a password that was quietly reset
    // would be the same bug wearing the other mask.
    const c = await pool.connect()
    try {
      await c.query('SELECT set_config($1, $2, false)', ['app.current_org', second.orgId])
      const { rows } = await c.query<{ password_hash: string }>(
        `SELECT password_hash FROM users WHERE id = $1`,
        [second.userId],
      )
      expect(rows[0]?.password_hash).toBe(STORED_FIRST)
    } finally {
      c.release()
    }
  })

  it('sets a password on an administrator who had none, rather than never', async () => {
    // The other half of the same COALESCE. An organization created before
    // passwords existed, or by a run that passed none, must still be able to
    // get one — otherwise "it is not printed again" becomes "there is no way
    // to have one".
    // Its own organization, because the tests above share one and this needs an
    // administrator who has never had a password and is alone in theirs.
    const fresh = { ...options, slug: 'inittest-nopassword', email: 'nopassword@inittest.test' }
    await pool.query('DELETE FROM organizations WHERE slug = $1', [fresh.slug])

    const none = await provisionInPostgres(pool, fresh, PROVIDER, 'org_inittest_nopassword')
    expect(none.passwordSet).toBe(false)

    const set = await provisionInPostgres(
      pool,
      { ...fresh, passwordHash: STORED_LATER },
      PROVIDER,
      'org_inittest_nopassword',
    )
    expect(set.passwordSet).toBe(true)
  })

  it('the admin is an org_admin, or nothing that follows can grant anything', async () => {
    const { orgId, userId } = await provisionInPostgres(pool, options, PROVIDER, 'org_inittest')

    const c = await pool.connect()
    try {
      await c.query('SELECT set_config($1, $2, false)', ['app.current_org', orgId])
      const { rows } = await c.query<{ role: string }>(`SELECT role FROM users WHERE id = $1`, [userId])
      // A member here would leave the installation with no way to issue the
      // first grant — every scope check would deny, and the only route back
      // would be SQL by hand, which is the thing this command exists to remove.
      expect(rows[0]?.role).toBe('org_admin')
    } finally {
      c.release()
    }
  })

  it('the workspace it reports is real and belongs to the organization', async () => {
    const { orgId, workspaceId } = await provisionInPostgres(pool, options, PROVIDER, 'org_inittest')

    const c = await pool.connect()
    try {
      await c.query('SELECT set_config($1, $2, false)', ['app.current_org', orgId])
      const { rows } = await c.query<{ org_id: string }>(
        `SELECT org_id FROM workspaces WHERE id = $1`,
        [workspaceId],
      )
      // It is printed for the operator to paste into the next command. A
      // workspace id that does not resolve makes the whole page fail at step
      // one, with a 404 that reads as a permission problem.
      expect(rows[0]?.org_id).toBe(orgId)
    } finally {
      c.release()
    }
  })
})

when('provisionOrganization', () => {
  let pool2: Pool
  const slugs = ['provfirst', 'provsecond']

  beforeAll(async () => {
    pool2 = createPool({ connectionString: url as string })
    const c = await pool2.connect()
    try {
      for (const slug of slugs) await c.query(`DELETE FROM organizations WHERE slug = $1`, [slug])
      // Deliberately nothing else. An earlier version cleared every
      // unreferenced NULL-`org_id` provider to get a known starting state, and
      // that is another suite's fixture: the installation default is global, so
      // a test that deletes one is a test that reaches into every other. These
      // cases assert the invariant against whatever provider was resolved
      // rather than against a particular one, which is what makes the reach
      // unnecessary.
    } finally {
      c.release()
    }
  })

  afterAll(async () => {
    await pool2?.end()
  })

  /**
   * The collection's slot is named after the provider the organization got,
   * never after the one the caller asked for.
   *
   * These differ the moment an installation default already exists and the
   * configuration has moved since — a second tenant created after somebody
   * changed `NACRE_DEFAULT_EMBEDDING_MODEL`. The failure is completely silent:
   * the collection is created, the organization looks finished, and the worker
   * writes to a named vector the collection does not have, so every document
   * fails forever while the API answers `queued`.
   *
   * Checked against a real PostgreSQL and a real Qdrant before this test was
   * written, by provisioning two organizations either side of a model change.
   */
  it('names the collection slot after the provider that was resolved', async () => {
    const asked: string[] = []
    const vectors = {
      ensureCollection: async (slug: string, vector: string, size: number) => {
        asked.push(`${slug}:${vector}:${String(size)}`)
        return `org_${slug}`
      },
    }
    const slot = (r: { provider: { model: string; dimensions: number } }) =>
      vectorName(r.provider.model, r.provider.dimensions)

    // Two organizations asking for two different models. Deliberately not
    // asserted against a particular starting state: the installation default is
    // global, so a suite sharing this database cannot arrange for there to be
    // none, and a test that needed one would pass or fail on run order.
    const first = { endpoint: 'http://embedder.test', model: 'bge-m3', dimensions: 8 }
    const second = { endpoint: 'http://embedder.test', model: 'nothing-else-uses-this', dimensions: 16 }

    const a = await provisionOrganization(
      pool2,
      vectors,
      { slug: slugs[0] as string, name: 'First', email: 'a@prov.test', workspace: 'default' },
      first,
    )
    const b = await provisionOrganization(
      pool2,
      vectors,
      { slug: slugs[1] as string, name: 'Second', email: 'b@prov.test', workspace: 'default' },
      second,
    )

    // Created once and reused, which is what a NULL-`org_id` row is for. So the
    // second organization does not get the model its request named.
    expect(b.provider).toEqual(a.provider)
    expect(b.provider.model).not.toBe(second.model)

    // The invariant. Whatever was resolved, that is what the slot is called —
    // built from the *request* instead, this collection would carry a slot no
    // layer will ever write to, every document would fail in the worker
    // forever, and the API would answer `queued`. Reproduced exactly that way
    // against a real PostgreSQL and a real Qdrant before this was written.
    expect(asked[0]).toBe(`${slugs[0] as string}:${slot(a)}:${String(a.provider.dimensions)}`)
    expect(asked[1]).toBe(`${slugs[1] as string}:${slot(b)}:${String(b.provider.dimensions)}`)
    expect(asked[1]).not.toContain(vectorName(second.model, second.dimensions))
  })

  /**
   * Qdrant collection names are not prefix-free: `org_` + a slug with `-`
   * mapped to `_` is also exactly the name a *reindex copy target* derives
   * for a different organization on the right model. `ensureCollection`
   * adopts an existing collection unconditionally, so a new organization
   * provisioned onto a name a reindex elsewhere already claimed would have
   * its first search run against a stranger's vectors. Simulated here
   * directly — a dummy row already holding the name this slug would derive
   * — rather than by actually reindexing a second organization onto it,
   * since the collision is in the *name*, not in how it was produced.
   */
  it('refuses to provision onto a collection name another organization already owns', async () => {
    const claimedSlug = 'provclaimed'
    const victim = 'provvictim'
    const c = await pool2.connect()
    try {
      await c.query(`DELETE FROM organizations WHERE slug = ANY($1)`, [[claimedSlug, victim]])
      await c.query(
        `INSERT INTO organizations (slug, name, vector_collection) VALUES ($1, $2, $3)`,
        [victim, victim, `org_${claimedSlug}`],
      )
    } finally {
      c.release()
    }

    let called = false
    const vectors = {
      ensureCollection: async () => {
        called = true
        return `org_${claimedSlug}`
      },
    }

    // Two defenses, and either may be the one that actually fires first:
    // `organizations_vector_collection_key` (migration 0045) refuses the
    // INSERT itself, before provisionOrganization's own
    // `assertCollectionUnclaimed` check ever runs — whichever it is, the
    // property under test is the same, and is checked below rather than by
    // naming one message: this call must reject, and the Qdrant call that
    // would adopt the other organization's collection must never happen.
    await expect(
      provisionOrganization(
        pool2,
        vectors,
        { slug: claimedSlug, name: 'Claimed', email: 'claimed@prov.test', workspace: 'default' },
        { endpoint: 'http://embedder.test', model: 'bge-m3', dimensions: 8 },
      ),
    ).rejects.toThrow(/already has it as vector_collection|duplicate key|unique constraint/i)

    expect(called).toBe(false)
  })

  it('writes the collection it reports into organizations.vector_collection', async () => {
    // Read by every write and every search. A tenant whose row disagrees with
    // the collection that exists is a tenant whose every search fails.
    const c = await pool2.connect()
    try {
      const { rows } = await c.query<{ slug: string; vector_collection: string }>(
        `SELECT slug, vector_collection FROM organizations WHERE slug = ANY($1)`,
        [slugs],
      )
      expect(rows).toHaveLength(2)
      for (const row of rows) expect(row.vector_collection).toBe(`org_${row.slug}`)
    } finally {
      c.release()
    }
  })
})

describe('organizationSlugError', () => {
  it('refuses what would not survive being a collection name', () => {
    for (const bad of ['Acme', 'a', 'has space', 'has/slash', '-leading', 'trailing-', 'x'.repeat(41), 'a_b']) {
      expect(organizationSlugError(bad), bad).toBeDefined()
    }
    for (const good of ['ac', 'acme', 'acme-corp', 'a1-b2', 'x'.repeat(40)]) {
      expect(organizationSlugError(good), good).toBeUndefined()
    }
  })

  it('refuses uppercase, which citext and collectionName disagree about', () => {
    // `organizations.slug` is citext, so `ACME` and `acme` are one row. But
    // `collectionName` is case-sensitive, so they are two collection names.
    // Provisioning `ACME` over an existing `acme` would find the row, report it
    // as already existing, leave `vector_collection` pointing at `org_acme`,
    // and create a second empty `org_ACME` that nothing ever reads.
    expect(organizationSlugError('ACME')).toBeDefined()
    expect(organizationSlugError('acme')).toBeUndefined()
  })
})

when('provisionOrganization refuses a slug before touching anything', () => {
  it('does not write a row or ask for a collection', async () => {
    const pool3 = createPool({ connectionString: url as string })
    let asked = 0
    const vectors = {
      ensureCollection: async () => {
        asked += 1
        return 'never'
      },
    }
    try {
      await expect(
        provisionOrganization(
          pool3,
          vectors,
          { slug: 'Not A Slug', name: 'x', email: 'x@y.test', workspace: 'default' },
          { endpoint: 'http://embedder.test', model: 'bge-m3', dimensions: 8 },
        ),
      ).rejects.toThrow(/organization slug/)
      expect(asked).toBe(0)

      const c = await pool3.connect()
      try {
        const { rows } = await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM organizations WHERE slug = $1`,
          ['Not A Slug'],
        )
        expect(rows[0]?.n).toBe('0')
      } finally {
        c.release()
      }
    } finally {
      await pool3.end()
    }
  })
})
