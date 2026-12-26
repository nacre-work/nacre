import type { Pool, PoolClient } from 'pg'

import { acrossOrganizations } from './db/client.js'
import { collectionName, vectorName } from './vector/query.js'
import type { VectorStore } from './vector/search.js'

/**
 * Provisioning an organization, in one place.
 *
 * Everything else in this system assumes an organization, an administrator, an
 * embedding provider, a workspace and a Qdrant collection already exist. This
 * is what creates them, and it lives in the core rather than beside the `init`
 * CLI because the CLI is one caller and not the definition: a control plane
 * that mints tenants through an API is another, and two implementations of
 * this would be two answers to what a new organization is made of.
 *
 * That is not a hypothetical worry about a future caller. Every field here is
 * read somewhere far away — `organizations.vector_collection` by every read and
 * write on the search path, `layers.provider_id` by the worker to pick which
 * model embeds a document — so a tenant created with one of them missing or
 * disagreeing is a tenant whose every search fails, with nothing in a log.
 *
 * Idempotent, because half-finished state is the normal outcome of a first
 * install: the collection created and the process killed before the workspace.
 * Refusing to continue from that would leave no way forward but manual SQL.
 */

/**
 * The rule a slug has to meet, in the one place every caller passes through.
 *
 * It lived in the `init` command's argument parser, which was the only caller
 * that existed. `collectionName` has its own guard and it is *looser* — it
 * accepts uppercase, underscores and any length, because its job is "can this
 * go in a URL path" and it has to keep answering that for slugs written before
 * any rule existed.
 *
 * The gap between the two is reachable the moment a slug arrives in a request
 * body rather than from a terminal. `organizations.slug` is `citext`, so `ACME`
 * and `acme` are the same row — but `collectionName` is case-sensitive, so they
 * are two collection names. Provisioning `ACME` over an existing `acme` finds
 * the row, reports it as already existing, leaves `vector_collection` pointing
 * at `org_acme`, and creates a second empty `org_ACME` that nothing will ever
 * read. Length is the same shape: nothing stopped a two-hundred-character slug
 * becoming a collection name.
 *
 * So the rule is here, `provisionOrganization` applies it before anything else,
 * and no caller can be the one that forgot.
 */
/**
 * An email address, checked only enough to refuse what cannot be one.
 *
 * Here rather than beside the endpoints because `provisionOrganization` writes
 * the first `users` row of every organization, and it was the one writer that
 * did not ask. `init` asked for an `@` and nothing else, so
 * `--email admin@localhost` created an organization whose administrator holds
 * an address `POST /v1/users` refuses for anybody else — and the comment above
 * that line already stated the rule it was breaking: the CLI asks in order to
 * produce a usage message, and the function refuses regardless.
 *
 * Deliberately not RFC 5322. A stricter test rejects addresses that work; what
 * matters is that the value is a single token with an `@` and a dot after it,
 * so a name or a uuid typed into the wrong field is refused where the operator
 * can see it rather than becoming a user nobody can sign in as.
 */
export function looksLikeEmail(value: string): boolean {
  // The same rule `/^[^\s@]+@[^\s@]+\.[^\s@]+$/` stated, written out because
  // that expression backtracks quadratically: its two groups after the `@` can
  // both take a dot, so a long run of dots ending in a space tries every split
  // between them. `POST /v1/users` and the administrative MCP's `create_person`
  // hand it a caller's string; 50,000 characters took five and a half seconds.
  // And no control characters: an address is written into mail and alert text.
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f-\u009f]/.test(value)) return false
  const at = value.indexOf('@')
  if (at < 1 || value.includes('@', at + 1)) return false
  const domain = value.slice(at + 1)
  const dot = domain.indexOf('.', 1)
  return dot !== -1 && dot < domain.length - 1
}

export function organizationSlugError(slug: string): string | undefined {
  // The slug becomes the Qdrant collection name, so the characters it may
  // contain are not a matter of taste: one with a slash or a quote in it
  // reaches a URL path and a JSON body.
  if (!/^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/.test(slug)) {
    return (
      'must be 2-40 characters of lowercase letters, digits and hyphens, not starting or ' +
      `ending with one: ${slug}`
    )
  }
  return undefined
}

export interface ProvisionOptions {
  readonly slug: string
  readonly name: string
  readonly email: string
  readonly workspace: string
  /**
   * Set on the administrator, when there is one to set.
   *
   * Already hashed rather than a plaintext to hash here: the CLI's arguments
   * end up in a shell history and in `ps`, so the password is generated by the
   * caller and the plaintext exists in exactly one place.
   */
  readonly passwordHash?: string
}

export interface ProviderSpec {
  readonly endpoint: string
  readonly model: string
  readonly dimensions: number
}

export interface ProvisionResult {
  readonly orgId: string
  readonly userId: string
  readonly workspaceId: string
  readonly providerId: string
  /**
   * The provider this organization's layers will actually use.
   *
   * **Not necessarily the one that was asked for.** The installation default is
   * created once and reused by every organization after it, so a second tenant
   * created after somebody changed `NACRE_DEFAULT_EMBEDDING_MODEL` gets the
   * stored one. The collection's slot is built from this and never from the
   * request — see `provisionOrganization`.
   */
  readonly provider: ProviderSpec
  /** The Qdrant collection, as written to `organizations.vector_collection`. */
  readonly collection: string
  /** False when the organization was already there — the call changed nothing. */
  readonly created: boolean
  /**
   * Whether **this call** set the administrator's password.
   *
   * False on every re-run, because the upsert deliberately leaves an existing
   * hash alone. The caller needs to know because it generated a plaintext
   * before calling, and reporting one the database did not accept is worse than
   * reporting nothing: somebody writes it down, discards the real one, and
   * finds out an hour later.
   */
  readonly passwordSet: boolean
}

type Log = (msg: string, extra?: Record<string, unknown>) => void

/**
 * The database half, in one transaction.
 *
 * Separate from the collection so it can be tested without Qdrant, and because
 * idempotency is the property that regresses silently here — the second run of
 * something non-idempotent usually still exits zero.
 */
export async function provisionInPostgres(
  pool: Pool,
  options: ProvisionOptions,
  provider: ProviderSpec,
  collection: string,
  log: Log = () => undefined,
): Promise<Omit<ProvisionResult, 'collection'>> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')

    const { rows: orgs } = await client.query<{ id: string; existed: boolean }>(
      `WITH ins AS (
         INSERT INTO organizations (slug, name, vector_collection)
         VALUES ($1,$2,$3) ON CONFLICT (slug) DO NOTHING
         RETURNING id
       )
       SELECT id, false AS existed FROM ins
       UNION ALL
       SELECT id, true AS existed FROM organizations WHERE slug = $1
       LIMIT 1`,
      [options.slug, options.name, collection],
    )
    const org = orgs[0]
    if (org === undefined) throw new Error('the organization insert returned no row')
    log(org.existed ? 'organization already existed' : 'organization created', {
      org_id: org.id,
      slug: options.slug,
    })

    // RLS is forced on every tenant table, so everything below this line needs
    // the organization in the transaction-local setting. The organizations row
    // itself is not covered — it is the tenant registry, not tenant data.
    await client.query('SELECT set_config($1, $2, true)', ['app.current_org', org.id])

    // Before the organization is committed, so a refusal leaves no row behind
    // holding the name it was refused for.
    await client.query('SET LOCAL ROLE nacre_worker')
    await refuseClaimedCollection(client, org.id, collection)
    await client.query('RESET ROLE')

    // Over an organization that already exists this is a re-run and nothing
    // else. Without the check, naming somebody else's slug put an `org_admin`
    // of the caller's choosing into it — committed, before the caller was told
    // the organization was not new.
    let others = false
    if (org.existed) {
      const { rows: standing } = await client.query<{ mine: boolean; others: boolean }>(
        `SELECT COALESCE(bool_or(email = $2 AND role IN ('org_admin', 'platform_admin')), false) AS mine,
                COALESCE(bool_or(email <> $2), false) AS others
           FROM users WHERE org_id = $1`,
        [org.id, options.email],
      )
      others = standing[0]?.others === true
      if (standing[0]?.mine !== true && others) {
        throw new Error(
          `organization ${options.slug} already exists and ${options.email} is not one of its administrators; ` +
            'nothing was changed. Add people to it through /v1/users.',
        )
      }
    }

    const { rows: users } = await client.query<{ id: string; password_set: boolean }>(
      // The password is set only when this call generated one — provisioning
      // over an existing organization must not silently reset the
      // administrator's password and lock them out of their own installation.
      //
      // `password_set` reports whether the COALESCE took this call's value or
      // kept the stored one, by comparing the row as written against what was
      // offered. The caller has a plaintext in hand either way and must not
      // report it when the answer is no: the hash carries its own salt, so two
      // hashes of the same password differ, and equality here can only mean
      // this statement is what put it there.
      `INSERT INTO users (org_id, email, role, password_hash) VALUES ($1,$2,'org_admin',$3)
       ON CONFLICT (org_id, email) DO UPDATE
         SET email = EXCLUDED.email,
             password_hash = COALESCE(users.password_hash, EXCLUDED.password_hash)
       RETURNING id, ($3 IS NOT NULL AND password_hash IS NOT DISTINCT FROM $3) AS password_set`,
      // In an organization other people are already in, no password is set:
      // an account with none signs in some other way, and giving it one here
      // would hand that account to whoever ran this.
      [org.id, options.email, others ? null : (options.passwordHash ?? null)],
    )
    const userId = users[0]?.id
    if (userId === undefined) throw new Error('the user insert returned no row')
    log('admin user ready', {
      user_id: userId,
      email: options.email,
      password_set: users[0]?.password_set === true,
    })

    // Shared across organizations by default: one endpoint serves every tenant
    // in a self-hosted install, and a per-organization provider is the
    // exception rather than the shape to create on day one.
    //
    // This row carries `org_id = NULL`, and since 0019 a tenant-scoped role
    // cannot write one — the RESTRICTIVE policies on `embedding_providers`
    // require `org_id = current_setting('app.current_org')`, which NULL fails.
    // That is the point: the installation default is not a tenant's to change.
    // Writing it is a bootstrap act, so this one statement runs under
    // `nacre_worker`, the BYPASSRLS role the worker's queue already uses;
    // `nacre_app` is a member of it (migration 0008), so the switch is
    // available wherever this runs. `SET LOCAL ROLE` reverts at COMMIT, and it
    // is reset immediately below so nothing after it bypasses RLS.
    //
    // **The row is returned rather than only its id**, and that is the fix
    // rather than tidiness. The `WHERE NOT EXISTS` means an existing default is
    // reused and the arguments above are ignored — so the caller's idea of the
    // model and the organization's actual model are two different things the
    // moment somebody changes the configuration between two provisionings. The
    // collection's slot is named after the model, and the worker derives that
    // name from `layers.provider_id`. Built from the argument, a second tenant
    // gets a collection with a slot no layer will ever write to, every document
    // fails in the worker forever, and the API answers `queued`.
    await client.query('SET LOCAL ROLE nacre_worker')
    const { rows: providers } = await client.query<{
      id: string
      endpoint: string
      model: string
      dimensions: number
    }>(
      // Newest, not arbitrary. There can be more than one NULL-`org_id` row:
      // changing the installation default inserts a new one and removes only
      // the unreferenced old ones, because a provider some layer is built on
      // cannot be dropped — those vectors were made by it. `admin-global`'s
      // read already takes the newest and says so; a bare `LIMIT 1` here would
      // have let a tenant created after a model change be provisioned onto the
      // model it replaced, which is the same disagreement one statement later.
      //
      // A data-modifying CTE is not visible to the rest of its own statement,
      // so exactly one branch ever produces rows: `ins` when there was no
      // default, the table when there was.
      //
      // **`ON CONFLICT` is not belt and braces; without it two provisionings at
      // once take the installation down.** `WHERE NOT EXISTS` is a read, and two
      // transactions that both take their snapshot before either has committed
      // both see no default and both insert one. That used to produce a silent
      // duplicate — which is exactly what migration 0028's `NULLS NOT DISTINCT`
      // index was added to forbid, and forbidding it turned the race from a
      // quiet wrong answer into `duplicate key value violates unique constraint
      // "embedding_providers_org_name"`, out of `init`, with no organization
      // created.
      //
      // It is not a rare window. An installation provisions two organizations
      // at once the ordinary way: a bootstrap creating the operator's tenant
      // and a seed creating a demonstration one, both starting the moment the
      // API reports ready. That is how it was found — on a public stand, where
      // the second `init` failed and the demo never seeded.
      //
      // `DO UPDATE SET name = embedding_providers.name` rather than `DO
      // NOTHING`: the point is to come away with the row, and `DO NOTHING`
      // returns none, which would leave the loser to fall through to the UNION
      // branch — where its own snapshot still cannot see the winner's row. A
      // no-op update returns it. Reproduced both ways against a real
      // PostgreSQL: without this, one of two concurrent statements raises;
      // with it, both return the same id and the table holds one row.
      `WITH ins AS (
         INSERT INTO embedding_providers (org_id, name, endpoint, model, dimensions)
         SELECT NULL,'default',$1,$2,$3
         WHERE NOT EXISTS (SELECT 1 FROM embedding_providers WHERE org_id IS NULL)
         ON CONFLICT (org_id, name) DO UPDATE SET name = embedding_providers.name
         RETURNING id, endpoint, model, dimensions, created_at
       )
       SELECT id, endpoint, model, dimensions FROM (
         SELECT id, endpoint, model, dimensions, created_at FROM ins
         UNION ALL
         SELECT id, endpoint, model, dimensions, created_at
           FROM embedding_providers WHERE org_id IS NULL
       ) candidates
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [provider.endpoint, provider.model, provider.dimensions],
    )
    await client.query('RESET ROLE')
    const resolved = providers[0]
    if (resolved === undefined) throw new Error('the embedding provider insert returned no row')
    if (resolved.model !== provider.model || Number(resolved.dimensions) !== provider.dimensions) {
      log('the installation default differs from the requested model, and it wins', {
        requested: `${provider.model}/${String(provider.dimensions)}`,
        installation_default: `${resolved.model}/${String(resolved.dimensions)}`,
      })
    }
    log('embedding provider ready', { provider_id: resolved.id, model: resolved.model })

    const { rows: workspaces } = await client.query<{ id: string }>(
      `WITH ins AS (
         -- slug and name take separate parameters despite the same value: slug
         -- is citext, name is text, and Postgres refuses to deduce one type for
         -- a parameter feeding both.
         INSERT INTO workspaces (org_id, slug, name) VALUES ($1,$2,$3)
         ON CONFLICT (org_id, slug) DO NOTHING
         RETURNING id
       )
       SELECT id FROM ins
       UNION ALL
       SELECT id FROM workspaces WHERE org_id = $1 AND slug = $2
       LIMIT 1`,
      [org.id, options.workspace, options.workspace],
    )
    const workspaceId = workspaces[0]?.id
    if (workspaceId === undefined) throw new Error('the workspace insert returned no row')
    log('workspace ready', { workspace_id: workspaceId, slug: options.workspace })

    await client.query('COMMIT')
    return {
      orgId: org.id,
      userId,
      workspaceId,
      providerId: resolved.id,
      provider: {
        endpoint: resolved.endpoint,
        model: resolved.model,
        dimensions: Number(resolved.dimensions),
      },
      created: !org.existed,
      passwordSet: users[0]?.password_set === true,
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

/**
 * Refuse a collection name that another organization already owns.
 *
 * Qdrant collection names are built by joining strings — `org_` + a slug
 * with `-` mapped to `_`, and a reindex copy target is that name plus a
 * vector slot name, which maps every non-alphanumeric character to `_` the
 * same way. Neither is prefix-free: a slug such as `acme-v-bge-m3-1024`
 * derives exactly the collection name a *different* organization's reindex
 * copy target onto bge-m3/1024 would also derive. Nothing upstream of this
 * check acts on a name only after confirming no other organization already
 * holds it — `ensureCollection`, `copyCollection` and `rebuildCollection`
 * are pure Qdrant operations with no Postgres handle of their own, so the
 * question has to be asked by whoever is about to call one of them, here,
 * across every tenant rather than the caller's own.
 *
 * `retired_collections` is checked too: a name a reindex moved an
 * organization *off* is a name the collector may still delete it from under
 * whoever adopted it next.
 */
export async function assertCollectionUnclaimed(
  pool: Pool,
  orgId: string,
  collection: string,
): Promise<void> {
  await acrossOrganizations(pool, (client) => refuseClaimedCollection(client, orgId, collection))
}

async function refuseClaimedCollection(client: PoolClient, orgId: string, collection: string): Promise<void> {
  const { rows: owners } = await client.query<{ id: string }>(
    'SELECT id FROM organizations WHERE vector_collection = $1 AND id <> $2',
    [collection, orgId],
  )
  if (owners.length > 0) {
    throw new Error(
      `refusing to act on ${collection}: organization ${owners[0]!.id} already has it as vector_collection`,
    )
  }
  const { rows: retirees } = await client.query<{ org_id: string }>(
    'SELECT org_id FROM retired_collections WHERE name = $1 AND org_id <> $2',
    [collection, orgId],
  )
  if (retirees.length > 0) {
    throw new Error(
      `refusing to act on ${collection}: organization ${retirees[0]!.org_id} retired it and the collector may still reclaim it`,
    )
  }
  // A copy in flight writes to a name that is in neither table until it
  // finishes: the live collection's name plus the slot it is adding.
  const { rows: copying } = await client.query<{ org_id: string }>(
    `SELECT o.id AS org_id
       FROM layers l JOIN organizations o ON o.id = l.org_id
      WHERE l.reindex_state ->> 'status' = 'running'
        AND l.reindex_state ->> 'phase' = 'copying'
        AND o.vector_collection || '_' || (l.reindex_state ->> 'shadow_vector') = $1
        AND o.id <> $2`,
    [collection, orgId],
  )
  if (copying.length > 0) {
    throw new Error(
      `refusing to act on ${collection}: organization ${copying[0]!.org_id} is copying its collection into it`,
    )
  }
}

/**
 * Both halves, in the order that survives a failure between them.
 *
 * **Qdrant after Postgres commits.** The reverse can leave a collection
 * belonging to an organization that was rolled back, and the next attempt with
 * the same slug would adopt it.
 *
 * **The slot is named after the provider that was resolved**, never after the
 * one that was asked for. Those differ whenever an installation default already
 * exists and the caller's configuration has moved since — and the failure is
 * silent: the collection is created, the organization looks complete, and the
 * worker writes to a named vector the collection does not have. Checked against
 * a real PostgreSQL and a real Qdrant by provisioning two organizations either
 * side of a model change.
 */
export async function provisionOrganization(
  pool: Pool,
  vectors: Pick<VectorStore, 'ensureCollection'>,
  options: ProvisionOptions,
  provider: ProviderSpec,
  log: Log = () => undefined,
): Promise<ProvisionResult> {
  // Before anything else, and by the function rather than by its callers. The
  // CLI checks the same rule to produce a usage message; this is what makes the
  // check hold for a caller that is not a CLI.
  const wrong = organizationSlugError(options.slug)
  if (wrong !== undefined) throw new Error(`organization slug ${wrong}`)
  if (!looksLikeEmail(options.email)) {
    throw new Error(`administrator email does not look like an address: ${options.email}`)
  }

  const collection = collectionName(options.slug)
  const ids = await provisionInPostgres(pool, options, provider, collection, log)

  // Before `ensureCollection` ever asks Qdrant whether this name exists.
  // `ensureCollection` adopts an existing collection unconditionally — right
  // when it is this organization's own, from a previous, interrupted
  // attempt, and wrong when a reindex elsewhere derived the same name, since
  // adopting it would make this organization's next reindex copy a stranger's
  // vectors into its own collection.
  await assertCollectionUnclaimed(pool, ids.orgId, collection)

  // `ensureCollection` is already idempotent and already creates the payload
  // indexes, which is the part worth not reimplementing: a filter that falls
  // back to a scan is a latency problem that only appears at volume.
  const slot = vectorName(ids.provider.model, ids.provider.dimensions)
  await vectors.ensureCollection(options.slug, slot, ids.provider.dimensions)
  log('collection ready', { collection, vector: slot, dimensions: ids.provider.dimensions })

  return { ...ids, collection }
}
