import {
  authProviders,
  logger,
  type OrgRole,
  type Permission,
  type Principal,
  type ResolvedPrincipal,
} from '@nacre.work/core'
import { jwtVerify, type JWTPayload, type KeyObject } from 'jose'

import { forbidden, unauthorized, type Problem } from './errors.js'
import type { CeilingValue } from './skill-ceiling.js'

export interface AuthContext {
  /** From the token. Never from anywhere else. */
  readonly orgId: string
  readonly principal: Principal
  readonly role: OrgRole
  /**
   * Present when an application is acting for the person in `principal`.
   *
   * The principal is the **user**, not the delegation, and that is the whole
   * design: `resolve` runs on them unchanged, so a delegation reaches exactly
   * what its user reaches and there is no second grant set to intersect. See
   * docs/authz.md, "Delegated authority".
   *
   * `layers` is the narrowing the person chose at consent, if any. `undefined`
   * means no narrowing — never "narrowed to nothing", which is a different
   * state and is deliberately not expressible.
   */
  readonly delegation?: {
    readonly id: string
    /**
     * Present, and `admin`, only on a request to the administrative MCP: the
     * connection is for that resource, and authentication refused it anywhere
     * else. Absent everywhere a token reaches the API or `/mcp`.
     */
    readonly surface?: 'admin'
    /**
     * The narrowing, and each layer's own ceiling where the person set one.
     *
     * `undefined` means no narrowing — never "narrowed to nothing", which is a
     * different state and is deliberately not expressible. A layer with no
     * `permissions` of its own inherits the connection's, which is what every
     * narrowing written before per-layer ceilings meant and still means.
     */
    readonly layers?: readonly {
      readonly id: string
      readonly permissions?: readonly CeilingValue[]
    }[]
    /**
     * The permissions this token may exercise. Absent means no ceiling.
     *
     * A set rather than a level, because rule 6 makes permissions unordered —
     * `{write}` alone is an ingest pipeline that cannot read back what it
     * wrote. See docs/authz.md, "The permission ceiling".
     *
     * It may also hold `skill`, which is not a permission and which
     * `skill-ceiling.ts` alone reads: `resolve` is handed this set with it
     * stripped, so it confers nothing on any other path.
     */
    readonly permissions?: readonly CeilingValue[]
  }
}

/**
 * The one read docs/authz.md puts before `resolve` on a delegated request.
 *
 * Separate from everything else the auth path touches because it is the only
 * lookup here that exists to be *immediate*: it answers "may this authority
 * still be exercised", and the answer changes when an administrator acts.
 */
export interface Accounts {
  /** The account's role now, or `undefined` where it may not act at all. */
  standing(orgId: string, userId: string): Promise<{ readonly role: OrgRole } | undefined>
}

export interface Delegations {
  /**
   * The delegation, or `undefined` when it must not be exercised.
   *
   * One answer for a missing row, a revoked connection, a disabled user and a
   * `platform_admin`, on the same rule every other credential failure follows:
   * which of them applies is not something a caller is told.
   */
  resolve(
    orgId: string,
    id: string,
  ): Promise<
    | {
        userId: string
        role: OrgRole
        /** Which resource the connection is for. See `VerifyOptions.surface`. */
        surface?: 'default' | 'admin'
        /** The narrowing, each layer carrying its own ceiling where one was set. */
        layers?: readonly { readonly id: string; readonly permissions?: readonly CeilingValue[] }[]
        permissions?: readonly CeilingValue[]
      }
    | undefined
  >
}

export interface VerifyOptions {
  /** The current key. Everything issued from now on is signed with this one. */
  readonly key: KeyObject | Uint8Array
  /**
   * Accepted on verification, never used to sign.
   *
   * This is the whole of a rotation with no outage. There is one signing key
   * and no `kid`, so changing it used to invalidate every outstanding access
   * token at the same instant — and the SDK does not refresh on a 401, so that
   * reached applications as errors rather than as a pause. Carrying the
   * previous key here for one access-token lifetime makes the change invisible:
   * tokens already out keep verifying until they expire, and every token issued
   * after the restart is signed with the new one.
   *
   * Deliberately one extra key and not a list. A list invites the question of
   * which one signs, and it puts an unbounded number of HMAC verifications on
   * the path every invalid token takes. Two is the number a rotation needs.
   */
  readonly alsoAccept?: readonly (KeyObject | Uint8Array)[]
  /**
   * The one algorithm this deployment accepts, passed to `jwtVerify` rather
   * than taken from the token's header.
   *
   * A verifier that trusts the header's `alg` is the classic JWT mistake, and
   * the mixed case is where it bites: with an Ed25519 public key configured, a
   * token claiming `HS256` invites the library to treat those public bytes as
   * an HMAC secret — and the public key is published at
   * `/.well-known/jwks.json`. `jose` refuses that shape on its own, and pinning
   * says so here rather than relying on it continuing to.
   *
   * Optional so a caller constructing this by hand cannot be broken by the
   * field appearing; absent means HS256, which is what every such caller means.
   */
  readonly algorithms?: readonly string[]
  readonly issuer: string
  readonly audience: string
  /**
   * Resolves a service account key, when one is presented.
   *
   * Injected rather than imported so this module keeps no database of its own:
   * the JWT path is pure and stays that way, and a surface with no service
   * accounts simply does not pass this.
   */
  readonly serviceKeys?: {
    resolve(key: string): Promise<AuthContext | undefined>
    /**
     * Whether a service account is still unrevoked, by id. For an authority
     * stored and used later — an upload ticket — where there is no key to
     * resolve again. Absent means that question cannot be asked, and a stored
     * service-account authority is then refused rather than trusted.
     */
    active?(orgId: string, id: string): Promise<boolean>
  }
  /**
   * Consulted only for a token carrying a `del` claim.
   *
   * Optional so a deployment that has never issued a delegation pays nothing —
   * but a token *claiming* one where this is absent is refused rather than
   * accepted as its user. Invariant 3: a check that cannot run denies.
   */
  readonly delegations?: Delegations
  /**
   * The account behind a user's own token, read on every request.
   *
   * A JWT says what was true when it was signed. Without this read a disabled
   * account kept its authority until the token expired, and an administrator
   * demoted or disabled could use that window to enable themselves again, or
   * mint a service key that outlives it. Where it is wired, the role is the
   * database's and not the claim's. `undefined` is no such account, a disabled
   * one, or one in a deleted organization — one refusal.
   */
  readonly accounts?: Accounts
  /**
   * `admin` on the administrative MCP's verifier, and absent everywhere else.
   *
   * docs/mcp-admin.md makes `/mcp/admin` a resource of its own, and the token
   * audience is the first half of that: the API and `/mcp` compare it exactly,
   * so a token minted for `${audience}/admin` is refused by both without a
   * line here. This is the second half, and it is about what the audience
   * cannot see:
   *
   * - **People only.** A service account key carries no audience at all, and
   *   an identity provider's assertion is verified by a module rather than
   *   against this one, so on this surface neither is tried — a key that
   *   worked here would be an agent administering the organization.
   * - **The connection agrees.** A delegated token names its connection, and
   *   the connection says which resource it is for. They are compared rather
   *   than one trusted, in both directions: an administrative connection is
   *   refused on every other surface too.
   * - **An organization administrator, now.** The role comes from the row on
   *   every request, so a person demoted since consent loses this surface on
   *   their next call rather than when the token expires.
   */
  readonly surface?: 'admin'
}

/**
 * Whether this request may exercise a permission at all.
 *
 * The delegation's ceiling, and `true` for everything that is not one. It is
 * consulted by `contextFor` on the way into `resolve`, which is where it does
 * the work for documents; this is for the handful of places that ask about a
 * verb without building a plan.
 */
export function delegationPermits(auth: AuthContext, permission: Permission): boolean {
  const ceiling = auth.delegation?.permissions
  return ceiling === undefined || ceiling.includes(permission)
}

/**
 * Whether this request administers the organization.
 *
 * Two facts, deliberately kept as two. `role` is what the *principal* is and
 * decides what they reach — an `org_admin` holds admin on every scope with no
 * grants at all, by rule 3. The ceiling is what this *token* may exercise, and
 * a delegation restricted to `{read}` must not mint a service account key even
 * though its person could.
 *
 * Rewriting the role to `member` instead would be the same check in one place
 * and would be wrong: `member` reaches only what grants give, so an `org_admin`
 * with a read-only delegation would stop reading the organization they came to
 * delegate. So the role stays, and every handler that gated on
 * `auth.role === 'org_admin'` asks this.
 *
 * `scripts/check-admin-gate.mjs` is what keeps that true — a rule that has to
 * hold in nine handlers, with nothing that knows nine, is the defect this
 * repository keeps re-deriving.
 */
export function administers(auth: AuthContext): boolean {
  // And never a narrowed delegation. Administering the organization — people,
  // groups, agents, providers — happens inside no layer, so a token a person
  // restricted to layer L that could mint an `org_admin` and read back its
  // generated password would leave the narrowing in one request. T44.
  return auth.role === 'org_admin' && delegationPermits(auth, 'admin') && auth.delegation?.layers === undefined
}

/**
 * Whether this request administers *tenants* — the multi-tenancy module's role.
 *
 * No ceiling question: `platform_admin` is never delegable, refused at consent
 * and again at validation, so a request carrying this role is never a
 * delegation. Stated as its own function anyway, because the alternative is a
 * raw comparison and the check refuses those.
 */
export function administersTenants(auth: AuthContext): boolean {
  return auth.role === 'platform_admin'
}

/**
 * Whether a layer is inside this request's delegation, if it has one.
 *
 * `true` for everything that is not a delegation, because there is no narrowing
 * to be outside of — a plain token, a service account key and an SSO assertion
 * all reach whatever `resolve` says they reach.
 *
 * The **search** path does not go through this: there the narrowing is a `must`
 * on `layer_id` inside the index traversal, which is what invariant 2 requires
 * and what a per-result check would break. This is for the paths that already
 * hold one row and one layer id — a document fetched by id, an ingest naming
 * its target — where the same restriction has to hold and there is no traversal
 * to put it inside of.
 */
export function withinDelegation(
  auth: AuthContext,
  layerId: string,
  permission: Permission,
): boolean {
  const admitted = delegatedLayers(auth, permission)
  return admitted === undefined || admitted.includes(layerId)
}

/**
 * The layers this delegation admits for one permission, or `undefined` for no
 * narrowing at all.
 *
 * The permission argument is the whole of per-layer ceilings: a narrowing used
 * to be one set of layer ids and is now one set *per permission*, because
 * "read the handbook, write to scratch" is what a person means and a single set
 * cannot say it.
 *
 * Required rather than optional, so every existing call site is a compile error
 * until it says which permission it is asking about. That is the check here —
 * the rule has to hold in five places and nothing else knows five.
 *
 * An empty result is a real answer and not the same as `undefined`: it means
 * the narrowing exists and no layer in it admits this permission, which every
 * caller turns into the same nothing an unreachable object gets.
 */
export function delegatedLayers(
  auth: AuthContext,
  permission: Permission,
): readonly string[] | undefined {
  const narrowing = auth.delegation?.layers
  if (narrowing === undefined) return undefined
  return narrowing
    .filter((l) => l.permissions === undefined || l.permissions.includes(permission))
    .map((l) => l.id)
}

/**
 * Fields a request body, path, or query string may never carry.
 *
 * Rule 1 is a precondition, not a validation step: the organization comes from
 * the token, so a request that names one is not a request with a bad field —
 * it is an attempt to act as another tenant, and it is journaled as one.
 *
 * `organization` and `tenant` are here because the next person to add a field
 * will not call it `org_id`.
 */
const FORBIDDEN_KEYS = ['org_id', 'orgId', 'organization', 'organization_id', 'tenant', 'tenant_id']

/**
 * Walked with a stack of its own and one parent link per object, and the path
 * is assembled only for a key that is actually refused. The recursive version
 * copied the whole path for every entry, so the cost was depth times breadth:
 * a megabyte nested a few thousand deep held the event loop, which every
 * organization shares, before the request had been counted against anything —
 * and one nested past the call stack was a `500`.
 */
export function findTenantOverride(value: unknown): string | undefined {
  interface Frame {
    readonly value: object
    readonly key: string
    readonly parent: Frame | undefined
  }
  if (value === null || typeof value !== 'object') return undefined

  const pending: Frame[] = [{ value, key: '', parent: undefined }]
  for (let frame = pending.pop(); frame !== undefined; frame = pending.pop()) {
    const object = frame.value as Record<string, unknown>
    // Nested as well as top-level, because a body that cannot say org_id at the
    // top will say it one level down.
    for (const key in object) {
      if (FORBIDDEN_KEYS.includes(key)) {
        const path = [key]
        for (let at = frame; at.parent !== undefined; at = at.parent) path.unshift(at.key)
        return path.join('.')
      }
      const nested = object[key]
      if (nested !== null && typeof nested === 'object') pending.push({ value: nested, key, parent: frame })
    }
  }
  return undefined
}

/**
 * T2. A body, path, or header naming an organization is refused with 403.
 *
 * 403 rather than 404 is deliberate and is the one place the wording matters in
 * the other direction: the caller is authenticated, the refusal is about the
 * *operation*, and no object's existence is revealed by saying so.
 */
export function rejectTenantOverride(
  body: unknown,
  query: URLSearchParams,
  headers: Record<string, string | string[] | undefined>,
  instance: string,
  requestId: string,
): Problem | undefined {
  const inBody = findTenantOverride(body)
  if (inBody !== undefined) {
    // The path is the caller's own text, and it is journaled: cut, keeping the
    // end, which is where the refused field is.
    const named = inBody.length > 200 ? `…${inBody.slice(-200)}` : inBody
    return forbidden(instance, requestId, `The organization comes from the token. Remove '${named}'.`)
  }

  for (const key of FORBIDDEN_KEYS) {
    if (query.has(key)) {
      return forbidden(instance, requestId, `The organization comes from the token. Remove '${key}'.`)
    }
    if (headers[`x-${key.replace(/_/g, '-')}`] !== undefined) {
      return forbidden(instance, requestId, 'The organization comes from the token.')
    }
  }

  return undefined
}

interface NacreClaims extends JWTPayload {
  readonly org?: unknown
  readonly principal_type?: unknown
  readonly role?: unknown
  /**
   * The connection an application is acting through, when it acts for a person.
   *
   * The permitted set is deliberately **not** in here. A token carrying one
   * would keep answering with the access its holder had at consent, and every
   * revocation would wait for it to expire — which is the one way to get
   * delegation wrong. What is in the token is an id; the authority is
   * recomputed from `grants` on every request, like everyone else's.
   */
  readonly del?: unknown
}

const ROLES: readonly OrgRole[] = ['platform_admin', 'org_admin', 'member']
const PRINCIPAL_TYPES = ['user', 'group', 'service_account'] as const

/**
 * Why a 401 happened, in the log and never in the response.
 *
 * The response stays one status, one title and one sentence for every reason —
 * that is invariant 4's argument applied to credentials, and nothing here
 * weakens it. What it left, though, was a refusal nobody can diagnose: no audit
 * event, no distinguishable message, and a metric that counts what was
 * presented rather than why it failed. An operator whose agent stopped working
 * has, today, exactly one observable: a 401. That is the wrong amount of
 * information for the person who runs the server, and it is the reason a
 * report of this kind takes a conversation instead of a `grep`.
 *
 * The line goes to the server's own log with the `request_id` the caller was
 * given, so the two can be put together deliberately by somebody who can read
 * both — and nowhere else.
 */
type Refusal =
  | 'no_bearer'
  | 'service_keys_unavailable'
  | 'service_key_rejected'
  | 'unverifiable'
  | 'claims_incomplete'
  | 'delegation_claim_malformed'
  | 'delegations_unavailable'
  | 'account_unavailable'
  | 'delegation_unresolved'
  | 'delegation_subject_mismatch'
  | 'delegation_surface_mismatch'
  | 'admin_surface_agent'
  | 'admin_surface_not_delegated'
  | 'admin_surface_not_admin'

/**
 * The reasons an anonymous caller can produce at will, and which are therefore
 * logged at `debug`.
 *
 * A scanner sending garbage to `/v1/*` would otherwise write a line per
 * request at the default level, and a log that floods is one that gets turned
 * off — taking the useful lines with it. Everything **not** in this set is
 * reachable only by presenting a token this deployment signed, so it says
 * something about the deployment's own state rather than about the internet,
 * and it is worth a line where an operator will see it.
 */
const NOISY: ReadonlySet<Refusal> = new Set<Refusal>(['no_bearer', 'unverifiable'])

/**
 * Verify a bearer token into an AuthContext.
 *
 * Every failure path returns 401 with the same shape. Distinguishing "expired"
 * from "wrong audience" from "unknown issuer" in the response tells an attacker
 * which of their guesses was closest.
 */
/**
 * A stored authority, asked again at the moment it is used.
 *
 * An upload ticket carries the `AuthContext` it was minted under and is
 * redeemed up to five minutes later with no credential at all. The write is
 * resolved again on arrival — a grant revoked in between refuses it — but the
 * *authority* was not: a connection revoked, its person disabled, or a service
 * account revoked inside those five minutes still queued a document as if
 * nothing had happened. Revoking is what somebody does when they stop trusting
 * an application, and it is meant to be immediate everywhere; this is the one
 * door where it was not.
 *
 * So the two authorities that can be revoked are asked again, through the same
 * ports `authenticate` asks: a delegation's row — which also brings back its
 * current role, narrowing and ceiling, since any of them may have changed — and
 * a service account's. A person's own session is what it was when the ticket
 * was minted, exactly as the session itself is until it expires. Either
 * question unanswerable is a refusal (invariant 3).
 */
export async function stillActing(
  auth: AuthContext,
  verify: Pick<VerifyOptions, 'delegations' | 'serviceKeys'>,
): Promise<AuthContext | undefined> {
  if (auth.delegation !== undefined) {
    if (verify.delegations === undefined) return undefined
    const row = await verify.delegations.resolve(auth.orgId, auth.delegation.id)
    if (row === undefined || row.userId !== auth.principal.id) return undefined
    // A ticket is minted on the ordinary surface; a connection that is for
    // the administrative one now is not the connection that minted it.
    if ((row.surface ?? 'default') !== (auth.delegation.surface ?? 'default')) return undefined
    return {
      orgId: auth.orgId,
      principal: auth.principal,
      role: row.role,
      delegation: {
        id: auth.delegation.id,
        ...(auth.delegation.surface === undefined ? {} : { surface: auth.delegation.surface }),
        ...(row.layers === undefined ? {} : { layers: row.layers }),
        ...(row.permissions === undefined ? {} : { permissions: row.permissions }),
      },
    }
  }
  if (auth.principal.type === 'service_account') {
    const active = verify.serviceKeys?.active
    if (active === undefined) return undefined
    return (await active(auth.orgId, auth.principal.id)) ? auth : undefined
  }
  return auth
}

export async function authenticate(
  authorization: string | undefined,
  options: VerifyOptions,
  instance: string,
  requestId: string,
): Promise<AuthContext | Problem> {
  /**
   * One 401 out, one line in the log.
   *
   * `detail` is passed through unchanged, so the two callers that say
   * something other than "the token is not valid" keep saying it and every
   * other refusal stays byte-identical to its neighbours.
   *
   * `fields` carries ids and never the credential. A token is a bearer secret
   * and a log is a place secrets get copied out of; the same rule the rest of
   * this repository applies to document text applies here with more force.
   */
  const refuse = (
    reason: Refusal,
    detail: string,
    fields?: Record<string, unknown>,
  ): Problem => {
    const line = { reason, instance, request_id: requestId, ...fields }
    if (NOISY.has(reason)) logger.debug('authentication refused', line)
    else logger.info('authentication refused', line)
    return unauthorized(instance, requestId, detail)
  }

  const bearer = authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined
  if (bearer === undefined) {
    return refuse('no_bearer', 'A bearer token is required.')
  }

  // A service account key is opaque and has nothing to verify locally, so it
  // takes a different route — but only the route differs. It fails into the
  // same 401 with the same wording as every JWT failure below, because
  // "revoked key" and "wrong audience" and "expired" must be one answer.
  if (bearer.startsWith('nacre_sk_')) {
    // People only on the administrative surface. Refused before the key is
    // looked up, so this surface never touches the agent key table at all.
    if (options.surface === 'admin') return refuse('admin_surface_agent', 'The token is not valid.')
    if (options.serviceKeys === undefined) {
      // A `nacre_sk_` key presented to a process wired without the port that
      // resolves one. Every agent key 401s here and the response cannot say so
      // — this is the shape that made the MCP transport refuse every key while
      // REST and STDIO accepted the same one.
      return refuse('service_keys_unavailable', 'The token is not valid.')
    }
    const resolved = await options.serviceKeys.resolve(bearer)
    return resolved ?? refuse('service_key_rejected', 'The token is not valid.')
  }

  // The current key first, then whatever a rotation left behind. Every one of
  // them fails into the same 401 with the same wording: which key a token was
  // signed with is not something a caller is told, and neither is whether one
  // of them is a key on its way out.
  let claims: NacreClaims | undefined
  for (const key of [options.key, ...(options.alsoAccept ?? [])]) {
    try {
      const verified = await jwtVerify<NacreClaims>(bearer, key, {
        algorithms: [...(options.algorithms ?? ['HS256'])],
        issuer: options.issuer,
        audience: options.audience,
      })
      claims = verified.payload
      break
    } catch {
      // Next key, or out of the loop into the single refusal below.
    }
  }
  if (claims === undefined) {
    // Nothing a provider recognises is a connection to the administrative
    // surface: that takes this installation's own consent, by a person.
    if (options.surface === 'admin') return refuse('unverifiable', 'The token is not valid.')
    // A credential type this build does not understand — an ID-JAG, an SSO
    // assertion — before the refusal, and only here. A provider cannot shadow a
    // JWT this deployment can verify or a `nacre_sk_` key, because both were
    // tried above and neither reached this line.
    //
    // `undefined` from a provider means "not mine", which is not "invalid".
    // Either way the caller gets the one 401 with the one message: which
    // provider declined, and whether any recognised the shape, is exactly the
    // information invariant 4 exists to withhold.
    for (const provider of authProviders()) {
      let resolved: ResolvedPrincipal | undefined
      try {
        resolved = await provider.authenticate(bearer)
      } catch {
        // A provider that throws denies, like every other failure to evaluate
        // a credential. Invariant 3 has no "could not compute it, let it
        // through" path, and a network hiccup inside an SSO module is exactly
        // the case that would otherwise open one.
        resolved = undefined
      }
      if (resolved !== undefined) return resolved
    }
    return refuse('unverifiable', 'The token is not valid.')
  }

  const org = claims.org
  const sub = claims.sub
  const type = claims.principal_type
  const role = claims.role ?? 'member'

  if (
    typeof org !== 'string' ||
    typeof sub !== 'string' ||
    typeof type !== 'string' ||
    !(PRINCIPAL_TYPES as readonly string[]).includes(type) ||
    typeof role !== 'string' ||
    !(ROLES as readonly string[]).includes(role)
  ) {
    // A token that verifies but does not say who it is cannot be evaluated, and
    // rule I3 makes that a denial rather than a default.
    //
    // Which claim was wrong is not logged. The signature held, so this is a
    // token this deployment signed and then stopped understanding — a version
    // skew rather than an attack — and the reason alone says that.
    return refuse('claims_incomplete', 'The token is not valid.')
  }

  const base: AuthContext = {
    orgId: org,
    principal: { type: type as Principal['type'], id: sub },
    role: role as OrgRole,
  }

  if (claims.del === undefined) {
    // A token that is not a connection's — a console session, a token `init`
    // printed — cannot reach the administrative surface. Its audience already
    // keeps it out; this is the line that still holds if the two audiences
    // were ever configured to the same string.
    if (options.surface === 'admin') return refuse('admin_surface_not_delegated', 'The token is not valid.', { org })
    if (type !== 'user' || options.accounts === undefined) return base
    const account = await options.accounts.standing(org, sub)
    if (account === undefined) return refuse('account_unavailable', 'The token is not valid.', { org })
    return { ...base, role: account.role }
  }

  // ── a delegated token ──
  //
  // Everything above verified the signature; none of it says whether this
  // authority may still be exercised. That question has no answer in a JWT —
  // it changes when an administrator acts — so it is asked here, before
  // `resolve`, on every request.
  //
  // Uncached, deliberately. The effective-principals cache keys on
  // `organizations.groups_version`, which triggers bump on `groups`,
  // `group_members` and `grants` — and not on `users`. Behind that cache a
  // disabled user's delegations would keep working for the TTL, which is the
  // lag the ACL tag cache was removed for.
  if (typeof claims.del !== 'string') {
    return refuse('delegation_claim_malformed', 'The token is not valid.', { org })
  }
  if (options.delegations === undefined) {
    // The failure `postgresVerification` exists to prevent, and the one that
    // was described as arriving "days later, with nothing in a log". A process
    // wired without this port refuses every delegated token with the 401 a
    // forgery gets, so the symptom is "this client cannot connect" and the
    // cause is a missing field in one process's options. Now it says so.
    return refuse('delegations_unavailable', 'The token is not valid.', { org, delegation: claims.del })
  }

  const delegation = await options.delegations.resolve(org, claims.del)
  if (delegation === undefined) {
    // One row answers for four states — no such connection, forgotten,
    // the person disabled, the person a platform_admin — and the caller is
    // told none of them. Neither is the log, deliberately: `resolve` returns
    // one `undefined` and inventing a distinction here would mean a second
    // implementation of the query. What the id buys is the row itself, which
    // an operator can look up and read all four from.
    return refuse('delegation_unresolved', 'The token is not valid.', { org, delegation: claims.del })
  }

  // The token says who it acts for and the row says who it was issued for. They
  // are two copies of one fact, so they are compared rather than one being
  // trusted: a token whose subject no longer matches its connection is refused,
  // not resolved as whichever of the two the code happened to read.
  if (delegation.userId !== sub || type !== 'user') {
    return refuse('delegation_subject_mismatch', 'The token is not valid.', {
      org,
      delegation: claims.del,
      // Both ids, because the whole content of this refusal is that they
      // disagree, and an operator holding one of them can find neither.
      token_subject: sub,
      connection_subject: delegation.userId,
      principal_type: type,
    })
  }

  // The connection and the verifier agree about which resource this is, in
  // both directions. The audience made the same comparison once already; a
  // connection is the record of what a person approved, and a token whose
  // connection says otherwise is refused rather than resolved.
  const administrative = delegation.surface === 'admin'
  if (administrative !== (options.surface === 'admin')) {
    return refuse('delegation_surface_mismatch', 'The token is not valid.', {
      org,
      delegation: claims.del,
      connection_surface: delegation.surface ?? 'default',
    })
  }
  // And only for somebody who administers the organization at this moment.
  // Not a `404` from each tool: a demoted person's client should be told its
  // token no longer works, which is what restarts the walk — and the consent
  // screen then refuses them, which is the honest end of it.
  if (administrative && delegation.role !== 'org_admin') {
    return refuse('admin_surface_not_admin', 'The token is not valid.', { org, delegation: claims.del })
  }

  return {
    orgId: org,
    principal: { type: 'user', id: delegation.userId },
    // From the row and never from the claim. A role in a token is a snapshot,
    // and an administrator demoted since consent must not keep administering
    // through an application they connected while they still could.
    role: delegation.role,
    delegation: {
      id: claims.del,
      ...(administrative ? { surface: 'admin' as const } : {}),
      ...(delegation.layers === undefined ? {} : { layers: delegation.layers }),
      ...(delegation.permissions === undefined ? {} : { permissions: delegation.permissions }),
    },
  }
}
