import { randomBytes, scryptSync } from 'node:crypto'

import {
  createPool,
  hashPassword,
  provisionInPostgres,
  registerSignInGate,
  resetExtensionsForTests,
  totpCode,
  totpStep,
  withLoadingModuleForTests,
} from '@nacre.work/core'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { PostgresAccounts } from '../accounts.js'
import { authenticate, type AuthContext } from '../auth.js'
import { Login } from '../login.js'
import { PostgresOAuthAuthorizations, PostgresOAuthConsents, PostgresOAuthRefreshTokens } from '../oauth-store.js'
import { PostgresUsers } from '../principals.js'
import { PasswordRecovery } from '../recovery.js'
import { SecondFactors } from '../second-factor.js'
import { PostgresServiceAccounts, PostgresServiceKeys } from '../service-keys.js'

/**
 * What ends a session, a connection or a credential — against a real
 * PostgreSQL, because every case is about which rows one transaction touches
 * and what a concurrent one can see of it.
 */

const url = process.env.NACRE_PG_URL
if (!url && process.env.CI) {
  throw new Error('NACRE_PG_URL is not set and CI is; ending sessions would go untested.')
}

const PASSWORD = 'a properly long password here'
const SECRET = new TextEncoder().encode('s'.repeat(32))
const CLIENT = 'sessions-live-client'
const REDIRECT = 'https://client.example/callback'
const SLUG = 'sessions-live'

let pool: Pool
let login: Login
let factors: SecondFactors
let orgId: string
let adminId: string
let agentId: string
let n = 0
/** One instant for every code, so none straddles a thirty-second step. */
const at = new Date()

const later = () => new Date(Date.now() + 600_000)
const token = () => randomBytes(24).toString('base64url')

const when = url ? describe : describe.skip

when('ending sessions, connections and keys', () => {
  const consents = () => new PostgresOAuthConsents(pool)
  const codes = () => new PostgresOAuthAuthorizations(pool)
  const refresh = () => new PostgresOAuthRefreshTokens(pool)

  const context = (id: string, role: 'member' | 'org_admin' = 'member'): AuthContext => ({
    orgId,
    principal: { type: 'user', id },
    role,
  })

  async function person(role: 'member' | 'org_admin' = 'member'): Promise<{ id: string; email: string }> {
    const email = `p${++n}-${Date.now()}@sessions.test`
    const { rows } = await pool.query<{ id: string }>(
      'INSERT INTO users (org_id, email, role, password_hash) VALUES ($1,$2,$3,$4) RETURNING id',
      [orgId, email, role, await hashPassword(PASSWORD)],
    )
    return { id: rows[0]!.id, email }
  }

  const signIn = async (email: string) => {
    const outcome = await login.login({ email, password: PASSWORD, organization: SLUG })
    if (outcome?.kind !== 'tokens') throw new Error(`expected a session, got ${String(outcome?.kind)}`)
    return outcome.tokens
  }

  /** A person's delegation and, beside it, a connection acting as a service account. */
  async function connections(userId: string) {
    const auth = context(userId)
    const own = await consents().record(auth, CLIENT, { actsAs: 'user', userId })
    const agent = await consents().record(auth, CLIENT, { actsAs: 'service_account', serviceAccountId: agentId })
    const ownToken = token()
    const agentToken = token()
    await refresh().issue(orgId, own, ownToken, undefined, later())
    await refresh().issue(orgId, agent, agentToken, undefined, later())
    const code = token()
    await codes().approve(auth, {
      code,
      orgId,
      clientId: CLIENT,
      subject: { actsAs: 'user', userId },
      codeChallenge: 'c'.repeat(43),
      redirectUri: REDIRECT,
      consentId: own,
      expiresAt: later(),
    })
    return { own, agent, ownToken, agentToken, code }
  }

  const live = async (consentId: string): Promise<boolean> =>
    (await pool.query('SELECT 1 FROM oauth_consents WHERE id = $1 AND revoked_at IS NULL', [consentId])).rows
      .length === 1

  async function expectDelegationEnded(c: Awaited<ReturnType<typeof connections>>): Promise<void> {
    expect(await live(c.own)).toBe(false)
    expect(await refresh().rotate(c.ownToken, { token: token(), expiresAt: later() })).toBeUndefined()
    expect(await codes().redeem(c.code)).toBeUndefined()
    // The organization's agent is not the person, and stays.
    expect(await live(c.agent)).toBe(true)
    expect(await refresh().rotate(c.agentToken, { token: token(), expiresAt: later() })).toBeDefined()
  }

  beforeAll(async () => {
    pool = createPool({ connectionString: url as string })
    await pool.query('DELETE FROM organizations WHERE slug = $1', [SLUG])
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO organizations (slug, name, vector_collection) VALUES ($1::text,$1::text,'org_' || $1::text) RETURNING id`,
      [SLUG],
    )
    orgId = rows[0]!.id
    await pool.query(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris)
       VALUES ($1,'A client',$2) ON CONFLICT (client_id) DO NOTHING`,
      [CLIENT, [REDIRECT]],
    )
    adminId = (await person('org_admin')).id
    const agent = await new PostgresServiceAccounts(pool).create(context(adminId, 'org_admin'), 'agent')
    agentId = agent!.account.id
    factors = new SecondFactors({
      pool,
      key: randomBytes(32),
      issuer: 'api.example.test',
      now: () => at,
      relyingParty: { id: 'localhost', name: 'Nacre', origins: ['http://localhost:8099'] },
    })
    login = new Login({
      pool,
      key: SECRET,
      issuer: 'https://api.nacre.test',
      audience: 'nacre',
      accessTokenTtl: 900,
      refreshTokenTtl: 86_400,
      secondFactors: factors,
    })
  })

  beforeEach(() => resetExtensionsForTests())

  afterAll(async () => {
    resetExtensionsForTests()
    await pool?.end()
  })

  it('a password change disconnects what acts as the person', async () => {
    const who = await person()
    const c = await connections(who.id)
    const changed = await login.changePassword(orgId, who.id, PASSWORD, 'another long password')
    expect(typeof changed).toBe('object')
    await expectDelegationEnded(c)
    const { rows } = await pool.query(
      `SELECT 1 FROM audit_events WHERE org_id = $1 AND action = 'oauth.revoke' AND target ->> 'connection_id' = $2`,
      [orgId, c.own],
    )
    expect(rows).toHaveLength(1)
  })

  it('an administrator’s reset does the same', async () => {
    const who = await person()
    const c = await connections(who.id)
    await new PostgresUsers(pool).resetPassword(context(adminId, 'org_admin'), who.id)
    await expectDelegationEnded(c)
  })

  it('and so does a recovery link, which leaves no token behind', async () => {
    const who = await person()
    const c = await connections(who.id)
    let link = ''
    const recovery = new PasswordRecovery({
      pool,
      consoleBase: 'https://nacre.test',
      mailer: {
        send: async (message) => {
          link ||= message.text
        },
      },
    })
    await recovery.request(who.email)
    await expect.poll(() => link).not.toBe('')
    const secret = /[0-9a-f-]{36}\.[A-Za-z0-9_-]+/.exec(link)![0]
    expect(await recovery.redeem(secret, 'another long password')).toBe('reset')
    await expectDelegationEnded(c)
  })

  it('asking for a second recovery link keeps one row', async () => {
    const who = await person()
    let sent = 0
    const recovery = new PasswordRecovery({
      pool,
      consoleBase: 'https://nacre.test',
      mailer: { send: async () => void (sent += 1) },
    })
    await recovery.request(who.email)
    await recovery.request(who.email)
    await expect.poll(() => sent).toBe(2)
    const { rows } = await pool.query('SELECT 1 FROM password_reset_tokens WHERE user_id = $1', [who.id])
    expect(rows).toHaveLength(1)
  })

  it('a session does not come back when a disabled account is enabled', async () => {
    const who = await person()
    const session = await signIn(who.email)
    const users = new PostgresUsers(pool)
    await users.update(context(adminId, 'org_admin'), who.id, { disabled: true })
    await users.update(context(adminId, 'org_admin'), who.id, { disabled: false })
    expect(await login.refresh(session.refreshToken)).toBeUndefined()
  })

  it('a user’s token stops with the account and follows its role', async () => {
    const who = await person('org_admin')
    const session = await signIn(who.email)
    const present = () =>
      authenticate(
        `Bearer ${session.accessToken}`,
        { key: SECRET, issuer: 'https://api.nacre.test', audience: 'nacre', accounts: new PostgresAccounts(pool) },
        '/v1/layers',
        'r',
      )
    expect(await present()).toMatchObject({ role: 'org_admin' })
    await pool.query("UPDATE users SET role = 'member' WHERE id = $1", [who.id])
    expect(await present()).toMatchObject({ role: 'member' })
    await pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [who.id])
    expect(await present()).toMatchObject({ status: 401 })
  })

  async function enrolmentChallenge(email: string): Promise<string> {
    withLoadingModuleForTests('policy', () =>
      registerSignInGate({ name: 'policy', check: async () => ({ kind: 'enrol', reason: 'enrol first' }) }),
    )
    const outcome = await login.login({ email, password: PASSWORD, organization: SLUG })
    resetExtensionsForTests()
    return (outcome as { challenge: string }).challenge
  }

  async function enrolTotp(userId: string, label: string): Promise<string> {
    const begun = await factors.begin(orgId, userId, label)
    await factors.confirm(orgId, userId, begun!.id, totpCode(begun!.secret, totpStep(at)))
    return begun!.id
  }

  it('an enrolment challenge is spent by the first factor it buys', async () => {
    const who = await person()
    const challenge = await enrolmentChallenge(who.email)
    expect(await login.readEnrolmentChallenge(challenge)).toBeDefined()
    await enrolTotp(who.id, 'Phone')
    expect(await login.readEnrolmentChallenge(challenge)).toBeUndefined()
  })

  it('and by a password changed since it was handed out', async () => {
    const who = await person()
    const challenge = await enrolmentChallenge(who.email)
    await new PostgresUsers(pool).resetPassword(context(adminId, 'org_admin'), who.id)
    expect(await login.readEnrolmentChallenge(challenge)).toBeUndefined()
  })

  it('confirming a factor discards enrolments begun before it', async () => {
    const who = await person()
    const early = await factors.begin(orgId, who.id, 'Planted')
    await enrolTotp(who.id, 'Phone')
    expect(
      await factors.confirm(orgId, who.id, early!.id, totpCode(early!.secret, totpStep(at))),
    ).toBeUndefined()
  })

  it('pending enrolments and challenges stay bounded', async () => {
    const who = await person()
    for (let i = 0; i < 9; i += 1) {
      await factors.begin(orgId, who.id, `label ${i}`)
      await factors.beginWebAuthnRegistration(orgId, who.id)
    }
    const count = async (table: string) =>
      (await pool.query(`SELECT 1 FROM ${table} WHERE user_id = $1`, [who.id])).rows.length
    expect(await count('user_second_factors')).toBe(5)
    expect(await count('webauthn_challenges')).toBe(5)
  })

  it('a rotation in flight does not survive a password change', async () => {
    const who = await person()
    const session = await signIn(who.email)
    // The gate is consulted inside the rotation's transaction, which makes it
    // the place to hold one open while the password changes beside it.
    let entered!: () => void
    let release!: () => void
    const inside = new Promise<void>((resolve) => (entered = resolve))
    const held = new Promise<void>((resolve) => (release = resolve))
    withLoadingModuleForTests('pause', () =>
      registerSignInGate({
        name: 'pause',
        check: async ({ path }) => {
          if (path === 'refresh') {
            entered()
            await held
          }
          return { kind: 'admit' }
        },
      }),
    )
    const rotating = login.refresh(session.refreshToken)
    await inside
    const changing = login.changePassword(orgId, who.id, PASSWORD, 'another long password')
    // Long enough for the change to reach whatever it is going to wait on.
    await new Promise((resolve) => setTimeout(resolve, 1500))
    release()
    const rotated = await rotating
    await changing
    resetExtensionsForTests()
    if (rotated?.kind !== 'tokens') return
    expect(await login.refresh(rotated.tokens.refreshToken)).toBeUndefined()
  })

  it('a password change does not overwrite a reset that landed during it', async () => {
    const who = await person()
    const other = await hashPassword('set by the administrator')
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('UPDATE users SET password_hash = $2 WHERE id = $1', [who.id, other])
      const changing = login.changePassword(orgId, who.id, PASSWORD, 'another long password')
      await new Promise((resolve) => setTimeout(resolve, 1500))
      await client.query('COMMIT')
      expect(await changing).toBe('wrong-password')
    } finally {
      client.release()
    }
    const { rows } = await pool.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [who.id])
    expect(rows[0]!.password_hash).toBe(other)
  })

  it('nothing is issued for a connection that was ended', async () => {
    const who = await person()
    const c = await connections(who.id)
    await pool.query('UPDATE oauth_consents SET revoked_at = now() WHERE id = $1', [c.own])
    // The code was never consumed — a consent approved a moment after the end.
    expect(await codes().redeem(c.code)).toBeUndefined()
    expect(await refresh().issue(orgId, c.own, token(), undefined, later())).toBeUndefined()
  })

  it('ending a connection spends its codes', async () => {
    const who = await person()
    const c = await connections(who.id)
    await consents().revoke(context(who.id), c.own)
    const { rows } = await pool.query(
      'SELECT 1 FROM oauth_authorizations WHERE consent_id = $1 AND consumed_at IS NULL',
      [c.own],
    )
    expect(rows).toHaveLength(0)
  })

  it('a replay racing an exchange leaves no token of the family alive', async () => {
    const who = await person()
    const c = await connections(who.id)
    const second = token()
    await refresh().rotate(c.ownToken, { token: second, expiresAt: later() })
    // The exchange of `second` is held between its spend and the write of its
    // successor, which is when the replay of the first token arrives.
    await pool.query(
      `CREATE OR REPLACE FUNCTION sessions_live_slow() RETURNS trigger LANGUAGE plpgsql
         AS 'BEGIN PERFORM pg_sleep(1.5); RETURN NEW; END'`,
    )
    await pool.query(
      `CREATE TRIGGER sessions_live_slow BEFORE INSERT ON oauth_refresh_tokens
         FOR EACH ROW WHEN (NEW.consent_id = '${c.own}') EXECUTE FUNCTION sessions_live_slow()`,
    )
    const third = token()
    try {
      const exchanging = refresh().rotate(second, { token: third, expiresAt: later() })
      await new Promise((resolve) => setTimeout(resolve, 400))
      await refresh().rotate(c.ownToken, { token: token(), expiresAt: later() })
      await exchanging
    } finally {
      await pool.query('DROP TRIGGER sessions_live_slow ON oauth_refresh_tokens')
      await pool.query('DROP FUNCTION sessions_live_slow')
    }
    const { rows } = await pool.query('SELECT 1 FROM oauth_refresh_tokens WHERE consent_id = $1', [c.own])
    expect(rows).toHaveLength(0)
  })

  it('a token is not spent unless its successor is written', async () => {
    const who = await person()
    const c = await connections(who.id)
    // A successor that cannot be stored: its hash is already taken.
    await expect(refresh().rotate(c.ownToken, { token: c.agentToken, expiresAt: later() })).rejects.toThrow()
    expect(await refresh().rotate(c.ownToken, { token: token(), expiresAt: later() })).toBeDefined()
  })

  it('the keys of a deleted organization are refused', async () => {
    const created = await new PostgresServiceAccounts(pool).create(context(adminId, 'org_admin'), `k${Date.now()}`)
    const keys = new PostgresServiceKeys(pool)
    expect(await keys.resolve(created!.key)).toBeDefined()
    await pool.query('UPDATE organizations SET deleted_at = now() WHERE id = $1', [orgId])
    try {
      expect(await keys.resolve(created!.key)).toBeUndefined()
      expect(await keys.active(orgId, created!.account.id)).toBe(false)
    } finally {
      await pool.query('UPDATE organizations SET deleted_at = NULL WHERE id = $1', [orgId])
    }
  })

  const provider = { endpoint: 'http://embed.test', model: 'm', dimensions: 8 }

  it('provisioning over an existing organization appoints nobody new', async () => {
    const intruder = `intruder-${Date.now()}@sessions.test`
    await expect(
      provisionInPostgres(
        pool,
        { slug: SLUG, name: SLUG, email: intruder, passwordHash: 'x' } as never,
        provider as never,
        `org_${SLUG}`,
      ),
    ).rejects.toThrow(/not one of its administrators/)
    const { rows } = await pool.query('SELECT 1 FROM users WHERE email = $1', [intruder])
    expect(rows).toHaveLength(0)
  })

  it('a re-run sets no password in an organization other people are in', async () => {
    const who = await person('org_admin')
    await pool.query('UPDATE users SET password_hash = NULL WHERE id = $1', [who.id])
    await provisionInPostgres(
      pool,
      { slug: SLUG, name: SLUG, email: who.email, workspace: 'main', passwordHash: 'planted' } as never,
      provider as never,
      `org_${SLUG}`,
    )
    const { rows } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [who.id])
    expect(rows[0]).toEqual({ password_hash: null })
  })

  it('a rehash at sign-in does not overwrite a password set meanwhile', async () => {
    const who = await person()
    // A record at a lower cost, which a successful sign-in rewrites.
    const salt = randomBytes(32)
    const cheap = scryptSync(PASSWORD, salt, 64, { N: 16_384, r: 8, p: 1 })
    await pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [
      who.id,
      `scrypt$16384$8$1$${salt.toString('base64url')}$${cheap.toString('base64url')}`,
    ])
    const other = await hashPassword('set by the administrator')
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('UPDATE users SET password_hash = $2 WHERE id = $1', [who.id, other])
      const signingIn = login.login({ email: who.email, password: PASSWORD, organization: SLUG })
      await new Promise((resolve) => setTimeout(resolve, 2000))
      await client.query('COMMIT')
      await signingIn
    } finally {
      client.release()
    }
    const { rows } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [who.id])
    expect(rows[0]).toEqual({ password_hash: other })
  })

  it('refuses a claimed collection before the organization exists', async () => {
    // The name a reindex in flight is copying into, which no column holds yet.
    const { rows: layers } = await pool.query<{ id: string }>(
      `WITH w AS (INSERT INTO workspaces (org_id, slug, name) VALUES ($1,'w','w')
                  ON CONFLICT (org_id, slug) DO UPDATE SET name = 'w' RETURNING id),
            p AS (INSERT INTO embedding_providers (org_id, name, endpoint, model, dimensions)
                  VALUES ($1,'p','http://embed.test','m',8)
                  ON CONFLICT DO NOTHING RETURNING id)
       INSERT INTO layers (org_id, workspace_id, slug, name, provider_id, vector_name, reindex_state)
       SELECT $1, w.id, 'l', 'l', p.id, 'v',
              '{"status":"running","phase":"copying","shadow_vector":"next"}'::jsonb FROM w, p RETURNING id`,
      [orgId],
    )
    expect(layers).toHaveLength(1)
    await expect(
      provisionInPostgres(
        pool,
        { slug: 'sessions-live-thief', name: 'thief', email: 'a@sessions.test', passwordHash: 'x' } as never,
        provider as never,
        `org_${SLUG}_next`,
      ),
    ).rejects.toThrow(/copying/)
    const { rows } = await pool.query("SELECT 1 FROM organizations WHERE slug = 'sessions-live-thief'")
    expect(rows).toHaveLength(0)
  })
})
