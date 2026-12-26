import { createPool } from '@nacre.work/core'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { Login } from '../login.js'

/**
 * A no-slug login (or password reset) opens one scoped transaction per
 * organization until it has seen two matches or run out of organizations —
 * and an email the caller chooses to match no account never produces a
 * second match, so the cost of *that* request grows with how many tenants
 * the installation has. `MAX_UNSCOPED_ORG_SCAN` is what bounds it.
 *
 * Real, because the property under test is how many times `pool.connect`
 * is actually called — a count a stub would have to be told, which is
 * exactly the thing being measured here.
 */

const url = process.env.NACRE_PG_URL
if (!url && process.env.CI) {
  throw new Error('NACRE_PG_URL is not set and CI is; the organization-scan bound would go untested.')
}
const when = url ? describe : describe.skip

const SECRET = new TextEncoder().encode('s'.repeat(32))
const ISSUER = 'https://scan.test'
const AUDIENCE = 'scan'

// A small bound of its own, and a few organizations past it. The bound used to
// be the real one, which took more than five hundred organizations in the shared
// database and failed other files' no-slug sign-ins while they existed.
const BOUND = 3
const TOTAL_ORGS = BOUND + 3

let pool: Pool
let login: Login
let connects: number

when('the no-slug login path bounds how many organizations it scans', () => {
  beforeAll(async () => {
    pool = createPool({ connectionString: url as string })

    // Fixed slugs rather than random ones, and `ON CONFLICT (slug) DO
    // NOTHING`: this file is a live test against a shared database that
    // nothing here ever deletes rows from (the convention every other live
    // test file follows), so a fresh random slug on every run would keep
    // adding TOTAL_ORGS more organizations forever. A fixed set is created
    // once and reused.
    const values: string[] = []
    const params: string[] = []
    for (let i = 0; i < TOTAL_ORGS; i++) {
      const slug = `login-scan-fixed-${String(i)}`
      const base = params.length
      values.push(`($${String(base + 1)}, $${String(base + 2)}, $${String(base + 3)})`)
      params.push(slug, slug, `org_${slug}`)
    }
    await pool.query(
      `INSERT INTO organizations (slug, name, vector_collection) VALUES ${values.join(',')}
       ON CONFLICT (slug) DO NOTHING`,
      params,
    )

    const original = pool.connect.bind(pool) as () => ReturnType<Pool['connect']>
    pool.connect = (() => {
      connects++
      return original()
    }) as Pool['connect']

    login = new Login({
      pool,
      key: SECRET,
      issuer: ISSUER,
      audience: AUDIENCE,
      accessTokenTtl: 900,
      refreshTokenTtl: 3600,
      role: 'nacre_app',
      maxUnscopedOrgScan: BOUND,
    })
  })

  afterAll(async () => {
    await pool?.end()
  })

  it('opens no more than the bound of scoped connections for a non-matching email', async () => {
    connects = 0
    const outcome = await login.login({ email: 'nobody-matches-anything@login-scan.test', password: 'x' })
    expect(outcome).toBeUndefined()

    // One connection reads `organizations` itself (allOrgIds), and at most
    // BOUND more — one per organization scanned — however
    // many organizations actually exist. Before this fix, a non-matching
    // email opened one connection per organization unconditionally: with
    // TOTAL_ORGS organizations beyond the bound, that would be well past
    // this number.
    expect(connects).toBe(BOUND + 1)
  })

  it('takes as many for an address in two organizations as for one in none', async () => {
    // Stopping at the second match would make the time taken say that the
    // address is held more than once.
    const email = 'twice@login-scan.test'
    // Its own pool: `pool.connect` is wrapped to count, and `pool.query` goes
    // through it.
    const seed = createPool({ connectionString: url as string })
    try {
      await seed.query(
        `INSERT INTO users (org_id, email, role)
         SELECT id, $1, 'member' FROM organizations WHERE slug LIKE 'login-scan-fixed-%'
         ON CONFLICT (org_id, email) DO NOTHING`,
        [email],
      )
    } finally {
      await seed.end()
    }
    connects = 0
    expect(await login.login({ email: 'nobody@login-scan.test', password: 'x' })).toBeUndefined()
    const none = connects
    connects = 0
    expect(await login.login({ email, password: 'x' })).toBeUndefined()
    expect(connects).toBe(none)
  })
})
