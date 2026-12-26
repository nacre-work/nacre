import { createPool, type Mailer, type Message } from '@nacre.work/core'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { evaluateAlertRules, sendNotifications } from '../notify.js'

/**
 * The alert pass crosses every organization, so what one of them puts in a row
 * must not stop it for the others. Against a real PostgreSQL, where the
 * outbox's own CHECKs are.
 */

const url = process.env.NACRE_PG_URL
if (!url && process.env.CI) {
  throw new Error('NACRE_PG_URL is not set and CI is; the alert pass would go untested.')
}

const when = url ? describe : describe.skip
const SLUGS = ['notify-noisy', 'notify-quiet']

when('the notification passes', () => {
  let pool: Pool
  let noisy: { org: string; admin: string }
  let quiet: { org: string; admin: string }

  const clear = async () => {
    await pool.query('DELETE FROM organizations WHERE slug = ANY ($1)', [SLUGS])
    await pool.query("DELETE FROM oauth_clients WHERE client_id = 'notify-client'")
  }

  const one = async (sql: string, values: unknown[]) =>
    (await pool.query<{ id: string }>(`${sql} RETURNING id`, values)).rows[0]!.id

  const organization = async (slug: string) => {
    const org = await one('INSERT INTO organizations (slug, name, vector_collection) VALUES ($1, $2, $3)', [slug, slug, slug])
    const admin = await one("INSERT INTO users (org_id, email, role) VALUES ($1, $2, 'org_admin')", [org, `admin@${slug}.test`])
    return { org, admin }
  }

  const rule = (org: string, admin: string, age: string) =>
    one(
      `INSERT INTO alert_rules (org_id, kind, threshold, window_minutes, to_org_admins, created_by, checked_until)
       VALUES ($1, 'denial_spike', 1, 60, true, $2, now() - $3::interval)`,
      [org, admin, age],
    )

  const queued = (org: string) =>
    pool
      .query<{ subject: string; body: string }>('SELECT subject, body FROM notifications WHERE org_id = $1', [org])
      .then((r) => r.rows)

  beforeAll(async () => {
    pool = createPool({ connectionString: url as string })
    await clear()
    noisy = await organization(SLUGS[0]!)
    quiet = await organization(SLUGS[1]!)
  })

  afterAll(async () => {
    if (pool !== undefined) {
      await clear()
      await pool.end()
    }
  })

  it('writes an alert naming an account whose name carries control characters', async () => {
    const account = await one(
      'INSERT INTO service_accounts (org_id, name, key_hash, key_prefix) VALUES ($1, $2, $3, $4)',
      [noisy.org, 'ci\nbot\u0085', 'x'.repeat(32), 'nacre_sk_x'],
    )
    await pool.query(
      `INSERT INTO audit_events (org_id, actor_type, actor_id, actor_label, action, surface, target, result)
       VALUES ($1, 'service_account', $2, 'x', 'search', 'api', '{}', 'deny')`,
      [noisy.org, account],
    )
    await rule(noisy.org, noisy.admin, '2 hours')

    await evaluateAlertRules(pool)

    const [alert] = await queued(noisy.org)
    expect(alert?.subject).toBe('ci bot was denied repeatedly')
    expect(alert?.body).toContain('- ci bot: denied 1 times')
  })

  it('takes another organization’s rule ahead of one’s held at its hourly bound', async () => {
    await pool.query(
      `INSERT INTO notifications (org_id, to_org_admins, subject, body, source, rule_id, status, finished_at)
       SELECT $1, true, 's', 'b', 'rule', (SELECT id FROM alert_rules WHERE org_id = $1 LIMIT 1), 'sent', now()
         FROM generate_series(1, 30)`,
      [noisy.org],
    )
    for (let i = 0; i < 101; i++) await rule(noisy.org, noisy.admin, '3 days')
    const mine = await rule(quiet.org, quiet.admin, '1 hour')

    await evaluateAlertRules(pool)

    const { rows } = await pool.query<{ moved: boolean }>(
      "SELECT checked_until > now() - interval '5 minutes' AS moved FROM alert_rules WHERE id = $1",
      [mine],
    )
    expect(rows[0]?.moved).toBe(true)
  })

  it('addresses a bounded number, drops a revoked connection, and keeps the relay out of the log', async () => {
    await pool.query('DELETE FROM notifications WHERE org_id = ANY ($1)', [[noisy.org, quiet.org]])
    await pool.query(
      `INSERT INTO users (org_id, email, role)
       SELECT $1, 'a' || g || '@notify-quiet.test', 'org_admin' FROM generate_series(1, 60) g`,
      [quiet.org],
    )
    await pool.query(
      "INSERT INTO oauth_clients (client_id, client_name, redirect_uris) VALUES ('notify-client', 'App', '{https://a.test/cb}')",
    )
    const consent = await one(
      `INSERT INTO oauth_consents (org_id, client_id, approved_by, acts_as, surface, revoked_at)
       VALUES ($1, 'notify-client', $2, 'user', 'admin', now())`,
      [quiet.org, quiet.admin],
    )
    const revoked = await one(
      `INSERT INTO notifications (org_id, to_org_admins, subject, body, source, sent_by, consent_id)
       VALUES ($1, true, 'from a revoked connection', 'b', 'agent', $2, $3)`,
      [quiet.org, quiet.admin, consent],
    )
    await rule(quiet.org, quiet.admin, '1 hour')
    const many = await one(
      `INSERT INTO notifications (org_id, to_org_admins, subject, body, source, rule_id)
       VALUES ($1, true, 'to every administrator', 'b', 'rule', (SELECT id FROM alert_rules WHERE org_id = $1 LIMIT 1))`,
      [quiet.org],
    )

    const sent: Message[] = []
    const mailer: Mailer = {
      send: async (m) => {
        if (m.to === 'a1@notify-quiet.test') {
          throw Object.assign(new Error('connect ECONNREFUSED relay.internal:25'), { code: 'ECONNECTION' })
        }
        sent.push(m)
      },
    }
    await sendNotifications(pool, mailer, 'https://nacre.test', 100)

    const { rows } = await pool.query<{ id: string; status: string }>(
      'SELECT id, status FROM notifications WHERE org_id = $1',
      [quiet.org],
    )
    expect(rows.find((r) => r.id === revoked)?.status).toBe('dropped')
    expect(sent.filter((m) => m.subject.includes('every administrator'))).toHaveLength(49)

    const log = await pool.query<{ error: string }>(
      "SELECT detail->>'error' AS error FROM audit_events WHERE org_id = $1 AND target->>'notification' = $2",
      [quiet.org, many],
    )
    expect(log.rows[0]?.error).toBe('the mail relay did not accept it (ECONNECTION)')
  })
})
