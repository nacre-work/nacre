/**
 * Retention: the tables that only ever grew.
 *
 * Both were documented as swept and neither was. `refresh_tokens` carries a
 * comment in migration `0009` on the index built to make the sweep cheap;
 * `audit_events` has `NACRE_AUDIT_RETENTION_DAYS`, validated at startup since
 * the day it was added and read by nothing. A configuration variable that
 * changes nothing is worse than an absent feature: the operator who set it
 * believes retention is enforced.
 *
 * They fail independently. An audit prune that raises — a retention below the
 * floor, a missing grant on a database migrated by hand — must not stop token
 * expiry, and the reverse holds too. Nothing downstream waits on either, so a
 * pass that half worked is a pass that did half the work and said so.
 *
 * Decided proposals on the administrative MCP go at the access log's horizon,
 * because the log is where their record lives: a proposal kept past the events
 * that describe it would be a second, longer retention nobody configured.
 * Migration 0041.
 *
 * OAuth clients nobody approved go after a week unseen — registration is open,
 * so without this the table grew at whatever rate anybody cared to post.
 * Migration 0044.
 */

export interface PrunePorts {
  /** Refresh tokens past `expires_at`. Returns how many rows went. */
  tokens(limit: number): Promise<number>
  /**
   * Audit events past the retention horizon, through the definer function.
   * Separate from `tokens` because it can legitimately be refused — see
   * `pruneAuditEvents` — and a refusal is the operator's to see.
   */
  audit(retentionDays: number, limit: number): Promise<number>
  /** Decided proposals past the same horizon, through `prune_admin_proposals`. */
  proposals(retentionDays: number, limit: number): Promise<number>
  /** Registered clients with no consent and no authorization, unseen for a week. */
  clients(limit: number): Promise<number>
  onError(what: 'tokens' | 'audit' | 'proposals' | 'clients', error: unknown): void
}

export interface PruneResult {
  readonly tokens: number
  readonly audit: number
  readonly proposals: number
  readonly clients: number
  readonly failed: number
}

/** Batches per pass: two million rows an hour, and a pass that still ends. */
export const PRUNE_ROUNDS = 1000

/** Again while a batch comes back full, or a backlog grows faster than it goes. */
async function drain(once: () => Promise<number>, batch: number): Promise<number> {
  let total = 0
  for (let round = 0; round < PRUNE_ROUNDS; round++) {
    const removed = await once()
    total += removed
    if (removed < batch) break
  }
  return total
}

export async function pruneOnce(
  ports: PrunePorts,
  batch: number,
  retentionDays: number,
): Promise<PruneResult> {
  if (batch < 1) throw new Error('batch must be at least 1')

  let tokens = 0
  let audit = 0
  let proposals = 0
  let clients = 0
  let failed = 0

  try {
    tokens = await drain(() => ports.tokens(batch), batch)
  } catch (error) {
    failed++
    ports.onError('tokens', error)
  }

  try {
    audit = await drain(() => ports.audit(retentionDays, batch), batch)
  } catch (error) {
    failed++
    ports.onError('audit', error)
  }

  try {
    proposals = await drain(() => ports.proposals(retentionDays, batch), batch)
  } catch (error) {
    failed++
    ports.onError('proposals', error)
  }

  try {
    clients = await drain(() => ports.clients(batch), batch)
  } catch (error) {
    failed++
    ports.onError('clients', error)
  }

  return { tokens, audit, proposals, clients, failed }
}
