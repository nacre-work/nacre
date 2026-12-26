import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'

/**
 * What the journal is allowed to say about a query.
 *
 * `docs/audit.md` is normative and says two things here. Neither was true:
 *
 *   > **Never:** document contents, chunk text, and — with
 *   > `NACRE_AUDIT_QUERY_TEXT=false`, the default — full query text. A query
 *   > hash is stored instead.
 *
 * There was no hash. The `detail` written for a search carried a count and
 * nothing about the query at all, so the promise that a hash is "enough to
 * investigate an incident" was a promise about a field that did not exist —
 * and `NACRE_AUDIT_QUERY_TEXT` was validated at startup and read by nothing,
 * so the deployments that had decided otherwise got the same nothing.
 *
 * ─── why the hash is unconditional and the text is not ───
 *
 * The hash answers the question an investigation actually asks — *did this
 * agent run this query, and how often* — by comparing hashes, and it cannot
 * leak what was searched for. The text answers a different question, is a
 * decision with a compliance owner, and is the reason the flag exists.
 *
 * One function so the two surfaces cannot disagree. A search over MCP and the
 * same search over REST must leave the same record; that they did not is what
 * `nacre_acl_denials_total` and the rate limiter both had to be fixed for.
 */
export interface QueryAudit {
  /** `sha256:` and hex, the same shape as `documents.content_hash`. */
  readonly query_hash: string
  /** Present only where a deployment set `NACRE_AUDIT_QUERY_TEXT`. */
  readonly query?: string
}

/**
 * Bounded, because the journal is not a place to put an unbounded caller
 * string. A query longer than this is truncated in the record and still hashed
 * whole — the hash is of what was asked, not of what was stored, or two records
 * of the same long query would not match each other.
 */
export const MAX_AUDITED_QUERY = 1024

export function queryAudit(query: string, includeText: boolean): QueryAudit {
  const hash = `sha256:${createHash('sha256').update(query, 'utf8').digest('hex')}`
  if (!includeText) return { query_hash: hash }
  return {
    query_hash: hash,
    query: query.length > MAX_AUDITED_QUERY ? `${query.slice(0, MAX_AUDITED_QUERY)}…` : query,
  }
}

/**
 * Which connection a request came through, for every audit row it writes.
 *
 * `audit_events.client` has been in the schema since 0001 and nothing ever
 * wrote it. `AuditEvent` had no field for it and fifty-nine call sites build
 * one, so an access log of a delegated request said *who* — the person — and
 * never *through what*: an approval made by an application could not be told
 * apart from one the person made in the console, which is the question
 * `docs/upgrading.md` had to answer for 0.31.1 with "look at the Connections
 * screen instead".
 *
 * A scope rather than a field at every call site, because the fact is about the
 * request and not about any one event in it. A surface enters the scope once
 * per request, sets the connection after authentication, and every write inside
 * it carries the value — a call site added next year included, which is the
 * property fifty-nine edits would not have had.
 *
 * Mutable inside the scope deliberately: the scope has to exist before
 * authentication runs, so that a refusal written during authentication is in
 * one too, and the connection is known only after it.
 */
const auditScope = new AsyncLocalStorage<{ client?: string | undefined }>()

/** Run one request inside its own audit scope. */
export function inAuditScope<T>(run: () => T): T {
  return auditScope.run({}, run)
}

/** Record the connection the current request came through. A no-op outside a scope. */
export function setAuditClient(client: string | undefined): void {
  const store = auditScope.getStore()
  if (store !== undefined) store.client = client
}

/** The connection the current request came through, if the surface set one. */
export function auditClient(): string | undefined {
  return auditScope.getStore()?.client
}

/**
 * What the `client` column records for a delegated request: the connection,
 * by id, which the Connections screen and `GET /v1/oauth/connections` name.
 * A connection id rather than the client's self-reported name, because the
 * name is whatever the application registered and the id is what can be
 * revoked.
 */
export function connectionClient(connectionId: string): string {
  return `connection:${connectionId}`
}

/** The longest string an event records. Above `MAX_AUDITED_QUERY`, on purpose. */
export const MAX_AUDIT_STRING = 2048
/** The longest list, and the most one `target` or `detail` may weigh. */
export const MAX_AUDIT_LIST = 1000
export const MAX_AUDIT_JSON = 64 * 1024

const MAX_AUDIT_DEPTH = 8

/**
 * A caller's text as the journal may hold it.
 *
 * Cut, and made storable: `jsonb` refuses `U+0000` and a lone surrogate, so
 * either one in a layer name turned the `deny` it should have recorded into a
 * failed write and no record at all.
 */
export function auditText(value: string, limit: number = MAX_AUDIT_STRING): string {
  const cut = value.length > limit ? `${value.slice(0, limit)}…` : value
  // In `u` mode a paired surrogate is one code point, so this matches lone ones.
  return cut.replace(/\p{Surrogate}/gu, '\uFFFD').replaceAll('\u0000', '\uFFFD')
}

function bounded(value: unknown, text: number, list: number, depth: number): unknown {
  if (typeof value === 'string') return auditText(value, text)
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Date) return value
  if (depth >= MAX_AUDIT_DEPTH) return '…'
  if (Array.isArray(value)) return value.slice(0, list).map((v) => bounded(v, text, list, depth + 1))
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, list)
      .map(([k, v]) => [auditText(k, text), bounded(v, text, list, depth + 1)]),
  )
}

function boundedRecord(record: Record<string, unknown>): Record<string, unknown> {
  const first = bounded(record, MAX_AUDIT_STRING, MAX_AUDIT_LIST, 0) as Record<string, unknown>
  if (JSON.stringify(first).length <= MAX_AUDIT_JSON) return first
  const second = bounded(record, 128, 100, 0) as Record<string, unknown>
  return JSON.stringify(second).length <= MAX_AUDIT_JSON ? second : { truncated: true }
}

/**
 * What the writers store of an event.
 *
 * The table is append-only and shared by every organization, and half of what
 * an event names is the caller's own text — a layer that does not exist, a
 * document id that is not one, the path of a request that failed. Bounded here,
 * in the writers, rather than at each of the call sites that build one.
 */
export function boundAuditEvent<
  E extends {
    readonly actor: string
    readonly action: string
    readonly requestId: string
    readonly detail: Record<string, unknown>
    readonly target?: Record<string, unknown>
  },
>(event: E): E {
  return {
    ...event,
    actor: auditText(event.actor, 256),
    action: auditText(event.action, 256),
    requestId: auditText(event.requestId, 256),
    detail: boundedRecord(event.detail),
    ...(event.target === undefined ? {} : { target: boundedRecord(event.target) }),
  }
}
