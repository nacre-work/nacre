import {
  admitEmbeddingEndpoint,
  boundAuditEvent,
  boundedJson,
  documentNameProblem,
  canonicalId,
  egressFetch,
  embeddingResponseLimit,
  includesId,
  endpointOrigin,
  type AddressResolver,
  buildFilter,
  cachedEffectivePrincipals,
  documentKey,
  effectivePrincipals,
  encodeQuery,
  fromStateJson,
  isEmpty,
  loadGrants,
  loadGroupsVersion,
  loadScopeTree,
  PostgresGroupGraph,
  referenceAllows,
  reindexProgress,
  activeResolver,
  admitIngest,
  SPARSE_VECTOR_NAME,
  toStateJson,
  VectorStore,
  vectorName,
  withOrg,
  DEFAULT_EMBED_BATCH,
  embedInBatches,
  endpointReason,
  endpointUrl,
  modelEndpointRefused,
  type Branch,
  type CacheStore,
  type Hit,
  type Metadata,
  type Narrowing,
  type Permission,
  type QueryablePlan,
  type ReindexState,
  classifyIngestFailure,
  withoutHosts,
  DOCUMENT_ACCESS_ACTIONS,
  auditClient,
} from '@nacre.work/core'
import { createHash } from 'node:crypto'

import type { Pool, PoolClient } from 'pg'

import { encodeCursor, pageOf } from './pagination.js'
import { applyRanking, type Reranker } from './rerank.js'

import type {
  Reindex,
  ReindexOutcome,
  RetryOutcome,
  EmbeddingProviderRemoval,
  ReindexStatus,
  ReferenceQueries,
  ReferenceQuery,
  AuditEvent,
  AuditQuery,
  AuditReader,
  AuditRecord,
  AuditWriter,
  Documents,
  GrantInput,
  GrantRecord,
  GrantFilter,
  Grants,
  Ingest,
  IngestOutcome,
  IngestRefused,
  IngestRequest,
  Job,
  Jobs,
  Layer,
  LayerOutcome,
  DocumentView,
  Layers,
  Page,
  PageResult,
  EmbeddingProvider as EmbeddingProviderView,
  EmbeddingProviderOutcome,
  EmbeddingProviders,
  Workspace,
  WorkspaceOutcome,
  Workspaces,
  SearchHit,
  SearchOptions,
  SearchService,
} from './server.js'
import { administers, delegatedLayers, delegationPermits, withinDelegation, type AuthContext } from './auth.js'
import { permissionsOf } from './skill-ceiling.js'

/**
 * The join from the points a search returned to their rows. Exported so the
 * live test explains *this* text against a real Postgres.
 *
 * It starts from the ids, and says so: the chunks are looked up first, through
 * `chunks_org_point_idx` (migration 0042), inside a `MATERIALIZED` CTE the
 * planner may not reorder, and only those rows are joined to their documents
 * and layers by key. Written as one flat join, the planner was free to start
 * from `layers` instead and walk every document of the organization to find
 * ten chunks — and it did, index or no index, whenever `layers` had never been
 * analyzed. That is the ordinary state of a table with a few rows: autoanalyze
 * waits for fifty changed rows, which an organization's layers may never reach,
 * and a never-analyzed table misleads the estimate for every join it is in.
 */
export const HYDRATE_SQL = `WITH hit AS MATERIALIZED (
       SELECT point_id, document_id, text
         FROM chunks
        WHERE org_id = $1
          AND point_id = ANY($2::uuid[])
     )
     SELECT h.point_id AS chunk_id, h.document_id AS doc_id, l.slug AS layer, d.title, h.text
       FROM hit h
       JOIN documents d ON d.id = h.document_id AND d.org_id = $1
       JOIN layers    l ON l.id = d.layer_id    AND l.org_id = d.org_id
      WHERE d.deleted_at IS NULL
        AND l.deleted_at IS NULL`

/**
 * The adapters that put the permission model on the request path.
 *
 * `NacreSearchService` is the one to read. Every step between a token and a
 * result is here, in order, and none of them can be skipped by a caller —
 * there is no method that takes a filter, and no method that takes an
 * organization.
 */

export interface Embedder {
  embed(texts: readonly string[]): Promise<readonly (readonly number[])[]>
}

/**
 * When re-sending a document puts it back in the queue.
 *
 * Written once and interpolated six times, because the six columns it
 * decides — status, attempts, error, the collector's two and the retry
 * backoff — have to agree
 * and Postgres cannot see one SET column's new value from another. Five copies
 * of a predicate that must match is the shape this repository keeps removing.
 *
 * A hash change and a metadata change were always here. `failed` is the one
 * that was missing, and the one a caller actually retries with.
 *
 * A tombstoned row is the other one that was missing, and it is the worst of
 * the four: the upsert resurrects (`deleted_at = NULL` in its SET list), but
 * a delete followed by re-ingesting the *identical* content matched none of
 * the predicates above — so the row went back to `indexed` untouched while
 * its points kept the `deleted: true` payload the tombstone wrote. A live,
 * `indexed` document no search could ever return, with `unchanged: true` in
 * the response — invariant 5's mirror image. Resurrection always requeues,
 * because the index's copy is what the tombstone made of it, whatever the
 * bytes say.
 */
const REQUEUE = `documents.content_hash IS DISTINCT FROM EXCLUDED.content_hash
                   OR documents.metadata IS DISTINCT FROM EXCLUDED.metadata
                   OR documents.status = 'failed'
                   OR documents.deleted_at IS NOT NULL`

export class PostgresDocuments implements Documents {
  constructor(
    private readonly pool: Pool,
    /**
     * What writes metadata into the payload of a document's points.
     *
     * Narrow on purpose, like the delete path's tombstone port: this endpoint
     * has no business searching, and a port that could would let a later change
     * reach the index without a plan.
     */
    private readonly payload: DocumentMetadataWriter,
    private readonly role?: string,
    /** See `principalsFor`. Absent means recompute the closure every time. */
    private readonly principalsCache?: PrincipalsCache,
    /**
     * Where a `source_url` comes from, when a deployment has object storage.
     *
     * Absent leaves the field off the response entirely, which is what every
     * deployment without a bucket should see: a document whose bytes are in
     * `documents.source_ref` has nothing to link to.
     */
    private readonly presign?: { url(key: string): string },
  ) {}

  /**
   * Undefined for absent, for another organization's, and for one this caller
   * has no grant reaching — one answer for all three.
   *
   * The query is scoped three ways on purpose: `withOrg` sets the row-level
   * security context, `org_id` is named in the WHERE clause anyway, and the
   * plan decides whether the layer it landed in is reachable. Any one alone
   * would do for tenancy; only the third does anything about permissions
   * inside a tenant, and it is the one that was missing.
   */
  async read(auth: AuthContext, requested: string): Promise<DocumentView | undefined> {
    const orgId = auth.orgId
    const documentId = canonicalId(requested)
    // A malformed id must not reach Postgres as a cast error — an error
    // distinguishable from "not found" is an oracle for the id format.
    if (!/^[0-9a-f-]{36}$/i.test(documentId)) return undefined

    return withOrg(
      this.pool,
      orgId,
      async (client) => {
        // The plan first. Reading the row and then checking is the same
        // information leak with extra steps if the check is ever forgotten,
        // and the layer a document sits in is what the grant is on.
        const plan = activeResolver().resolve(await contextFor(client, auth, this.principalsCache), 'read')
        if (plan.kind === 'none') return undefined

        const { rows } = await client.query<{
          id: string
          external_id: string | null
          title: string | null
          layer_id: string
          layer: string
          status: string
          chunk_count: number
          updated_at: Date
          metadata: Record<string, unknown> | null
          source_type: string
          source_ref: string | null
          error: string | null
        }>(
          `SELECT d.id, d.external_id, d.title, d.layer_id, l.slug AS layer, d.status, d.chunk_count,
                  d.updated_at, d.metadata, d.source_type, d.source_ref, d.error
             FROM documents d
             JOIN layers l ON l.id = d.layer_id AND l.org_id = d.org_id
            WHERE d.org_id = $1 AND d.id = $2 AND d.deleted_at IS NULL`,
          [orgId, documentId],
        )
        const row = rows[0]
        if (row === undefined) return undefined

        // Outside the delegation's narrowing is invisible, on every path that
        // returns a document and not only on search. Fetching by id is exactly
        // how a narrowing gets walked around otherwise: the search would refuse
        // the layer and this would hand over the same document a request later.
        // `undefined` here becomes the 404 an unreachable document gets, which
        // is invariant 6 — the caller learns nothing about why.
        if (!withinDelegation(auth, row.layer_id, 'read')) return undefined

        // `all` is org_admin, which reaches everything by rule 3. Otherwise the
        // document has to sit in a layer the plan reached, or be named
        // explicitly by a document-scoped grant — and not be denied by one.
        if (plan.kind === 'scoped') {
          if (includesId(plan.deniedDocs, documentId)) return undefined
          const reachable =
            plan.layers.includes(row.layer_id) || includesId(plan.extraDocs, documentId)
          if (!reachable) return undefined
        }

        return {
          document_id: row.id,
          external_id: row.external_id,
          layer: row.layer,
          title: row.title,
          status: row.status,
          chunk_count: Number(row.chunk_count),
          updated_at: row.updated_at.toISOString(),
          // Read back, because a caller who tags a document and cannot see the
          // tag has no way to tell a successful write from a dropped one — and
          // this field was dropped by the handler for as long as it existed.
          metadata: (row.metadata ?? {}) as Metadata,
          // Why it failed, which the worker has always written and nothing has
          // ever read back. An operator with five failed documents and this
          // field empty has one route left, and it is `docker logs` — so the
          // answer was reachable only by whoever holds the host.
          //
          // Only on `failed`. The column keeps the last error across a retry
          // that succeeded, and reporting that beside `indexed` would describe
          // a document that is fine as a document with a problem.
          //
          // `withoutHosts`, for the same reason `/v1/jobs` has it and applied
          // here second — which is the defect rather than the ordering. The
          // stored string carries the embedding endpoint's URL and whatever a
          // sidecar wrote into its message, and this projection is reached by
          // `get_document`, an MCP tool resolving `read`, so its caller can be
          // a third party acting through a delegation somebody granted. That
          // is the exact caller `classifyIngestFailure` names, and it was
          // getting `http://embedder.internal:8080/embeddings` from here while
          // the other surface carefully removed it.
          error: row.status === 'failed' && row.error !== null ? withoutHosts(row.error) : null,
          // Minted here and nowhere earlier: everything above this line is the
          // permission check, so a link exists only for a caller who has just
          // been found to hold `read` on this document. `write` alone does not
          // reach here — rule 6 — and neither does a denied document.
          //
          // Only for `s3`. An `inline` document has no object, and a `url` one
          // is somebody else's address that this system has no business
          // signing.
          ...(this.presign !== undefined && row.source_type === 's3' && row.source_ref !== null
            ? { source_url: this.presign.url(row.source_ref) }
            : {}),
        }
      },
      this.role === undefined ? {} : { role: this.role },
    )
  }

  /**
   * Replace a document's metadata without re-embedding it.
   *
   * This is the cheap path `docs/api.md` said was not built. Ingest treats a
   * metadata change as a change: the row and the vector payload would otherwise
   * disagree and the document would carry a tag it does not answer to, so a
   * re-tag cost a full re-parse, re-chunk and re-embed. Here the vectors are
   * untouched and only the payload is rewritten — the same `setPayload` the ACL
   * retag sweep uses, for the same reason.
   *
   * `write`, not `read`, and rule 6 means those are not the same set. The
   * answer carries no body at all: a caller who may write to a document and not
   * read it must not learn its title or its layer from a successful PATCH.
   *
   * Row first, then payload, both inside one transaction. A payload write that
   * throws rolls the row back, so the two cannot end up disagreeing in the
   * direction that matters — the row is what the worker rebuilds the payload
   * from on the next index, so a row that ran ahead would be reverted while a
   * payload that ran ahead would not.
   */
  /**
   * Put a failed document back in the queue, without its bytes.
   *
   * ## Why this exists when re-ingesting already requeues
   *
   * `REQUEUE` above includes `status = 'failed'`, so re-sending a document is
   * a retry and always was. What that needs is the *document* — and the caller
   * who most wants to retry is the one who no longer has it: an operator whose
   * organization hit a quota, who raised the limit an hour later, and whose
   * integration posted those bytes from a file that has since moved. The row
   * still knows where its content is, in `source_ref` or in the bucket, so
   * asking for it again needs nothing from the caller but the id.
   *
   * The worker retries transient failures by itself now, so what reaches this
   * route is the class that will not come back on its own: `too_long`,
   * `unreadable`, `quota`, and anything that exhausted its attempts. Each of
   * those is a failure whose remedy is a change somebody made — a bigger
   * quota, a reconfigured model, a repaired sidecar — and this is how they say
   * the change is in place. That is why it resets `attempts` to zero: the
   * count measures one run against one deployment, and the deployment is what
   * just changed.
   *
   * ## Permissions
   *
   * `write` on the layer, the same as ingesting into it, because that is what
   * this is — an ingest of content already stored. Not `admin`: an
   * ingest-only service account is exactly the principal that should be able
   * to retry what it sent. Every narrowing the retag path applies applies
   * here, in the same order, because a layer id and a document meet here too.
   *
   * ## Three outcomes rather than a boolean
   *
   * A document that is not there, not visible, or not permitted is
   * `'unreachable'`, which the route turns into `404` — one answer for absent
   * and invisible, invariant 4. A document the caller may write and which is
   * not `failed` is `'not-failed'`, a `409`: the caller is looking straight at
   * something they may write, so `404` would be a lie, and the refusal is
   * about the document's *state* and goes away the moment it fails — which is
   * the same shape as the last-administrator `409` and not the permanent
   * refusal a `403` states.
   *
   * A boolean would have collapsed those two, and the collapse is the wrong
   * way round: an operator whose retry answered `404` would go looking for a
   * document that is sitting in front of them.
   */
  async retry(auth: AuthContext, requested: string): Promise<RetryOutcome> {
    const documentId = canonicalId(requested)
    if (!/^[0-9a-f-]{36}$/i.test(documentId)) return 'unreachable'

    return withOrg(
      this.pool,
      auth.orgId,
      async (client) => {
        const plan = activeResolver().resolve(
          await contextFor(client, auth, this.principalsCache),
          'write',
        )
        if (plan.kind === 'none') return 'unreachable'

        const { rows } = await client.query<{ layer_id: string }>(
          `SELECT layer_id FROM documents
            WHERE org_id = $1 AND id = $2 AND deleted_at IS NULL`,
          [auth.orgId, documentId],
        )
        const layerId = rows[0]?.layer_id
        if (layerId === undefined) return 'unreachable'

        if (!withinDelegation(auth, layerId, 'write')) return 'unreachable'

        if (plan.kind === 'scoped') {
          if (includesId(plan.deniedDocs, documentId)) return 'unreachable'
          if (!plan.layers.includes(layerId) && !includesId(plan.extraDocs, documentId)) {
            return 'unreachable'
          }
        }

        // Only a failed document. A `pending` one is already queued and
        // resetting its attempts would hand a document that is failing its way
        // through the bound a fresh set of attempts every time somebody
        // pressed the button; an `indexed` one has nothing to retry, and
        // requeueing it would take it out of search until the worker got to it.
        const { rowCount } = await client.query(
          `UPDATE documents
              SET status = 'pending', attempts = 0, error = NULL,
                  retry_after = NULL, claimed_at = NULL, updated_at = now()
            WHERE org_id = $1 AND id = $2 AND status = 'failed'`,
          [auth.orgId, documentId],
        )
        return (rowCount ?? 0) > 0 ? 'requeued' : 'not-failed'
      },
      this.role === undefined ? {} : { role: this.role },
    )
  }

  async updateMetadata(
    auth: AuthContext,
    requested: string,
    metadata: Metadata,
  ): Promise<boolean> {
    const documentId = canonicalId(requested)
    if (!/^[0-9a-f-]{36}$/i.test(documentId)) return false

    return withOrg(
      this.pool,
      auth.orgId,
      async (client) => {
        const { rows: orgs } = await client.query<{ vector_collection: string }>(
          'SELECT vector_collection FROM organizations WHERE id = $1 AND deleted_at IS NULL',
          [auth.orgId],
        )
        const collection = orgs[0]?.vector_collection
        if (collection === undefined) return false

        const plan = activeResolver().resolve(await contextFor(client, auth, this.principalsCache), 'write')
        if (plan.kind === 'none') return false

        const { rows } = await client.query<{ layer_id: string }>(
          `SELECT layer_id FROM documents
            WHERE org_id = $1 AND id = $2 AND deleted_at IS NULL`,
          [auth.orgId, documentId],
        )
        const layerId = rows[0]?.layer_id
        if (layerId === undefined) return false

        // The narrowing, same as everywhere a layer id and a document meet.
        if (!withinDelegation(auth, layerId, 'write')) return false

        if (plan.kind === 'scoped') {
          // deniedDocs first, as on the delete path: a deny beats an allow at
          // any depth, and checking only `layers` would let a document inside
          // an allowed layer be retagged despite an explicit deny on it.
          if (includesId(plan.deniedDocs, documentId)) return false
          if (!plan.layers.includes(layerId) && !includesId(plan.extraDocs, documentId)) return false
        }

        await client.query(
          `UPDATE documents SET metadata = $3, updated_at = now()
            WHERE org_id = $1 AND id = $2`,
          [auth.orgId, documentId, JSON.stringify(metadata)],
        )

        // `version` is deliberately not bumped. It counts revisions of the
        // document's content, and a tag change is not one — bumping it would
        // make every retag look like an edit to anything watching for one.
        await this.payload.setMetadata(collection, documentId, metadata)
        return true
      },
      this.role === undefined ? {} : { role: this.role },
    )
  }
}

export interface DocumentMetadataWriter {
  setMetadata(collection: string, documentId: string, metadata: Metadata): Promise<void>
}

export interface SearchDeps {
  readonly pool: Pool
  /** See `principalsFor`. Absent means recompute the closure every time. */
  readonly principalsCache?: PrincipalsCache
  readonly vectors: VectorStore
  /**
   * The query embedder for a given provider.
   *
   * Per provider and not one for the whole process. `NACRE_EMBEDDING_MODEL`
   * used to decide both the named vector a search looked in and the model the
   * query was embedded with, for every layer in every organization — so a layer
   * created against a second provider was silently unsearchable: its points
   * carry `v_small_v2_768` and the query went to `v_bge_m3_1024`, which matches
   * nothing and raises nothing. `embedding_providers` has had an `org_id`
   * column and a documented "NULL = global default" since the first migration;
   * the search path was the half that never honoured it.
   */
  readonly embedderFor: (provider: EmbeddingProvider) => Embedder
  readonly role?: string
  /** Absent means reranking is off, which is what the `minimal` profile is. */
  readonly reranker?: Reranker
  /** Candidates to rerank. docs/architecture.md says 50. */
  readonly rerankCandidates?: number
  /**
   * Reranking stopped working, with the search still answering in fusion order.
   * An operator who turned reranking on is entitled to know it is not running.
   */
  readonly onRerankFailed?: (error: unknown) => void
}

/** What a layer needs embedded with, and where. */
export interface EmbeddingProvider {
  readonly id: string
  readonly endpoint: string
  readonly model: string
  readonly dimensions: number
  /**
   * The installation's own embedder origins — the global provider rows — which
   * are fetched as written. Every other origin goes through `egressFetch`,
   * judged at connect time. See `packages/core/egress-fetch.ts`.
   */
  readonly operatorOrigins: readonly string[]
}

/** One dense branch's worth of the organization: a model and the layers on it. */
interface ModelGroup {
  readonly vectorName: string
  readonly provider: EmbeddingProvider
  readonly layerIds: readonly string[]
}

export class NacreSearchService implements SearchService {
  constructor(private readonly deps: SearchDeps) {}

  async search(
    auth: AuthContext,
    query: string,
    topK: number,
    options: SearchOptions = {},
  ): Promise<readonly SearchHit[]> {
    const context = await withOrg(
      this.deps.pool,
      auth.orgId,
      async (client) => {
        // The collection, from the column that owns it. Read in the transaction
        // the plan needs anyway rather than through a cache: a reindex moves
        // this pointer, and a cached one means the API keeps searching the
        // collection the worker has stopped writing to. That failure returns
        // results, just increasingly stale ones, which is the kind nobody
        // notices.
        const { rows: orgs } = await client.query<{ vector_collection: string }>(
          'SELECT vector_collection FROM organizations WHERE id = $1 AND deleted_at IS NULL',
          [auth.orgId],
        )
        const collection = orgs[0]?.vector_collection
        if (collection === undefined) return undefined

        const principals = await principalsFor(client, auth, this.deps.principalsCache)
        const grants = await loadGrants(client, auth.orgId, principals)
        const tree = await loadScopeTree(
          client,
          auth.orgId,
          grants.filter((g) => g.scope.type === 'document').map((g) => g.scope.id),
        )
        const plan = activeResolver().resolve(
          { orgId: auth.orgId, role: auth.role, principals, grants, tree, ...ceilingOf(auth) },
          'read',
        )

        // Every live layer with the model it is on. Small — an installation
        // runs tens of layers per organization, not thousands — and it is what
        // decides how many branches the query has.
        const { rows: layers } = await client.query<{
          id: string
          vector_name: string
          provider_id: string
          endpoint: string
          model: string
          dimensions: number
          operator_endpoints: string[]
        }>(
          `SELECT l.id, l.vector_name, p.id AS provider_id, p.endpoint, p.model, p.dimensions,
                  ARRAY(SELECT g.endpoint FROM embedding_providers g WHERE g.org_id IS NULL)
                    AS operator_endpoints
             FROM layers l
             JOIN embedding_providers p ON p.id = l.provider_id
            WHERE l.org_id = $1 AND l.deleted_at IS NULL`,
          [auth.orgId],
        )

        return { collection, plan, layers }
      },
      this.deps.role === undefined ? {} : { role: this.deps.role },
    )

    if (context === undefined) {
      // The token names an organization that is not there. Rule I3: a
      // permission that cannot be evaluated denies.
      return []
    }

    const { collection, plan } = context

    // No access at all. Returning early rather than querying is not an
    // optimization — buildFilter refuses this plan, and it refuses it because
    // there is no filter that means "nothing" without meaning "everything" by
    // one mistake.
    if (plan.kind === 'none') return []

    // The caller's own restriction, resolved before the query.
    //
    // `layers` was declared in openapi.yaml and in the MCP tool schema from the
    // beginning and read by nothing, so a client scoping a search to one layer
    // silently searched all of them. For a product whose selling point is that
    // a search returns only what you may see, a scoping parameter that does
    // nothing is the worst kind of no-op: the caller believes they narrowed it.
    let narrow: Narrowing | undefined
    if (options.filters !== undefined && Object.keys(options.filters).length > 0) {
      // Metadata alone is a valid narrowing — a caller may filter by source
      // without naming a layer. `buildFilter` turns each entry into a `must`
      // beside the permission constraint; there is no path from here to a
      // filter the caller assembled.
      narrow = { metadata: options.filters }
    }

    if (options.layers !== undefined && options.layers.length > 0) {
      const resolved = await this.layerIds(auth.orgId, options.layers)

      // Intersected with what the plan actually reaches, before deciding
      // whether to query at all.
      //
      // The filter would already return nothing for a layer this caller cannot
      // read — `must` on layer_id against a `should` that names other layers
      // matches no point. Doing it here as well closes a narrower hole: without
      // it, an unreadable-but-existing layer runs the query and an absent one
      // does not, so anything that makes the query path *fail* — the vector
      // store being down — separates the two. That is invariant I4 leaking
      // through a dependency outage, and it costs six lines to remove. It also
      // saves a round trip in the ordinary case.
      //
      // Not intersected when the plan carries `extraDocs`: those are documents
      // granted individually and they can sit in any layer, including one the
      // caller reaches no other way. Dropping such a layer here would answer
      // empty where the correct answer is "the documents you were granted".
      const permitted =
        plan.kind === 'scoped' && plan.extraDocs.length === 0
          ? resolved.filter((id) => plan.layers.includes(id))
          : resolved

      // Nothing the caller named is reachable. That covers a slug that does not
      // exist and one that does but sits outside their grants — and it has to,
      // because invariant I4 makes those the same answer. Empty results, no
      // error naming the layer, and no query.
      if (permitted.length === 0) return []

      narrow = { ...narrow, layers: permitted }
    }

    // The delegation's own narrowing, intersected last so nothing a caller
    // sends can widen it.
    //
    // Applied here rather than to the plan, and **not** intersected with
    // `plan.layers` on the way in: a document-scoped grant reaches a document in
    // a layer the plan does not list, and the person who narrowed this
    // delegation to layer L meant that document too if it is in L. As a `must`
    // beside the permission constraint the index answers that exactly, which is
    // also why this is not a post-filter — invariant 2 holds because the clause
    // is inside the traversal and `top_k` still returns k permitted results.
    // `read`, because this is the search path and there is no other verb it
    // could be asking about. A layer the person gave the application `write`
    // and not `read` is absent from this set, which is exactly rule 6: an
    // ingest-only layer is not searchable, and it never was for a principal
    // holding `write` alone either.
    const delegated = delegatedLayers(auth, 'read')
    if (delegated !== undefined) {
      const both = narrow?.layers === undefined ? [...delegated] : narrow.layers.filter((id) => delegated.includes(id))
      // The caller named layers and none of them survive the narrowing. Empty,
      // with no query and no error naming a layer — a delegation must not be a
      // way to learn which layers its user can reach.
      if (both.length === 0) return []
      narrow = { ...narrow, layers: both }
    }

    // One branch per model actually in scope.
    //
    // Almost always exactly one: an organization runs a single embedding model
    // and every layer is on it. Two while a reindex is part-way through, and
    // two for as long as an operator keeps layers on different providers.
    // Zero means the organization has no layers, or none the caller can reach,
    // and there is nothing to ask the index.
    const groups = this.groupsInScope(context.layers, plan, narrow)
    if (groups.length === 0) return []

    const branches = await Promise.all(
      groups.map(async (group) => {
        const [vector] = await this.deps.embedderFor(group.provider).embed([query])
        if (vector === undefined) {
          throw new Error(`the embedder for ${group.provider.model} returned no vector for the query`)
        }
        return {
          kind: 'dense' as const,
          using: group.vectorName,
          vector,
          // Confined to the layers on this model. A reindexed layer keeps its
          // old vector until the collection is rebuilt without it, so without
          // this it would match the other model's branch too and fusion would
          // rank it above everything for no reason but having been migrated.
          //
          // Only when there is more than one group: with a single model this
          // clause is every layer in the organization, which is a longer filter
          // that removes nothing.
          ...(groups.length > 1 ? { onlyLayers: group.layerIds } : {}),
        }
      }),
    )

    // The lexical branch, and there is exactly one of it however many embedding
    // models the organization runs.
    //
    // That asymmetry with the dense branches is the point rather than an
    // oversight. A dense branch is per model because a vector is only
    // comparable to vectors from the model that produced it, and a layer part
    // way through a reindex carries two — hence `onlyLayers`. BM25 has no
    // model: the same terms, the same hashes and the same slot for every layer
    // in the collection, so confining it would remove points the caller is
    // permitted to see for no reason at all.
    //
    // It carries no `onlyLayers` for the same reason and needs none: the shared
    // filter already holds the permission plan and the caller's `layers`
    // narrowing, and that filter is applied to every branch here by
    // `buildHybridQuery` rather than by any of them.
    //
    // A query of pure punctuation encodes to nothing, and a branch with no
    // dimensions matches no point — so it is left out rather than sent, which
    // keeps the empty case a question about the query rather than a prefetch
    // that quietly returns nothing.
    const lexical = encodeQuery(query)
    const withLexical: Branch[] = isEmpty(lexical)
      ? branches
      : [...branches, { kind: 'sparse' as const, using: SPARSE_VECTOR_NAME, vector: lexical }]

    // Off unless the deployment configured a reranker and the caller left it on.
    const reranking = this.deps.reranker !== undefined && options.rerank !== false

    const hits = await this.deps.vectors.search({
      orgId: auth.orgId,
      collection,
      plan,
      branches: withLexical,
      // Without a reranker this is passed through uncorrected: asking for more
      // and trimming would be a post-filter that also costs more.
      //
      // With one it is widened, and that is not the same thing. The trim a
      // reranker performs is on relevance over a set the index has already
      // filtered by permission, so it changes *which* permitted results come
      // back and never how many. See rerank.ts — the distinction is the whole
      // argument for this being allowed at all.
      topK: reranking ? Math.max(topK, this.deps.rerankCandidates ?? 50) : topK,
      // A `must` on layer_id inside the traversal, never a trim afterwards.
      // Narrowing a search is still a pre-filter: `top_k` comes back full from
      // the smaller set rather than being cut down from the larger one.
      ...(narrow === undefined ? {} : { narrow }),
    })

    // Invariant I1, checked again on the way out. Raises rather than filtering:
    // silently dropping the row would hide the bug that produced it.
    const checked = VectorStore.assertTenant(auth.orgId, hits)
    if (checked.length === 0) return []

    const candidates = await this.hydrate(auth.orgId, checked)
    const ranked = reranking ? await this.rerank(query, candidates, topK) : candidates

    // Last, because reranking scores the query against the text. Dropping it
    // earlier would rerank against nothing.
    return options.includeContent === false ? ranked.map((hit) => ({ ...hit, text: '' })) : ranked
  }

  /**
   * The organization's layers, grouped by the model they are indexed with.
   *
   * Restricted first to what this search can actually reach — the permission
   * plan, then the caller's own `layers` narrowing — so a query never embeds
   * against a provider whose layers contribute nothing. That is not only a
   * saving: an embedding endpoint that is down would otherwise fail a search
   * over layers that have no connection to it.
   *
   * A plan carrying `extraDocs` keeps every group. Documents granted
   * individually can sit in any layer, including one the caller reaches no
   * other way, so dropping a group here would answer empty where the correct
   * answer is "the documents you were granted".
   */
  private groupsInScope(
    layers: readonly {
      id: string
      vector_name: string
      provider_id: string
      endpoint: string
      model: string
      dimensions: number
      operator_endpoints?: readonly string[]
    }[],
    plan: QueryablePlan,
    narrow: Narrowing | undefined,
  ): readonly ModelGroup[] {
    const reachable = layers.filter((l) => {
      // Only the layer half narrows the branch set. A metadata restriction says
      // nothing about which models are in scope: it removes points inside the
      // query rather than removing layers from it.
      if (narrow?.layers !== undefined && !narrow.layers.includes(l.id)) return false
      if (plan.kind === 'all') return true
      if (plan.extraDocs.length > 0) return true
      return plan.layers.includes(l.id)
    })

    const byVector = new Map<string, { provider: EmbeddingProvider; layerIds: string[] }>()
    for (const layer of reachable) {
      // `vector_name` and `provider_id` have to agree, because the first says
      // which slot to search and the second says which model to embed the query
      // with. They disagreed once already — a reindex switched the vector and
      // left the provider behind — and the symptom was Qdrant refusing the
      // whole query on a dimension mismatch, which takes every *other* layer in
      // the organization down with it. Named here rather than left to arrive as
      // `Bad Request`, and raised rather than skipped: dropping the layer from
      // the branch set would answer a search with a silently smaller corpus.
      const expected = vectorName(layer.model, layer.dimensions)
      if (expected !== layer.vector_name) {
        throw new Error(
          `layer ${layer.id} names vector ${layer.vector_name} but its provider is ` +
            `${layer.model}/${layer.dimensions}, which is ${expected}. A reindex left the two ` +
            'out of step; the layer cannot be searched until they agree.',
        )
      }

      const group = byVector.get(layer.vector_name) ?? {
        provider: {
          id: layer.provider_id,
          endpoint: layer.endpoint,
          model: layer.model,
          dimensions: layer.dimensions,
          operatorOrigins: (layer.operator_endpoints ?? [])
            .map((e) => endpointOrigin(e))
            .filter((o): o is string => o !== undefined),
        },
        layerIds: [],
      }
      group.layerIds.push(layer.id)
      byVector.set(layer.vector_name, group)
    }

    return [...byVector].map(([vectorName, group]) => ({
      vectorName,
      provider: group.provider,
      layerIds: group.layerIds,
    }))
  }

  /**
   * Layer slugs to ids, within one organization.
   *
   * Scoped through `withOrg` like every other tenant read, so a slug belonging
   * to another organization resolves to nothing rather than to their layer. The
   * result is intersected with what the caller may reach by the filter itself —
   * the ids become a `must` and the permission constraint stays a `should`, so
   * a layer this caller cannot read contributes no results even when it
   * resolves here.
   *
   * Unknown slugs are dropped rather than reported. Answering "no such layer"
   * would separate "does not exist" from "you cannot see it", which is exactly
   * the distinction invariant I4 exists to prevent.
   */
  private async layerIds(orgId: string, slugs: readonly string[]): Promise<readonly string[]> {
    // Bounded, because this is an unauthenticated-shaped input on an
    // authenticated path: an array of ten thousand slugs is one query with ten
    // thousand parameters otherwise.
    const wanted = [...new Set(slugs.map((s) => s.trim().toLowerCase()).filter((s) => s !== ''))].slice(
      0,
      64,
    )
    if (wanted.length === 0) return []

    return withOrg(
      this.deps.pool,
      orgId,
      async (client) => {
        const { rows } = await client.query<{ id: string }>(
          'SELECT id FROM layers WHERE org_id = $1 AND slug = ANY($2::text[])',
          [orgId, wanted],
        )
        return rows.map((r) => r.id)
      },
      this.deps.role === undefined ? {} : { role: this.deps.role },
    )
  }

  /**
   * Reorder by cross-encoder score, or answer in fusion order and say so.
   *
   * The text comes from the hydration that had to happen anyway. A reranker
   * scores query against text, and the vector store holds no text — so the
   * order here is search, hydrate the candidates, rerank, cut. Hydrating fifty
   * rows rather than ten is one query with a wider `ANY($2)`, which is the cost
   * of the quality this buys.
   *
   * Failure answers with what fusion produced rather than raising. Reranking
   * decides ordering over candidates that were all permitted before it saw
   * them, so a reranker being down is a quality degradation and not a
   * permissions one — and making the product's central operation depend on an
   * optional model server would be the worse trade. It is reported, never
   * silent.
   */
  private async rerank(
    query: string,
    candidates: readonly SearchHit[],
    topK: number,
  ): Promise<readonly SearchHit[]> {
    const reranker = this.deps.reranker
    if (reranker === undefined) return candidates.slice(0, topK)

    try {
      const scores = await reranker.rank(
        query,
        candidates.map((c) => c.text),
      )
      return applyRanking(candidates, scores, topK)
    } catch (error) {
      this.deps.onRerankFailed?.(error)
      return candidates.slice(0, topK)
    }
  }

  /**
   * Turn hits into results a caller can read.
   *
   * The vector store holds no text — chunks live in Postgres, and the payload
   * carries only what the filter needs. Returning the payload as the result,
   * which is what happened before this existed, gave a caller identifiers and a
   * score and nothing to show a user, and shipped `acl_tags` and `acl_version`
   * along with it.
   *
   * This is a join and not a filter. The permitted set was decided inside the
   * index traversal and is not narrowed here — with one exception, stated
   * rather than left implicit: a chunk whose document has since been tombstoned
   * in Postgres has no row to join to and does not appear. That is invariant I5
   * enforced a second time on a different store, the same way row-level
   * security backs up invariant I1, and it can only ever remove a document that
   * is already meant to be gone.
   *
   * The order the index returned is kept. Postgres has no reason to preserve
   * it, and re-sorting by anything else here would be a reranking step nobody
   * asked for.
   */
  private async hydrate(orgId: string, hits: readonly Hit[]): Promise<readonly SearchHit[]> {
    const chunkIds = hits.map((h) => String(h.payload.chunk_id ?? h.id))

    const rows = await withOrg(
      this.deps.pool,
      orgId,
      async (client) => {
        const { rows } = await client.query<{
          chunk_id: string
          doc_id: string
          layer: string
          title: string | null
          text: string
        }>(
          // point_id, not chunks.id. The payload's `chunk_id` is the vector
          // store's point identifier — `chunks` keeps both, and they are
          // different values. Joining on the wrong one matches nothing and
          // returns an empty result set, which looks exactly like a permission
          // working correctly.
          HYDRATE_SQL,
          [orgId, chunkIds],
        )
        return rows
      },
      this.deps.role === undefined ? {} : { role: this.deps.role },
    )

    const byId = new Map(rows.map((r) => [r.chunk_id, r]))

    return hits
      .map((hit) => {
        const row = byId.get(String(hit.payload.chunk_id ?? hit.id))
        if (row === undefined) return undefined
        return {
          chunk_id: row.chunk_id,
          doc_id: row.doc_id,
          layer: row.layer,
          title: row.title,
          score: hit.score,
          text: row.text,
        }
      })
      .filter((r): r is SearchHit => r !== undefined)
  }

  /** Exposed so the filter can be inspected in tests without a vector store. */
  static filterFor(orgId: string, plan: Parameters<typeof buildFilter>[1]) {
    return buildFilter(orgId, plan)
  }
}

/**
 * The audit sink.
 *
 * Writes with the application role, which has INSERT and SELECT on
 * `audit_events` and neither UPDATE nor DELETE — revoked at the database level
 * by migration 0002, so a bug here cannot rewrite history and neither can
 * anyone holding these credentials.
 */
export class PostgresAudit implements AuditWriter {
  constructor(private readonly pool: Pool, private readonly role?: string) {}

  async write(given: AuditEvent): Promise<void> {
    const event = boundAuditEvent(given)
    const [actorType, actorId] = event.actor.split(':')
    await withOrg(
      this.pool,
      event.orgId,
      async (client) => {
        await client.query(
          // `surface` and `target` were literals in this statement — 'api' and
          // an empty object — so every MCP call was logged as REST and the
          // `gin (target)` index built for this indexed nothing. The columns
          // and the schema were right from the first migration; only the write
          // was not.
          `INSERT INTO audit_events
             (org_id, actor_type, actor_id, actor_label, action, surface, target, result, detail, request_id, client)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11)`,
          [
            event.orgId,
            actorType ?? 'unknown',
            /^[0-9a-f-]{36}$/i.test(actorId ?? '') ? actorId : null,
            event.actor,
            event.action,
            event.surface ?? 'api',
            JSON.stringify(event.target ?? {}),
            event.result,
            JSON.stringify(event.detail),
            event.requestId,
            // From the event, or from the request's scope where a port was
            // not wrapped by `withAuditSinks`. NULL for anything that did not
            // come through a connection — a console session, a service key.
            event.client ?? auditClient() ?? null,
          ],
        )
      },
      this.role === undefined ? {} : { role: this.role },
    )

    // Forwarding to a module's sinks is deliberately *not* here. It is
    // `withAuditSinks`, applied to whatever port a surface was handed, because
    // a sink wants every recorded event and not every event this adapter
    // happened to record.
  }
}

/**
 * An OpenAI-compatible embedding client.
 *
 * "Bring your own model" means this has to work against anything speaking that
 * shape, so the only thing assumed is `POST /embeddings` returning
 * `{ data: [{ embedding: number[] }] }`.
 */
export class HttpEmbedder implements Embedder {
  constructor(
    private readonly endpoint: string,
    private readonly model: string,
    private readonly dimensions: number,
    /** One query, one vector, and a caller waiting on it. */
    private readonly timeoutMs = 15_000,
    /** See `embedInBatches`. An endpoint refuses above its own limit. */
    private readonly batch: number = DEFAULT_EMBED_BATCH,
    /**
     * Origins fetched as written. Everything else is confined to the public
     * network at connect time. Constructed directly, the endpoint is the
     * caller's own; `pool` is what a tenant's row reaches, and it passes the
     * installation's origins and nothing of the tenant's.
     */
    private readonly trustedOrigins: readonly string[] = [endpointOrigin(endpoint) ?? ''],
  ) {}

  /**
   * One embedder per provider, built once and reused.
   *
   * Keyed on the provider's id, so an operator who edits an endpoint has to
   * restart — which is true of every other piece of configuration here, and the
   * alternative is a cache that has to be invalidated from a table nothing
   * watches.
   */
  static pool(
    timeoutMs?: number,
    batch: number = DEFAULT_EMBED_BATCH,
    /** `NACRE_EMBED_ALLOWED_HOSTS`: the operator's other internal embedders. */
    allowedOrigins: readonly string[] = [],
  ): (provider: EmbeddingProvider) => Embedder {
    const embedders = new Map<string, HttpEmbedder>()
    return (provider) => {
      const cached = embedders.get(provider.id)
      if (cached !== undefined) return cached
      const embedder = new HttpEmbedder(
        provider.endpoint,
        provider.model,
        provider.dimensions,
        timeoutMs ?? 15_000,
        batch,
        [...allowedOrigins, ...provider.operatorOrigins],
      )
      embedders.set(provider.id, embedder)
      return embedder
    }
  }

  async embed(texts: readonly string[]): Promise<readonly (readonly number[])[]> {
    if (texts.length === 0) return []

    // Bounded, because an endpoint refuses above its own limit rather than
    // splitting for you — TEI answers 413 above 32 by default. On this path
    // that is a search, and one query is one text, so the split almost never
    // fires here; it fires on the reindex path, which comes through the same
    // client with a layer's worth of chunks.
    const vectors = await embedInBatches(texts, this.batch, (input) => this.send(input))

    return vectors.map((v, i) => {
      if (!Array.isArray(v) || v.length !== this.dimensions || !v.every((n) => typeof n === 'number')) {
        throw new Error(
          `vector ${i} is not ${this.dimensions} numbers; the endpoint and ` +
            'NACRE_DEFAULT_EMBEDDING_DIM disagree, and the index would be built wrong',
        )
      }
      return v as number[]
    })
  }

  /** One request. The bound and the count checks are `embedInBatches`'. */
  private async send(texts: readonly string[]): Promise<readonly unknown[]> {
    // On the search path, so much tighter than the worker's: a caller is
    // waiting. Without any bound a wedged embedder held every search open for
    // undici's 300 s default, which exhausts the connection pool long before
    // anyone sees an error.
    const at = endpointUrl(this.endpoint, 'embeddings')
    // Through the egress guard: a tenant's endpoint is judged by the address
    // the socket actually connects to, so a name that rebinds between the row
    // being written and this request reaches nothing internal. Redirects are
    // refused on either path.
    const response = await egressFetch(
      at,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: this.model, input: texts }),
        signal: AbortSignal.timeout(this.timeoutMs),
      },
      { trustedOrigins: this.trustedOrigins },
    )

    if (!response.ok) {
      throw modelEndpointRefused('embedding', at, response.status, await endpointReason(response))
    }

    const body = (await boundedJson(
      response,
      embeddingResponseLimit(texts.length, this.dimensions),
    )) as { data?: { embedding?: unknown }[] }
    return (body.data ?? []).map((d) => d.embedding)
  }
}




/**
 * Queueing a document, with the write permission checked first.
 *
 * `write` is resolved, not `read`. Rule 6 is the whole reason this is a
 * separate resolve: an ingest-only service account has `write` and no `read`,
 * and a check that asked for `read` would refuse exactly the caller this
 * endpoint exists for. Asking for `admin` would refuse them too.
 */
export interface IngestDeps {
  readonly pool: Pool
  /** See `principalsFor`. Absent means recompute the closure every time. */
  readonly principalsCache?: PrincipalsCache
  /**
   * What takes a document out of results. Narrower than `VectorStore` on
   * purpose: the delete path has no business searching, and a port that could
   * would let a later change reach the index without a plan.
   */
  readonly tombstone: DocumentTombstone
  /**
   * Where document bytes go, when a deployment has object storage.
   *
   * Absent is the supported default and not a degraded mode: bytes then live in
   * `documents.source_ref`, which is what every deployment did before this. The
   * difference is what a Postgres dump weighs — with this set it holds
   * references, without it, every document in full.
   */
  readonly objects?: ObjectStore
  readonly role?: string
}

export interface ObjectStore {
  put(key: string, body: Uint8Array, contentType?: string): Promise<void>
  remove(key: string): Promise<void>
}

export interface DocumentTombstone {
  tombstone(collection: string, documentId: string): Promise<void>
}

export class NacreIngest implements Ingest {
  constructor(private readonly deps: IngestDeps) {}

  private get pool() {
    return this.deps.pool
  }

  private get scope() {
    return this.deps.role === undefined ? {} : { role: this.deps.role }
  }

  /** The layers this caller may write to, by slug. */
  private async writableLayer(
    client: import('pg').PoolClient,
    auth: AuthContext,
    layerSlug: string,
  ): Promise<{ readonly id: string; readonly denied: readonly string[] } | undefined> {
    const principals = await principalsFor(client, auth, this.deps.principalsCache)
    const grants = await loadGrants(client, auth.orgId, principals)
    const tree = await loadScopeTree(
      client,
      auth.orgId,
      grants.filter((g) => g.scope.type === 'document').map((g) => g.scope.id),
    )
    const plan = activeResolver().resolve(
      { orgId: auth.orgId, role: auth.role, principals, grants, tree, ...ceilingOf(auth) },
      'write',
    )
    if (plan.kind === 'none') return undefined

    // `FOR SHARE`, held for the rest of this transaction (writableLayer runs
    // inside `queue`'s own `withOrg` client). PostgresLayers.remove takes
    // `FOR UPDATE` on this same row before it locks any document, so the two
    // serialize: a delete already in flight blocks this SELECT until it
    // commits, after which `deleted_at IS NULL` correctly excludes the row;
    // an ingest already holding this lock blocks the delete's `FOR UPDATE`
    // until the ingest's upsert has committed, so the delete's own
    // document-locking SELECT sees the row it just wrote. Without this, a
    // delete reading the layer with no lock at all and an ingest checking it
    // with no lock at all could interleave so that a document commits live
    // into a layer the delete has already decided does not exist to tombstone.
    const { rows } = await client.query<{ id: string }>(
      `SELECT id FROM layers WHERE org_id = $1 AND slug = $2 AND deleted_at IS NULL FOR SHARE`,
      [auth.orgId, layerSlug],
    )
    const id = rows[0]?.id
    if (id === undefined) return undefined

    // Outside the delegation's narrowing is the same answer as not writable.
    // "The narrowing narrows scopes, never verbs" cuts both ways: a person who
    // restricted an application to one layer restricted what it can *put*
    // there too, and an ingest is the one verb where the layer arrives named
    // rather than being discovered by a query.
    if (!withinDelegation(auth, id, 'write')) return undefined

    // A layer that exists but is not writable and a layer that does not exist
    // return the same thing, so the caller cannot tell them apart.
    if (plan.kind === 'all') return { id, denied: [] }
    return plan.layers.includes(id) ? { id, denied: plan.deniedDocs } : undefined
  }

  /**
   * The write check alone, for an upload ticket: the same resolve `queue`
   * makes, and the same `false` for a layer that is not writable and one that
   * does not exist.
   */
  async writable(auth: AuthContext, layer: string): Promise<boolean> {
    return withOrg(
      this.pool,
      auth.orgId,
      async (client) => (await this.writableLayer(client, auth, layer)) !== undefined,
      this.deps.role === undefined ? {} : { role: this.deps.role },
    )
  }

  async queue(auth: AuthContext, request: IngestRequest): Promise<IngestOutcome | IngestRefused | undefined> {
    return withOrg(
      this.pool,
      auth.orgId,
      async (client) => {
        const writable = await this.writableLayer(client, auth, request.layer)
        if (writable === undefined) return undefined
        const layerId = writable.id

        // Here as well as where a ticket is minted, because every other way in
        // — JSON, multipart, the MCP tool — arrives at this function.
        const nameProblem = documentNameProblem(request.externalId, request.title)
        if (nameProblem !== undefined) return { refused: true, status: 400, reason: nameProblem }

        // Ingest is an update when the `external_id` is taken, so a deny on
        // that document applies here as it does to delete, retry and the
        // metadata patch. Asked before anything is stored, and of a deleted row
        // too, which this upsert would bring back. The refusal is the layer's
        // own: a denied document and one that does not exist look alike.
        if (writable.denied.length > 0) {
          const { rows: existing } = await client.query<{ id: string }>(
            'SELECT id FROM documents WHERE org_id = $1 AND layer_id = $2 AND external_id = $3',
            [auth.orgId, layerId, request.externalId],
          )
          if (existing[0] !== undefined && includesId(writable.denied, existing[0].id)) return undefined
        }

        const inline = request.content !== undefined
        const binary = request.bytes !== undefined
        if (binary && this.deps.objects === undefined) {
          // The handler refuses this at the edge, naming NACRE_S3_*; reaching
          // here means a second surface started passing bytes without the
          // check. Refusing keeps the invariant local: the bytes' only home is
          // the bucket, and there is no bucket.
          throw new Error('binary ingest requires object storage, and this deployment has none')
        }
        const source = binary ? undefined : inline ? (request.content as string) : (request.url as string)

        // For a binary source the hash is over the uploaded bytes — the worker
        // computes the same, so the upsert's idempotency semantics hold across
        // both halves: re-sending the same file is a no-op, a changed file
        // re-indexes. For text it stays over the text, which is the same
        // statement.
        //
        // For a `url` source it is over the URL string, and the worker
        // replaces it with the hash of the text it fetched — those never
        // match, so every re-send of the same URL trips the requeue predicate
        // and is a re-fetch. Deliberate, and stated in docs/api.md rather
        // than discovered from a bill: a reference's content is not knowable
        // at the door, re-sending the reference is the only way to ask for a
        // re-fetch, and skipping the re-embedding when the fetched text turns
        // out unchanged needs the payload-only metadata write that document
        // records as not built.
        const hash = binary
          ? createHash('sha256').update(request.bytes as Uint8Array).digest('hex')
          : createHash('sha256').update(source as string, 'utf8').digest('hex')

        // A module's ingest gate, after write is established and before anything
        // is stored, so a refusal leaves neither a row nor an object behind. No
        // gate registered is the open core admitting every document a caller may
        // write, which is what it did before this point existed. A refusal
        // becomes the handler's 4xx; it is not `undefined`, because that would
        // read as "unwritable" and hide the layer the caller just wrote against.
        const refusal = await admitIngest({
          orgId: auth.orgId,
          layerId,
          principal: auth.principal,
          role: auth.role,
          externalId: request.externalId,
          bytes: binary
            ? (request.bytes as Uint8Array).byteLength
            : new TextEncoder().encode(source as string).byteLength,
        })
        if (refusal !== undefined) {
          return { refused: true, status: refusal.status, reason: refusal.reason }
        }

        // Bytes to object storage before the row, never after.
        //
        // The reverse fails unrecoverably, which is the same argument the
        // delete path is ordered by: a row that names an object which was never
        // written is a document the worker fails on every attempt, forever,
        // with the API having answered `queued`. A PUT with no row is a stray
        // object at a deterministic key that the next ingest overwrites.
        //
        // Only for inline content. A `url` document is a reference already, and
        // copying somebody else's URL into our bucket at ingest time would be
        // a fetch on the request path — which is exactly what the worker does
        // later, with a timeout and a sandbox.
        let sourceType: 'inline' | 'url' | 's3' = binary ? 's3' : inline ? 'inline' : 'url'
        let sourceRef = source as string
        if (binary) {
          // A binary source has exactly one home. The bytes go up with their
          // real Content-Type, so a presigned GET later answers with the type
          // the caller sent rather than a lie a browser would act on.
          const key = documentKey(auth.orgId, layerId, request.externalId)
          await (this.deps.objects as ObjectStore).put(
            key,
            request.bytes as Uint8Array,
            request.contentType as string,
          )
          sourceRef = key
        } else if (inline && this.deps.objects !== undefined) {
          const key = documentKey(auth.orgId, layerId, request.externalId)
          await this.deps.objects.put(key, new TextEncoder().encode(source as string), 'text/plain')
          sourceType = 's3'
          sourceRef = key
        }

        const { rows } = await client.query<{ id: string; content_hash: string; status: string }>(
          `INSERT INTO documents
             (org_id, layer_id, external_id, source_type, source_ref, title, content_hash, metadata, content_type, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending')
           ON CONFLICT (layer_id, external_id) DO UPDATE SET
             -- Only touch the row when the content actually changed. A repeat
             -- with the same bytes must not re-queue work: every client that
             -- times out retries, and re-embedding is what that costs.
             source_ref   = CASE WHEN documents.content_hash IS DISTINCT FROM EXCLUDED.content_hash
                                 THEN EXCLUDED.source_ref ELSE documents.source_ref END,
             -- Moves with source_ref, under the same condition, because the
             -- two describe one value: the worker dispatches on the type to
             -- decide what the ref *is* (an object key, a URL, the text
             -- itself). It used to be written once at INSERT and never again,
             -- so a document first ingested by URL and re-sent inline kept
             -- 'url' against a ref that was now the whole document text — the
             -- worker asked the parser to fetch the text as a URL, forever —
             -- and one re-sent after the deployment gained a bucket kept
             -- 'inline' against an object key, indexing the key string as the
             -- document body and reporting it indexed.
             source_type  = CASE WHEN documents.content_hash IS DISTINCT FROM EXCLUDED.content_hash
                                 THEN EXCLUDED.source_type ELSE documents.source_type END,
             -- Moves with source_ref, under the same condition, because the
             -- two describe one value: the worker dispatches on the type to
             -- decide what the ref *is* (an object key, a URL, the text
             -- itself). It used to be written once at INSERT and never again,
             -- so a document first ingested by URL and re-sent inline kept
             -- 'url' against a ref that was now the whole document text — the
             -- worker asked the parser to fetch the text as a URL, forever —
             -- and one re-sent after the deployment gained a bucket kept
             -- 'inline' against an object key, indexing the key string as the
             -- document body and reporting it indexed.
             title        = COALESCE(EXCLUDED.title, documents.title),
             content_hash = EXCLUDED.content_hash,
             metadata     = EXCLUDED.metadata,
             -- The worker dispatches on this. A document re-sent as a different
             -- format carries a different hash too, so the status CASE below
             -- already re-queues it; this just keeps the row telling the truth.
             content_type = EXCLUDED.content_type,
             -- Metadata counts as a change, because it is written into the
             -- vector payload of every point and a filter reads it from there.
             -- Updating the row alone would leave the two disagreeing: the
             -- document would carry a tag it does not answer to, which is the
             -- silent shape of failure this repository keeps removing.
             --
             -- The cost is real — this re-embeds a document whose bytes did not
             -- change — and the cheaper path is a payload-only write like the
             -- ACL retag sweep does. Not built; docs/api.md says so rather than
             -- letting an operator discover it from a bill.
             -- A failed status is in the predicate now, and it is the half
             -- that was missing. A failure is not a property of the bytes: the
             -- embedder was unreachable, the parser refused a file that has
             -- since been fixed, the model server was restarting. Re-sending
             -- the same document is exactly how a caller retries once the cause
             -- is repaired, and without this it did nothing at all -- the row
             -- kept its old status and its old error text, while the response
             -- said queued. An operator read a three-day-old message and
             -- concluded the fix had not landed. Reported that way.
             --
             -- The predicate is one string used three times rather than three
             -- copies that have to agree; see REQUEUE above.
             status       = CASE WHEN ${REQUEUE} THEN 'pending' ELSE documents.status END,
             -- Reset with it, or the retry inherits a counter already at the
             -- attempt bound and fails on arrival, and the stale error outlives
             -- the run that replaced it.
             attempts     = CASE WHEN ${REQUEUE} THEN 0 ELSE documents.attempts END,
             error        = CASE WHEN ${REQUEUE} THEN NULL ELSE documents.error END,
             -- The collector's columns reset with the requeue, or a document
             -- that was deleted, purged and then re-ingested carries
             -- vectors_purged_at from its previous life — and the *next*
             -- delete never reaches the sweep, because claimPurgeable
             -- requires the column NULL. Tombstoned and leaked forever, on
             -- the second deletion of anything that was ever purged once.
             vectors_purged_at = CASE WHEN ${REQUEUE} THEN NULL ELSE documents.vectors_purged_at END,
             sweep_claimed_at  = CASE WHEN ${REQUEUE} THEN NULL ELSE documents.sweep_claimed_at END,
             -- The sixth column the predicate decides. A re-send is somebody
             -- asking for this document *now*, so it must not inherit a
             -- backoff the worker set on the attempt that failed — otherwise
             -- the response says queued and the document waits out a delay
             -- computed for a run the caller has just replaced.
             retry_after  = CASE WHEN ${REQUEUE} THEN NULL ELSE documents.retry_after END,
             -- And the lease. A pass still working on the version this replaces
             -- is fenced on it, so clearing it is what stops that pass writing
             -- the old content over the new. See ClaimLost in the worker.
             claimed_at   = CASE WHEN ${REQUEUE} THEN NULL ELSE documents.claimed_at END,
             deleted_at   = NULL,
             updated_at   = now()
           RETURNING id, content_hash, status`,
          [
            auth.orgId,
            layerId,
            request.externalId,
            sourceType,
            sourceRef,
            request.title ?? null,
            `sha256:${hash}`,
            JSON.stringify(request.metadata),
            binary ? (request.contentType as string) : 'text/plain',
          ],
        )

        const row = rows[0]
        if (row === undefined) throw new Error('the document upsert returned no row')

        return {
          documentId: row.id,
          jobId: row.id,
          unchanged: row.status === 'indexed',
        }
      },
      this.scope,
    )
  }

  async remove(auth: AuthContext, requested: string): Promise<boolean> {
    const documentId = canonicalId(requested)
    if (!/^[0-9a-f-]{36}$/i.test(documentId)) return false

    return withOrg(
      this.pool,
      auth.orgId,
      async (client) => {
        // The collection, from the column that owns it, inside the same
        // transaction as the permission check. Refusing rather than deleting
        // only in Postgres: a tombstone we cannot mirror into the index is a
        // document that stays searchable while the API reports it gone.
        const { rows: orgs } = await client.query<{ vector_collection: string }>(
          'SELECT vector_collection FROM organizations WHERE id = $1 AND deleted_at IS NULL',
          [auth.orgId],
        )
        const collection = orgs[0]?.vector_collection
        if (collection === undefined) return false

        const principals = await principalsFor(client, auth, this.deps.principalsCache)
        const grants = await loadGrants(client, auth.orgId, principals)
        const tree = await loadScopeTree(client, auth.orgId, [documentId])
        const plan = activeResolver().resolve(
          { orgId: auth.orgId, role: auth.role, principals, grants, tree, ...ceilingOf(auth) },
          'write',
        )
        if (plan.kind === 'none') return false

        // FOR UPDATE: the worker writes a document's points while holding this
        // row's lock, so taking it here first means a pass in flight finishes
        // before the points are flagged, and the flag then covers what it
        // wrote — rather than this flagging the old points while the new ones
        // arrive unflagged and stay searchable until the collector runs.
        const { rows } = await client.query<{ layer_id: string }>(
          `SELECT layer_id FROM documents
            WHERE org_id = $1 AND id = $2 AND deleted_at IS NULL
            FOR UPDATE`,
          [auth.orgId, documentId],
        )
        const layerId = rows[0]?.layer_id
        if (layerId === undefined) return false
        // The narrowing. A delegation restricted to one layer must not be able
        // to delete out of another, and this is a `write` path so rule 6 does
        // not help: the person's own `read` never came into it.
        if (!withinDelegation(auth, layerId, 'write')) return false
        if (plan.kind === 'scoped') {
          // deniedDocs first. `resolve` populates it precisely so a deny beats
          // an allow at any depth (rule 5), and checking only `layers` let a
          // document inside an allowed layer be deleted despite an explicit
          // deny on it. The read path already honoured this — buildFilter emits
          // must_not from the same list — so this was the write path drifting
          // away from the read path rather than a rule nobody had implemented.
          if (includesId(plan.deniedDocs, documentId)) return false
          if (!plan.layers.includes(layerId) && !includesId(plan.extraDocs, documentId)) return false
        }

        // The index first, then the row — the reverse of ingest, and the order
        // is the whole point.
        //
        // `deleted = false` is what the pre-filter tests, and that flag lives on
        // the points. Writing only the Postgres tombstone leaves the document in
        // every answer until the collector reaches it, which is precisely the
        // window invariant I5 forbids; the collector runs on a schedule measured
        // in minutes, so this is not a narrow race.
        //
        // Postgres-first also fails in the unrecoverable direction: the row says
        // deleted, so nothing queues the document for retagging or re-ingest,
        // and the only job that would ever touch its points again is the sweep —
        // which purges rather than repairs. Index-first fails the other way: the
        // points are marked, the row is not, the caller sees an error and
        // retries, and in the meantime the document is already invisible.
        await this.deps.tombstone.tombstone(collection, documentId)

        // A tombstone, not a delete, on this side too. Physical removal of the
        // points is the collector's job, and `deleted_at` is what puts the
        // document in its queue.
        await client.query(
          `UPDATE documents SET deleted_at = now(), updated_at = now()
            WHERE org_id = $1 AND id = $2`,
          [auth.orgId, documentId],
        )
        return true
      },
      this.scope,
    )
  }
}

/**
 * Ingest job status.
 *
 * The job id is the document id — ingest writes a row and the worker moves its
 * status, so there is no separate job table to drift out of step with it. That
 * also means the visibility rule is the document's: absent and another
 * organization's answer identically.
 */
export class PostgresJobs implements Jobs {
  constructor(
    private readonly pool: Pool,
    private readonly role?: string,
    /** See `principalsFor`. Absent means recompute the closure every time. */
    private readonly principalsCache?: PrincipalsCache,
  ) {}

  async read(auth: AuthContext, requested: string): Promise<Job | undefined> {
    const orgId = auth.orgId
    const jobId = canonicalId(requested)
    if (!/^[0-9a-f-]{36}$/i.test(jobId)) return undefined

    return withOrg(
      this.pool,
      orgId,
      async (client) => {
        // A job id is a document id, so this is the document read with a
        // different projection — and needs the same check. The status is a fact
        // about a document the caller may not be allowed to know exists.
        //
        // **`write` as well as `read`, and that is the point of this endpoint.**
        // Rule 6 says write does not imply read, and it still does not: what a
        // writer gets here is whether the document they sent was indexed, and a
        // reason if it was not. Never its text, never its title, never its
        // metadata — the projection below is the whole of it.
        //
        // Resolving only `read` made this unreachable for exactly the caller it
        // is for. An ingest-only service account is the principal the write
        // permission exists to describe, and it could hand over a document,
        // receive `queued`, and never be able to ask what became of it: the
        // document endpoint answers `404` to it correctly, and this one did too.
        // So every agent that ingested over MCP treated `queued` as success,
        // which is what a silent failure needs to become invisible.
        const context = await contextFor(client, auth, this.principalsCache)
        const resolver = activeResolver()
        const readable = resolver.resolve(context, 'read')
        const writable = resolver.resolve(context, 'write')
        if (readable.kind === 'none' && writable.kind === 'none') return undefined

        const { rows } = await client.query<{
          id: string
          status: string
          error: string | null
          chunk_count: number
          layer_id: string
        }>(
          `SELECT id, status, error, chunk_count, layer_id FROM documents
            WHERE org_id = $1 AND id = $2 AND deleted_at IS NULL`,
          [orgId, jobId],
        )

        const row = rows[0]
        if (row === undefined) return undefined

        // Reachable through either permission, checked independently. A caller
        // holding `read` on one layer and `write` on another sees the fate of
        // documents in both, and of nothing else.
        //
        // And inside the narrowing for that same permission, or a token
        // narrowed to L reads the fate of M's documents — T43.
        const reaches = (plan: ReturnType<typeof resolver.resolve>, permission: 'read' | 'write'): boolean => {
          if (!withinDelegation(auth, row.layer_id, permission)) return false
          if (plan.kind === 'none') return false
          if (plan.kind === 'all') return true
          if (includesId(plan.deniedDocs, jobId)) return false
          return plan.layers.includes(row.layer_id) || includesId(plan.extraDocs, jobId)
        }
        if (!reaches(readable, 'read') && !reaches(writable, 'write')) return undefined

        const status = (
          ['queued', 'parsing', 'embedding', 'indexed', 'failed'].includes(row.status)
            ? row.status
            : row.status === 'pending'
              ? 'queued'
              : 'queued'
        ) as Job['status']

        // Coarse on purpose. A percentage that moves smoothly would have to be
        // written by the pipeline on every chunk, which is a write per chunk to
        // make a progress bar prettier.
        const progress = status === 'indexed' ? 1 : status === 'failed' ? 0 : 0.5

        // Classified, not repeated. The stored string carries the embedding
        // endpoint's URL and whatever a sidecar wrote into its message, and the
        // caller here may be a third party acting through a delegation. What
        // they get is a reason they can branch on and a sentence about their
        // document; the raw text stays in Postgres and the worker's log, where
        // the operator is.
        const failure = row.error === null ? undefined : classifyIngestFailure(row.error)

        return {
          jobId: row.id,
          documentId: row.id,
          status,
          progress,
          chunkCount: Number(row.chunk_count),
          ...(failure === undefined ? {} : { reason: failure.reason, error: failure.message }),
        }
      },
      this.role === undefined ? {} : { role: this.role },
    )
  }
}

/**
 * Where the effective-principals cache is consulted, and the only place.
 *
 * `NACRE_ACL_CACHE_TTL` was validated at startup and read by nothing: the cache
 * in `packages/core/authz/cache.ts` was written, tested and never called, so
 * every request recomputed the transitive group closure. `docs/authz.md` went
 * further and described the cache as the reason T11 is satisfied *more strongly*
 * than specified — a claim about a code path that did not run.
 *
 * The safety of caching a permission input at all rests on one property, and it
 * is structural rather than temporal: **the key carries
 * `organizations.groups_version`**, which database triggers bump on every change
 * to `groups`, `group_members` and `grants`. A revoked grant is not served
 * stale, it is not served at all — the next request composes a different key.
 * Checked against a running database rather than read: create a group, add a
 * member, remove one, grant, revoke, delete the group; the version moved for
 * every one.
 *
 * So the TTL is a memory bound. It is not what makes revocation take effect,
 * and lowering it does not make anything safer.
 *
 * Absent cache means compute it. That is the pre-existing behaviour and it is
 * the slow direction, never the permissive one — which is also why
 * `cachedEffectivePrincipals` may swallow a Redis failure without touching
 * invariant I3: the fallback computes the same answer from the same rows.
 */
export interface PrincipalsCache {
  readonly store: CacheStore
  readonly ttlSeconds: number
}

async function principalsFor(
  client: import('pg').PoolClient,
  auth: AuthContext,
  cache: PrincipalsCache | undefined,
): Promise<ReadonlySet<import('@nacre.work/core').PrincipalRef>> {
  if (cache === undefined) {
    return effectivePrincipals(auth.principal, await PostgresGroupGraph.load(client, auth.orgId))
  }

  // In the same transaction as the grants that follow, so the key and the grant
  // set describe one instant. Read separately, there is a window where the
  // version says "fresh" about a set loaded before a change.
  const groupsVersion = await loadGroupsVersion(client, auth.orgId)
  return cachedEffectivePrincipals(
    {
      orgId: auth.orgId,
      principal: auth.principal,
      groupsVersion,
      ttlSeconds: cache.ttlSeconds,
    },
    cache.store,
    () => PostgresGroupGraph.load(client, auth.orgId),
  )
}

/** The per-request permission context, loaded once and asked several questions. */
export async function contextFor(
  client: import('pg').PoolClient,
  auth: AuthContext,
  cache?: PrincipalsCache,
): Promise<{
  orgId: string
  role: AuthContext['role']
  principals: ReadonlySet<import('@nacre.work/core').PrincipalRef>
  grants: readonly import('@nacre.work/core').Grant[]
  tree: import('@nacre.work/core').ScopeTree
  ceiling?: readonly import('@nacre.work/core').Permission[]
}> {
  const principals = await principalsFor(client, auth, cache)
  const grants = await loadGrants(client, auth.orgId, principals)
  const tree = await loadScopeTree(
    client,
    auth.orgId,
    grants.filter((g) => g.scope.type === 'document').map((g) => g.scope.id),
  )
  return { orgId: auth.orgId, role: auth.role, principals, grants, tree, ...ceilingOf(auth) }
}

/**
 * The delegation's permission ceiling, in the shape `ResolveInput` takes it.
 *
 * One function so the three places that build a resolve input cannot disagree,
 * and so adding a fourth is a compile error rather than a silently unbounded
 * token. `resolve` applies it before rule 3, which is the part that matters:
 * an `org_admin` reaches everything by role and by no grant at all, so a
 * ceiling consulted after that line would not bound the one principal it
 * exists for.
 */
/**
 * Whether a delegation's narrowing admits these scopes, for one permission.
 *
 * The narrowing was enforced wherever a layer id and a *document* meet — as a
 * `must` on search and as a refusal on the paths that hold one row — and not on
 * the paths that hold a layer id and no document: renaming and deleting a
 * layer, issuing, revoking and listing grants, starting a reindex, the
 * reference queries, a job's status and a reindex's. So a token a person
 * narrowed to L could delete M. T42 and T43.
 *
 * A workspace is admitted only where there is no narrowing at all: a grant on
 * one reaches every layer in it, so a narrowed token issuing one would widen
 * itself. A document is admitted through its layer, read in one statement for
 * the whole set. With no narrowing every scope is admitted and nothing is read.
 */
async function narrowingAdmits(
  client: PoolClient,
  auth: AuthContext,
  scopes: readonly { readonly type: string; readonly id: string }[],
  permission: import('@nacre.work/core').Permission,
): Promise<(scope: { readonly type: string; readonly id: string }) => boolean> {
  const admitted = delegatedLayers(auth, permission)
  if (admitted === undefined) return () => true
  const documentIds = scopes.filter((scope) => scope.type === 'document').map((scope) => scope.id)
  const layerOf = new Map<string, string>()
  if (documentIds.length > 0) {
    const { rows } = await client.query<{ id: string; layer_id: string }>(
      'SELECT id, layer_id FROM documents WHERE org_id = $1 AND id = ANY($2::uuid[])',
      [auth.orgId, documentIds],
    )
    for (const row of rows) layerOf.set(row.id, row.layer_id)
  }
  return (scope) => {
    if (scope.type === 'layer') return admitted.includes(scope.id)
    if (scope.type === 'document') {
      const layer = layerOf.get(scope.id)
      return layer !== undefined && admitted.includes(layer)
    }
    return false
  }
}

function ceilingOf(auth: AuthContext): { ceiling?: readonly import('@nacre.work/core').Permission[] } {
  const ceiling = auth.delegation?.permissions
  // `skill` stripped, because it is not a permission and `resolve` must never
  // be handed something it could mistake for one. A ceiling of `{skill}` alone
  // becomes `[]` — every verb refused — which is what a connection that may
  // only edit a layer's skill should get from every path but that one. See
  // skill-ceiling.ts.
  return ceiling === undefined ? {} : { ceiling: permissionsOf(ceiling) }
}

interface LayerRow {
  id: string
  slug: string
  name: string
  workspace_id: string
  description: string | null
  document_count: string
  failed_count: string
  created_at: Date
  /** Full precision, for the cursor. See `Position.createdAt`. */
  created_at_text: string
}

export class PostgresLayers implements Layers {
  constructor(
    private readonly pool: Pool,
    /**
     * Only to ask which named vectors the organization's collection has.
     *
     * A layer is created against a provider, and the provider decides which
     * named vector the layer's points go into. Qdrant fixes that set when the
     * collection is created and has no way to extend it, so a layer on a
     * provider the collection has no slot for is a layer whose every document
     * fails in the worker with `Not existing vector name` — after the API has
     * answered 202 and the row says `pending`. Checking here is what turns that
     * into a collection rebuild instead.
     */
    private readonly vectors: {
      vectorsOf(collection: string): Promise<Record<string, number>>
      /** Deleting a layer needs its points to stop matching; see `remove`. */
      tombstoneLayer(collection: string, layerId: string): Promise<void>
    },
    private readonly role?: string,
    /** See `principalsFor`. Absent means recompute the closure every time. */
    private readonly principalsCache?: PrincipalsCache,
  ) {}

  private get scope() {
    return this.role === undefined ? {} : { role: this.role }
  }

  /**
   * The layers this caller may read.
   *
   * Narrowed by the plan in SQL rather than fetched and filtered afterwards.
   * This is a listing rather than a search, so a post-filter here would not
   * break invariant I2 — but writing it the other way keeps one habit for both
   * and removes the question of which endpoints are allowed to be sloppy.
   */
  async list(auth: AuthContext, page?: Page): Promise<PageResult<Layer>> {
    return withOrg(
      this.pool,
      auth.orgId,
      async (client) => {
        const context = await contextFor(client, auth, this.principalsCache)
        const resolver = activeResolver()
        const plan = resolver.resolve(context, 'read')
        if (plan.kind === 'none') return { items: [], nextCursor: null }

        // The delegation's narrowing, intersected with the plan before the
        // statement rather than applied to its rows. A delegation narrowed to
        // layer L whose person also reads M used to be listed M — its name, its
        // description and how many documents are in it — which is "something
        // from M", and T20 says nothing. The search path has said in its own
        // words that a delegation must not be a way to learn which layers its
        // person reaches; this is the same rule on the catalog. T40.
        const narrowing = delegatedLayers(auth, 'read')
        const ids: readonly string[] | undefined =
          narrowing === undefined
            ? plan.kind === 'all' ? undefined : plan.layers
            : plan.kind === 'all' ? narrowing : plan.layers.filter((id) => narrowing.includes(id))
        if (ids !== undefined && ids.length === 0) return { items: [], nextCursor: null }

        // What this caller may do on each layer, from the same context the
        // listing was resolved with. The consent screen offers "edit this
        // layer's skill" only where the person holds `admin`, and the Layers
        // screen should offer Delete only there too — both used to have to
        // guess, and a guess that offers a control the server refuses is the
        // defect `GET /v1/auth/methods` exists against.
        //
        // Each verb resolved separately and then narrowed per verb, because
        // rule 6 makes them unordered and a per-layer ceiling may admit one
        // and not the other.
        const plans = {
          read: plan,
          write: resolver.resolve(context, 'write'),
          admin: resolver.resolve(context, 'admin'),
        } as const
        const holds = (layerId: string): Permission[] =>
          (['read', 'write', 'admin'] as const).filter((p) => {
            const reached = plans[p]
            if (reached.kind === 'none') return false
            if (reached.kind === 'scoped' && !reached.layers.includes(layerId)) return false
            return withinDelegation(auth, layerId, p)
          })

        // The count comes from the same statement. It is what a catalog is
        // for — an agent choosing where to search, or a person deciding
        // whether a layer is worth opening — and the MCP catalog has always
        // carried it, so a REST client had to be told to use MCP for that.
        //
        // Excludes `plan.deniedDocs`, which is empty on every core-only
        // installation — the core refuses to issue a deny rule at all — and
        // populated once a module that issues document-scoped denies (such
        // as `acl-advanced`) is loaded. Without this, a caller denied one
        // document in a layer it may otherwise read was told the document
        // exists and whether it failed, from the one surface a deny is
        // supposed to make it indistinguishable from "does not exist" (I4):
        // `PostgresDocuments.read` already subtracts the same set for a
        // single document, and a count is a small disclosure and still a
        // disclosure.
        // `created_at::text` beside `created_at`, and the cursor is built from
        // it. See `Position.createdAt` — a timestamp that has been through a
        // JavaScript `Date` is truncated to milliseconds, and a truncated bound
        // matches the row it came from all over again.
        const denied = plan.kind === 'scoped' ? [...plan.deniedDocs] : []
        const projection = (deniedParam: number) => `l.id, l.slug, l.name, l.workspace_id, l.description, l.created_at,
              l.created_at::text AS created_at_text,
              (SELECT count(*) FROM documents d
                WHERE d.layer_id = l.id AND d.deleted_at IS NULL
                  AND NOT (d.id = ANY($${deniedParam}::uuid[]))) AS document_count,
              (SELECT count(*) FROM documents d
                WHERE d.layer_id = l.id AND d.deleted_at IS NULL
                  AND d.status = 'failed'
                  AND NOT (d.id = ANY($${deniedParam}::uuid[]))) AS failed_count`

        // Ordered by (created_at, id) rather than by slug, because that is the
        // cursor's sort key and a page has to be stable under inserts. Sorting
        // by a mutable column would move rows between pages when one is renamed.
        const order = 'ORDER BY l.created_at, l.id'
        const after = page?.after
        const seek = after === undefined ? '' : ' AND (l.created_at, l.id) > ($3::timestamptz, $4::uuid)'
        const cap = page === undefined ? '' : ` LIMIT ${page.limit}`

        // `denied` is always the last bound parameter, on both branches —
        // appended rather than threaded through the seek clause's own
        // numbering above, so a cursor page keeps the exact SQL it had
        // before this.
        const { rows } =
          ids === undefined
            ? await client.query<LayerRow>(
                `SELECT ${projection(after === undefined ? 2 : 4)} FROM layers l
                  WHERE l.org_id = $1 AND l.deleted_at IS NULL${seek.replace('$3', '$2').replace('$4', '$3')}
                  ${order}${cap}`,
                after === undefined
                  ? [auth.orgId, denied]
                  : [auth.orgId, after.createdAt, after.id, denied],
              )
            : await client.query<LayerRow>(
                `SELECT ${projection(after === undefined ? 3 : 5)} FROM layers l
                  WHERE l.org_id = $1 AND l.deleted_at IS NULL AND l.id = ANY($2::uuid[])${seek}
                  ${order}${cap}`,
                after === undefined
                  ? [auth.orgId, [...ids], denied]
                  : [auth.orgId, [...ids], after.createdAt, after.id, denied],
              )

        const layers = rows.map((r) => ({
          id: r.id,
          slug: r.slug,
          name: r.name,
          workspaceId: r.workspace_id,
          description: r.description ?? '',
          documentCount: Number(r.document_count),
          failedCount: Number(r.failed_count),
          permissions: holds(r.id),
          createdAt: r.created_at.toISOString(),
        }))

        return pageOf(layers, page, (l, i) => ({
          createdAt: (rows[i] as LayerRow).created_at_text,
          id: l.id,
        }))
      },
      this.scope,
    )
  }

  async update(
    auth: AuthContext,
    layerId: string,
    input: { name?: string; description?: string },
  ): Promise<boolean> {
    return updateLayer(this.pool, auth, layerId, input, this.role, this.principalsCache)
  }

  async remove(auth: AuthContext, layerId: string): Promise<boolean> {
    if (!/^[0-9a-f-]{36}$/i.test(layerId)) return false

    return withOrg(
      this.pool,
      auth.orgId,
      async (client) => {
        // The collection from the column that owns it, in the same transaction
        // as the check — the same reason the document delete reads it here
        // rather than deriving `org_${slug}`. A tombstone we cannot mirror into
        // the index is a layer that stays searchable while the API says it is
        // gone.
        const { rows: orgs } = await client.query<{ vector_collection: string }>(
          'SELECT vector_collection FROM organizations WHERE id = $1 AND deleted_at IS NULL',
          [auth.orgId],
        )
        const collection = orgs[0]?.vector_collection
        if (collection === undefined) return false

        const context = await contextFor(client, auth, this.principalsCache)

        // `FOR UPDATE`, before the documents below are locked and before an
        // ingest's own `FOR SHARE` on this same row (writableLayer,
        // NacreIngest.queue) can land. Without it, a check-then-act race let
        // an ingest's upsert commit into a layer after this read had already
        // decided the layer was live, landing a live document the sweep
        // below never sees because it only locked the documents that
        // existed at that moment.
        const { rows } = await client.query<{ workspace_id: string }>(
          `SELECT workspace_id FROM layers
            WHERE org_id = $1 AND id = $2 AND deleted_at IS NULL FOR UPDATE`,
          [auth.orgId, layerId],
        )
        const workspaceId = rows[0]?.workspace_id
        if (workspaceId === undefined) return false

        // Admin on the workspace, exactly as renaming asks. Checked after the
        // lookup so a caller who may not administer it gets the same answer
        // whether or not the layer exists. And the layer inside the
        // narrowing, or a token narrowed to L deletes M — T42.
        if (!referenceAllows(context, { type: 'workspace', id: workspaceId }, 'admin')) return false
        if (!withinDelegation(auth, layerId, 'admin')) return false

        // The index first, then the rows — the same order the document delete
        // uses and for the same reason. One `setPayload` filtered on layer_id,
        // not a loop: a layer holds an unbounded number of documents, and a
        // per-document round trip would put that count on the request and
        // leave a half-invisible layer if it failed partway.
        //
        // The rows locked first, as the document delete locks its one: a pass
        // writing one of these documents' points holds that row, so this waits
        // for it and the flag then covers what it wrote. Without the lock a
        // pass in flight lands its points after the flag, unflagged.
        await client.query(
          `SELECT id FROM documents WHERE org_id = $1 AND layer_id = $2 AND deleted_at IS NULL
            ORDER BY id FOR UPDATE`,
          [auth.orgId, layerId],
        )
        await this.vectors.tombstoneLayer(collection, layerId)

        // Every document row, so the collector has its queue — it claims on
        // `documents.deleted_at`, which is what turns this into reclaimed
        // points and reclaimed bucket objects later. One statement.
        await client.query(
          `UPDATE documents SET deleted_at = now(), updated_at = now()
            WHERE org_id = $1 AND layer_id = $2 AND deleted_at IS NULL`,
          [auth.orgId, layerId],
        )

        await client.query(
          `UPDATE layers SET deleted_at = now() WHERE org_id = $1 AND id = $2`,
          [auth.orgId, layerId],
        )

        // Grants naming this layer. They resolve to nothing once the scope is
        // gone, so this changes no answer — it stops `GET /v1/grants` listing
        // rows that point at something a reader cannot look up. The trigger on
        // `grants` bumps `groups_version`, so the principals cache invalidates
        // itself rather than needing to be told.
        await client.query(
          `DELETE FROM grants WHERE org_id = $1 AND scope_type = 'layer' AND scope_id = $2`,
          [auth.orgId, layerId],
        )

        return true
      },
      this.role === undefined ? {} : { role: this.role },
    )
  }

  async create(
    auth: AuthContext,
    input: { workspaceId: string; slug: string; name: string; providerId?: string },
  ): Promise<LayerOutcome> {
    if (!/^[0-9a-f-]{36}$/i.test(input.workspaceId)) return { kind: 'denied' }

    return withOrg(
      this.pool,
      auth.orgId,
      async (client) => {
        const context = await contextFor(client, auth, this.principalsCache)

        // `referenceAllows` and not `resolve`: the question is "may they
        // administer this one workspace", which is what the reference answers
        // directly. Reading it out of a flattened plan would mean inferring a
        // workspace permission from the layers it happens to contain — and an
        // empty workspace contains none.
        if (!referenceAllows(context, { type: 'workspace', id: input.workspaceId }, 'admin')) {
          return { kind: 'denied' }
        }
        // A narrowed token creates nothing: the layer it would make is one no
        // narrowing written before it can name. T42.
        if (delegatedLayers(auth, 'admin') !== undefined) return { kind: 'denied' }

        // Checked after the permission, so a caller who may not administer the
        // workspace gets the same answer whether or not it exists.
        const { rows: workspaces } = await client.query<{ id: string }>(
          `SELECT id FROM workspaces WHERE org_id = $1 AND id = $2 AND deleted_at IS NULL`,
          [auth.orgId, input.workspaceId],
        )
        if (workspaces[0] === undefined) return { kind: 'denied' }

        // The caller's choice, or the organization's if there is no ambiguity.
        //
        // `ORDER BY org_id NULLS LAST LIMIT 1` was the whole of this, which is
        // fine while an organization has one provider and arbitrary the moment
        // it has two — two rows with the same non-null `org_id` come back in
        // whatever order the database felt like, so the model a layer was
        // created against was a coin toss with no way for the caller to call
        // it. Now they can, and where they do not, an ambiguous choice is
        // refused rather than guessed.
        const { rows: providers } = await client.query<{
          id: string
          model: string
          dimensions: number
          own: boolean
        }>(
          `SELECT id, model, dimensions, (org_id IS NOT NULL) AS own
             FROM embedding_providers
            WHERE (org_id = $1 OR org_id IS NULL)
              AND ($2::uuid IS NULL OR id = $2::uuid)
            ORDER BY org_id NULLS LAST, id`,
          [auth.orgId, input.providerId ?? null],
        )

        if (input.providerId !== undefined && providers[0] === undefined) {
          return {
            kind: 'provider',
            detail: 'No embedding provider with that id is available to this organization.',
          }
        }

        const own = providers.filter((p) => p.own)
        if (input.providerId === undefined && own.length > 1) {
          return {
            kind: 'provider',
            detail:
              `This organization has ${own.length} embedding providers, so which one a layer ` +
              "is indexed with is not implied. Name it with 'provider_id'.",
          }
        }

        const provider = own[0] ?? providers[0]
        if (provider === undefined) {
          throw new Error('no embedding provider is configured; a layer cannot be created without one')
        }

        // Derived, never a literal. The worker writes points to the vector this
        // column names and search looks for the one the configuration derives;
        // a layer created with a placeholder here indexes into a vector the
        // collection does not have, which fails every upsert with `Bad
        // Request` and would return nothing even if it did not.
        const vector = vectorName(provider.model, provider.dimensions)

        // Does the collection have room for this model?
        //
        // Usually yes: `init` creates the collection and the global provider
        // from the same configuration, so every layer lands on the slot that is
        // already there. An operator who adds a second provider is the case
        // this exists for — `embedding_providers` has carried an `org_id` and a
        // documented "NULL = global default" since the first migration, and a
        // layer created against an organization's own provider used to accept
        // documents and fail every one of them, forever, with the API reporting
        // `queued` throughout.
        const { rows: orgs } = await client.query<{ vector_collection: string }>(
          'SELECT vector_collection FROM organizations WHERE id = $1 AND deleted_at IS NULL',
          [auth.orgId],
        )
        const collection = orgs[0]?.vector_collection
        if (collection === undefined) return { kind: 'denied' }

        const present = await this.vectors.vectorsOf(collection)
        // A copy in flight if the slot is missing. The layer is created either
        // way — it is a real layer with a real provider — and the worker holds
        // its documents at `pending` until the collection that can hold them
        // exists. See `claimNext`.
        //
        // Reusing the reindex's own state rather than inventing a second
        // mechanism: this *is* the copy phase of a reindex, with no documents
        // to re-embed afterwards, so `finishCopy` and `finishReindexIfDone`
        // close it out with nothing added.
        const state =
          vector in present
            ? null
            : toStateJson({
                status: 'running',
                phase: 'copying',
                shadowVector: vector,
                providerId: provider.id,
                startedAt: new Date().toISOString(),
                total: 0,
                done: 0,
                failed: 0,
              })

        const { rows } = await client.query<{
          id: string
          slug: string
          name: string
          workspace_id: string
          description: string | null
          created_at: Date
        }>(
          `INSERT INTO layers (org_id, workspace_id, slug, name, provider_id, vector_name, reindex_state)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT DO NOTHING
           RETURNING id, slug, name, workspace_id, description, created_at`,
          [auth.orgId, input.workspaceId, input.slug, input.name, provider.id, vector, state],
        )

        const row = rows[0]
        // ON CONFLICT DO NOTHING returns nothing, and by here the caller has
        // already proved admin on the workspace — so the only way to get here
        // is a slug already in use.
        if (row === undefined) return { kind: 'conflict' }

        return {
          kind: 'created',
          layer: {
            id: row.id,
            slug: row.slug,
            name: row.name,
            workspaceId: row.workspace_id,
            description: row.description ?? '',
            // Just created, so this is a fact rather than a query.
            documentCount: 0,
            // A layer created a moment ago has nothing in it to have failed.
            failedCount: 0,
            // Creating one took `admin` on its workspace, which reaches all
            // three verbs on everything inside it — so what is left to ask is
            // what this token may exercise, and a layer created a moment ago is
            // in no delegation's narrowing yet.
            permissions: (['read', 'write', 'admin'] as const).filter(
              (p) => delegationPermits(auth, p) && withinDelegation(auth, row.id, p),
            ),
            createdAt: row.created_at.toISOString(),
          },
        }
      },
      this.scope,
    )
  }
}

/**
 * Workspaces.
 *
 * The missing link in the API's own flow: creating a layer takes a
 * `workspace_id`, and until this existed the only way to have one was the line
 * `init` printed. `docs/quickstart.md` said as much — "the workspace id is the
 * one `init` printed" — so a second administrator, a client library, or anyone
 * who closed that terminal had no way forward that did not involve reading the
 * database directly.
 */
/**
 * Embedding providers, which had no API at all.
 *
 * `init` wrote one row and nothing else ever did, so a deployment had exactly
 * one model and the documented way to add a second was `psql` — the shape this
 * repository has closed twice before, at the workspace listing and at
 * `/v1/users`. The capability was already built everywhere else: the schema has
 * carried `embedding_providers.org_id` since migration 0001, and the search
 * path, the worker and the reindex machinery were all taught to honour it.
 *
 * The **database** narrows both operations and this class does not repeat it.
 * `org_isolation` (0002) shows a caller their own organization's rows and the
 * installation default; the three restrictive policies from 0019 require a
 * write to name the caller's own organization, so a tenant cannot create,
 * change or remove the global row whatever this code passes.
 */
export class PostgresEmbeddingProviders implements EmbeddingProviders {
  constructor(
    private readonly pool: Pool,
    private readonly role?: string,
    /** Extra internal embedder origins an operator trusts, from
     * `NACRE_EMBED_ALLOWED_HOSTS`. Combined with the global provider rows. */
    private readonly allowedHosts: readonly string[] = [],
    /** Whether an `org_admin` may create a provider at all
     * (`NACRE_EMBED_TENANT_PROVIDERS`). False on a managed platform, where the
     * whole tenant-endpoint surface — and its SSRF — is turned off. */
    private readonly tenantProviders: boolean = true,
    /** A DNS resolver seam, so a test can rule on an endpoint without a
     * network. Production uses `dns.lookup` through the guard's default. */
    private readonly resolver?: AddressResolver,
  ) {}

  async list(auth: AuthContext): Promise<readonly EmbeddingProviderView[]> {
    return withOrg(
      this.pool,
      auth.orgId,
      async (client) => {
        // The installation default last. It is the one every layer starts on,
        // so it is the least interesting entry in a list somebody opened to
        // find the model they added.
        //
        // The organization is named here as well as in the policy: a
        // connection that owns the tables is bound by no policy, and this
        // listing then named every tenant's providers to any member of one.
        const { rows } = await client.query<{
          id: string
          name: string
          model: string
          dimensions: number
          org_id: string | null
        }>(
          `SELECT id, name, model, dimensions, org_id
             FROM embedding_providers
            WHERE org_id IS NULL OR org_id = $1
            ORDER BY org_id IS NULL, name`,
          [auth.orgId],
        )
        return rows.map((r) => ({
          id: r.id,
          name: r.name,
          model: r.model,
          dimensions: Number(r.dimensions),
          isDefault: r.org_id === null,
        }))
      },
      this.role === undefined ? {} : { role: this.role },
    )
  }

  async create(
    auth: AuthContext,
    input: { name: string; endpoint: string; model: string; dimensions: number },
  ): Promise<EmbeddingProviderOutcome> {
    // On a managed platform this whole surface is off: a tenant does not
    // configure embedding, and the route answers `404` as if it did not exist.
    // Checked before the role, so the disabled case is one answer whoever asks.
    if (!this.tenantProviders) return { kind: 'denied' }
    if (!administers(auth)) return { kind: 'denied' }

    // The egress guard, before the row is written. The worker POSTs every
    // chunk of every document in a layer to this endpoint, so an
    // unconstrained one is an exfiltration channel: an org_admin could name
    // the cloud metadata address or an internal service and read the reply
    // back as document text. The trusted internal embedders are the
    // installation's own — the global (NULL-org) provider rows `init`
    // seeds from `NACRE_DEFAULT_EMBEDDING_ENDPOINT` — and `org_isolation`
    // lets a tenant read those and only those. Anything else must be a
    // public https address. See `admitEmbeddingEndpoint`.
    //
    // Outside the transaction below: resolving a name waits on somebody
    // else's DNS server, which must not be holding a database connection.
    const globals = await withOrg(
      this.pool,
      auth.orgId,
      async (client) =>
        (await client.query<{ endpoint: string }>(`SELECT endpoint FROM embedding_providers WHERE org_id IS NULL`))
          .rows,
      this.role === undefined ? {} : { role: this.role },
    )
    const allowed = [
      ...this.allowedHosts,
      ...globals.map((g) => endpointOrigin(g.endpoint)).filter((o): o is string => o !== undefined),
    ]
    const verdict = await admitEmbeddingEndpoint(input.endpoint, allowed, this.resolver)
    if (verdict !== 'ok') return { kind: 'refused', reason: verdict.refused }

    return withOrg(
      this.pool,
      auth.orgId,
      async (client) => {
        // `auth.orgId` and never NULL, so a tenant cannot write the global
        // default. The restrictive policy refuses it anyway — this is the
        // application saying the same thing, because a statement that relies
        // only on a policy is one nobody reading it can check.
        const { rows } = await client.query<{
          id: string
          name: string
          model: string
          dimensions: number
        }>(
          `INSERT INTO embedding_providers (org_id, name, endpoint, model, dimensions)
           VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT DO NOTHING
           RETURNING id, name, model, dimensions`,
          [auth.orgId, input.name, input.endpoint, input.model, input.dimensions],
        )
        const row = rows[0]
        // By here the caller has proved they administer the organization, so
        // there is nothing about visibility left to protect: a name already in
        // use is a fact about the resource, and 409 says so.
        if (row === undefined) return { kind: 'conflict' }

        return {
          kind: 'created',
          provider: {
            id: row.id,
            name: row.name,
            model: row.model,
            dimensions: Number(row.dimensions),
            isDefault: false,
          },
        }
      },
      this.role === undefined ? {} : { role: this.role },
    )
  }

  async remove(auth: AuthContext, id: string): Promise<EmbeddingProviderRemoval> {
    // Same switch as create: with the surface off, a tenant does not touch
    // providers at all, and the route answers `404`.
    if (!this.tenantProviders) return 'unreachable'
    if (!administers(auth)) return 'unreachable'
    if (!/^[0-9a-f-]{36}$/i.test(id)) return 'unreachable'

    return withOrg(
      this.pool,
      auth.orgId,
      async (client) => {
        // `org_id = auth.orgId` and never NULL, so a tenant cannot delete the
        // global default even though `org_isolation` lets them read it: the row
        // is invisible to this DELETE, which returns nothing, which is
        // `unreachable`.
        try {
          const { rowCount } = await client.query(
            `DELETE FROM embedding_providers WHERE org_id = $1 AND id = $2`,
            [auth.orgId, id],
          )
          return (rowCount ?? 0) > 0 ? 'removed' : 'unreachable'
        } catch (error) {
          // `layers.provider_id` references this with no cascade, so a provider
          // a layer still names raises 23503. That is a fact about the
          // resource, not about visibility, so it is `in-use` (409) and not a
          // 500.
          if (error instanceof Error && 'code' in error && error.code === '23503') {
            return 'in-use'
          }
          throw error
        }
      },
      this.role === undefined ? {} : { role: this.role },
    )
  }
}

export class PostgresWorkspaces implements Workspaces {
  constructor(
    private readonly pool: Pool,
    private readonly role?: string,
    /** See `principalsFor`. Absent means recompute the closure every time. */
    private readonly principalsCache?: PrincipalsCache,
  ) {}

  private get scope() {
    return this.role === undefined ? {} : { role: this.role }
  }

  /**
   * The workspaces this caller can reach, newest last, cursor-paged.
   *
   * Two ways to reach one, and the second is the reason this endpoint had to
   * exist at all:
   *
   * 1. it holds a layer the read plan reaches — the ordinary case, and the same
   *    narrowing the layer listing does;
   * 2. the caller holds a grant on the workspace itself. An **empty** workspace
   *    has no layers to be reached through, so without this an administrator
   *    who had just been granted one could not see it, and therefore could not
   *    create the first layer in it. That is the exact deadlock this endpoint
   *    is here to break.
   *
   * Filtered in memory rather than in SQL because the second rule is the
   * resolver's to answer, not a join's, and an organization has tens of
   * workspaces rather than thousands. The listing is narrowed before it is
   * paged — a page assembled first and filtered second would leak the count.
   */
  async list(auth: AuthContext, page?: Page): Promise<PageResult<Workspace>> {
    return withOrg(
      this.pool,
      auth.orgId,
      async (client) => {
        const context = await contextFor(client, auth, this.principalsCache)

        // No early return on `plan.kind === 'none'`, and that is the whole
        // point of this endpoint.
        //
        // `resolve` flattens a grant set to the layers it reaches, so a
        // principal whose only grant is `admin` on an **empty** workspace
        // resolves to `none` — there are no layers for it to name. Bailing out
        // here left exactly that caller unable to list the workspace they
        // administer, and therefore unable to create the first layer in it,
        // which is the deadlock this endpoint was added to break. It was
        // written that way first and caught by running it.
        const plan = activeResolver().resolve(context, 'read')

        // Seek and limit in SQL.
        //
        // Neither was here: the statement fetched every workspace in the
        // organization, ignored `page.after` entirely, and handed the whole
        // list to `pageOf` — which then answered "there is another page"
        // because the list was at least as long as the limit. So
        // `GET /v1/workspaces` returned the same complete list on every page
        // and never terminated, and a client following `next_cursor` looped
        // forever. Found by a test that walked the listing one item at a time.
        const after = page?.after
        const seek = after === undefined ? '' : ' AND (w.created_at, w.id) > ($2::timestamptz, $3::uuid)'
        // No LIMIT: the filter below removes rows the caller may not reach,
        // and a cursor taken from a removed row would hand its id to them.
        // Workspaces are few — an administrator creates each one.

        const { rows } = await client.query<{
          id: string
          slug: string
          name: string
          created_at: Date
          /** Full precision, for the cursor. See `Position.createdAt`. */
          created_at_text: string
          layer_ids: string[] | null
        }>(
          `SELECT w.id, w.slug, w.name, w.created_at, w.created_at::text AS created_at_text,
                  (SELECT array_agg(l.id) FROM layers l
                    WHERE l.workspace_id = w.id AND l.deleted_at IS NULL) AS layer_ids
             FROM workspaces w
            WHERE w.org_id = $1 AND w.deleted_at IS NULL${seek}
            ORDER BY w.created_at, w.id`,
          after === undefined ? [auth.orgId] : [auth.orgId, after.createdAt, after.id],
        )

        // The delegation's narrowing, the same rule T40 puts on the layer
        // catalog: a delegation narrowed to layer L whose person also reaches
        // workspace M used to be listed M anyway — its slug, its name, its
        // layer count and, for an org_admin person, read/write/admin on it —
        // which is "something from M" by the catalog's own test. Narrowed,
        // the workspace-grant branch is skipped outright: that branch exists
        // for a workspace with no layers yet, and a narrowing only ever names
        // layers, so it can never admit a workspace through that door.
        const narrowing = delegatedLayers(auth, 'read')
        const reachesLayer = (id: string): boolean =>
          plan.kind === 'all' || (plan.kind === 'scoped' && plan.layers.includes(id))
        const visibleLayers = (w: { layer_ids: string[] | null }): string[] =>
          (w.layer_ids ?? []).filter((id) => narrowing === undefined || narrowing.includes(id))

        const reachable = rows.filter((w) => {
          if (narrowing !== undefined) return visibleLayers(w).some(reachesLayer)
          if (plan.kind === 'all') return true
          if (
            plan.kind === 'scoped' &&
            (w.layer_ids ?? []).some((id) => plan.layers.includes(id))
          ) {
            return true
          }
          // The grant on the workspace itself, which `admin` satisfies for
          // `read` — invariant 6's other half, and the only thing that answers
          // for a workspace with nothing in it yet.
          return referenceAllows(context, { type: 'workspace', id: w.id }, 'read')
        })

        /**
         * What this caller holds on **this workspace**, asked per request and
         * never derived from `users.role`.
         *
         * Authority over a workspace comes from a grant placed on the workspace
         * scope, or from the role, and `referenceAllows` is the one thing that
         * answers that — the same function the filter above uses for its third
         * branch.
         *
         * The plan is deliberately *not* consulted. `resolve` flattens a grant
         * set to the layers it reaches, so a workspace grant and a grant on a
         * layer inside that workspace produce the same scoped plan: asking the
         * plan cannot tell "admin on the workspace" from "admin on one layer in
         * it", and reporting the second as the first would put "New layer" in
         * front of a principal the server refuses. That was the first shape of
         * this function, and the T-case is what caught it.
         *
         * `read` is added rather than asked, and that is the one thing here
         * taken on trust from the filter above: a row only reaches this point
         * because the caller can see the workspace — through a grant on it, or
         * through a layer inside it, or by role. Either way `read` is true.
         *
         * Narrowed, this reports `read` alone and never asks `referenceAllows`
         * at all. A workspace scope is not a layer, so a narrowing — which
         * names layers — has nothing to say about `write` or `admin` on one;
         * a ceiling never confers administration, and creating or renaming a
         * workspace is checked on the workspace scope directly (T42), which a
         * narrowed token cannot reach regardless of what the role would
         * otherwise answer.
         */
        const permissionsOn = (w: { id: string }): Permission[] => {
          if (narrowing !== undefined) return ['read']
          const held = new Set<Permission>(['read'])
          for (const permission of ['write', 'admin'] as const) {
            if (referenceAllows(context, { type: 'workspace', id: w.id }, permission)) {
              held.add(permission)
            }
          }
          return (['read', 'write', 'admin'] as const).filter((p) => held.has(p))
        }

        const shown = page === undefined ? reachable : reachable.slice(0, page.limit)
        const items = shown
          .map((w) => ({
            id: w.id,
            slug: w.slug,
            name: w.name,
            layerCount: narrowing === undefined ? (w.layer_ids ?? []).length : visibleLayers(w).length,
            createdAt: w.created_at.toISOString(),
            permissions: permissionsOn(w),
          }))

        const last = shown[shown.length - 1]
        const nextCursor =
          reachable.length > shown.length && last !== undefined
            ? encodeCursor({ createdAt: last.created_at_text, id: last.id })
            : null

        return { items, nextCursor }
      },
      this.scope,
    )
  }

  /**
   * Create a workspace. `org_admin` only.
   *
   * There is no scope above a workspace to hold a grant on — `scope_type` is
   * one of workspace, layer, document — so there is no one to ask except the
   * role. `referenceAllows` would answer this with `role === 'org_admin'` and
   * nothing else, so the check is written plainly rather than routed through a
   * resolver call that can only return one thing.
   *
   * `platform_admin` is refused along with everyone else. Rule 2: it
   * administers organizations and reads no documents, and a workspace is where
   * documents live.
   */
  async create(
    auth: AuthContext,
    input: { slug: string; name: string },
  ): Promise<WorkspaceOutcome> {
    if (!administers(auth)) return { kind: 'denied' }

    return withOrg(
      this.pool,
      auth.orgId,
      async (client) => {
        const { rows } = await client.query<{
          id: string
          slug: string
          name: string
          created_at: Date
        }>(
          `INSERT INTO workspaces (org_id, slug, name) VALUES ($1,$2,$3)
           ON CONFLICT DO NOTHING
           RETURNING id, slug, name, created_at`,
          [auth.orgId, input.slug, input.name],
        )

        const row = rows[0]
        // ON CONFLICT DO NOTHING returns nothing, and by here the caller is
        // org_admin — so the only way to get here is a slug already in use.
        // 409 rather than 404, as on layer create: the caller has proved they
        // administer the organization, so this is a fact about the resource
        // rather than about what they can see.
        if (row === undefined) return { kind: 'conflict' }

        return {
          kind: 'created',
          workspace: {
            id: row.id,
            slug: row.slug,
            name: row.name,
            layerCount: 0,
            createdAt: row.created_at.toISOString(),
            // Creating one is `org_admin`, and an `org_admin` reaches
            // everything by role — so this is the whole set rather than a
            // resolve call that could only agree with the check just made.
            permissions: ['read', 'write', 'admin'],
          },
        }
      },
      this.scope,
    )
  }
}

/**
 * Rename a layer, or change what it says it is for.
 *
 * `admin` on the workspace, which is what creating one takes — the same
 * question asked of the same resolver, so the two cannot drift into "who may
 * create" and "who may rename" meaning different things.
 *
 * The description is user-facing copy: it is what the MCP tool's generated
 * description is built from, so an agent's picture of what a layer holds
 * changes with it. That is the reason it is editable at all.
 */
async function updateLayer(
  pool: Pool,
  auth: AuthContext,
  layerId: string,
  input: { name?: string; description?: string },
  role?: string,
  principalsCache?: PrincipalsCache,
): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(layerId)) return false
  if (input.name === undefined && input.description === undefined) return false

  return withOrg(
    pool,
    auth.orgId,
    async (client) => {
      const context = await contextFor(client, auth, principalsCache)

      // The layer's workspace, before anything is decided — the grant is on the
      // workspace, so there is nothing to ask until we know which one.
      const { rows } = await client.query<{ workspace_id: string }>(
        `SELECT workspace_id FROM layers
          WHERE org_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [auth.orgId, layerId],
      )
      const workspaceId = rows[0]?.workspace_id
      if (workspaceId === undefined) return false

      // `referenceAllows` on the workspace rather than a flattened plan, for
      // the reason layer creation gives: the question is "may this caller
      // administer this workspace", which the reference answers directly, and
      // inferring it from the layers a plan happens to contain gets an empty
      // workspace wrong.
      if (!referenceAllows(context, { type: 'workspace', id: workspaceId }, 'admin')) return false
      // And the layer inside the narrowing, or a token narrowed to L renames M.
      if (!withinDelegation(auth, layerId, 'admin')) return false

      // COALESCE, so an absent field is left alone rather than blanked. PATCH
      // changes what it names; a missing key is not an instruction to erase.
      await client.query(
        `UPDATE layers
            SET name        = COALESCE($3, name),
                description = COALESCE($4, description)
          WHERE org_id = $1 AND id = $2`,
        [auth.orgId, layerId, input.name ?? null, input.description ?? null],
      )
      return true
    },
    role === undefined ? {} : { role },
  )
}

export class PostgresGrants implements Grants {
  constructor(
    private readonly pool: Pool,
    private readonly role?: string,
    /** See `principalsFor`. Absent means recompute the closure every time. */
    private readonly principalsCache?: PrincipalsCache,
  ) {}

  private get scope() {
    return this.role === undefined ? {} : { role: this.role }
  }

  /**
   * Every grant in the organization, for a caller who may administer it.
   *
   * Not narrowed to the caller's own grants. Someone who can issue a grant on a
   * scope can already see who else holds one there, and a partial list is worse
   * than none — an administrator who cannot see an existing grant revokes the
   * wrong thing.
   */
  /**
   * Paginated, and the page may be short.
   *
   * Which grants a caller may see is decided by `referenceAllows` against the
   * scope tree, which SQL cannot express — so rows are fetched by cursor and
   * filtered afterwards. That makes `items.length < limit` normal rather than a
   * signal, and `next_cursor` the only thing that says whether more exist.
   *
   * Rows are read in batches until a page of *visible* ones is full, and the
   * cursor comes from the last row returned: one taken from a filtered row
   * would hand its id to somebody who may not see it.
   */
  async list(auth: AuthContext, page?: Page, filter?: GrantFilter): Promise<PageResult<GrantRecord>> {
    return withOrg(
      this.pool,
      auth.orgId,
      async (client) => {
        const context = await contextFor(client, auth, this.principalsCache)
        const plan = activeResolver().resolve(context, 'admin')
        if (plan.kind === 'none') return { items: [], nextCursor: null }

        const params: unknown[] = [auth.orgId]
        const bind = (value: unknown): string => {
          params.push(value)
          return `$${params.length}`
        }
        const narrowed = [
          filter?.principalType === undefined ? '' : ` AND principal_type = ${bind(filter.principalType)}`,
          filter?.principalId === undefined ? '' : ` AND principal_id = ${bind(filter.principalId)}::uuid`,
          filter?.scopeType === undefined ? '' : ` AND scope_type = ${bind(filter.scopeType)}`,
          filter?.scopeId === undefined ? '' : ` AND scope_id = ${bind(filter.scopeId)}::uuid`,
        ].join('')
        const batch = page === undefined ? undefined : Math.max(page.limit + 1, 500)
        const cap = batch === undefined ? '' : ` LIMIT ${batch}`

        interface Row {
          id: string
          principal_type: string
          principal_id: string
          scope_type: string
          scope_id: string
          permission: string
          effect: string
          source: string
          created_at: Date
          created_at_text: string
        }

        const visible: Row[] = []
        let after = page?.after
        for (;;) {
          const seek =
            after === undefined
              ? ''
              : ` AND (created_at, id) > ($${params.length + 1}::timestamptz, $${params.length + 2}::uuid)`
          const { rows } = await client.query<Row>(
            `SELECT id, principal_type, principal_id, scope_type, scope_id, permission, effect, source,
                    created_at, created_at::text AS created_at_text
               FROM grants WHERE org_id = $1${seek}${narrowed} ORDER BY created_at, id${cap}`,
            after === undefined ? params : [...params, after.createdAt, after.id],
          )

          const inNarrowing = await narrowingAdmits(
            client,
            auth,
            rows.map((r) => ({ type: r.scope_type, id: r.scope_id })),
            'admin',
          )
          visible.push(...rows.filter(
            (r) =>
              referenceAllows(
                context,
                { type: r.scope_type as 'workspace' | 'layer' | 'document', id: r.scope_id },
                'admin',
              ) && inNarrowing({ type: r.scope_type, id: r.scope_id }),
          ))

          const lastRow = rows[rows.length - 1]
          if (page === undefined || batch === undefined || rows.length < batch || lastRow === undefined) break
          if (visible.length > page.limit) break
          after = { createdAt: lastRow.created_at_text, id: lastRow.id }
        }

        const shown = page === undefined ? visible : visible.slice(0, page.limit)
        const items = shown.map((r) => ({
            id: r.id,
            principalType: r.principal_type as GrantRecord['principalType'],
            principalId: r.principal_id,
            scopeType: r.scope_type as GrantRecord['scopeType'],
            scopeId: r.scope_id,
            permission: r.permission as GrantRecord['permission'],
            effect: r.effect as GrantRecord['effect'],
            source: r.source,
          }))

        const last = shown[shown.length - 1]
        const nextCursor =
          visible.length > shown.length && last !== undefined
            ? encodeCursor({ createdAt: last.created_at_text, id: last.id })
            : null

        return { items, nextCursor }
      },
      this.scope,
    )
  }

  async issue(auth: AuthContext, input: GrantInput): Promise<GrantRecord | undefined> {
    if (!/^[0-9a-f-]{36}$/i.test(input.scopeId) || !/^[0-9a-f-]{36}$/i.test(input.principalId)) {
      return undefined
    }

    return withOrg(
      this.pool,
      auth.orgId,
      async (client) => {
        const context = await contextFor(client, auth, this.principalsCache)

        // Admin on the scope being granted, not admin in general. Otherwise
        // anyone holding admin on one layer could grant themselves another.
        if (!referenceAllows(context, { type: input.scopeType, id: input.scopeId }, 'admin')) {
          return undefined
        }
        // And inside the narrowing: a token narrowed to L grants nothing on M,
        // and nothing on a workspace, which would reach M too. T42.
        const scope = { type: input.scopeType, id: input.scopeId }
        if (!(await narrowingAdmits(client, auth, [scope], 'admin'))(scope)) return undefined

        // And the scope has to exist in this organization, which the check
        // above does not establish. `referenceAllows` returns `true` for
        // `org_admin` on its third line — rule 3, admin on every scope
        // implicitly — and it returns *before* the scope is placed, so an
        // administrator naming any uuid at all passed.
        //
        // Not a leak, and the reason is worth stating rather than assumed: a
        // grant on a scope that is not here becomes `should: layer_id = X`
        // beside an unconditional `must: org_id = <this tenant>`, and points
        // carrying layer X belong to another tenant and live in another
        // collection. The second line of defence holds. What got written was a
        // row that permits nothing and points at nothing.
        //
        // It still has to be refused. An administrator reading `/v1/grants`
        // sees a grant they cannot explain on an id they cannot look up, and
        // `404` stops meaning what invariant 4 says it means — "no permission"
        // and "no such object" are one answer, which requires that naming a
        // nonexistent object *reaches* that answer rather than succeeding.
        //
        // Written out per table rather than assembled, so the table name can
        // never come from a caller-supplied string. `scopeType` is a checked
        // union already; this makes it structural.
        const exists = await client.query(
          input.scopeType === 'workspace'
            ? `SELECT 1 FROM workspaces WHERE org_id = $1 AND id = $2 AND deleted_at IS NULL`
            : `SELECT 1 FROM layers WHERE org_id = $1 AND id = $2 AND deleted_at IS NULL`,
          [auth.orgId, input.scopeId],
        )
        if (exists.rowCount !== 1) return undefined

        // And the principal, for the same reason and on the same argument.
        //
        // The check above was added because an `org_admin` could name any uuid
        // as a scope; the other half of the row went on accepting any uuid as a
        // principal, which produces exactly the failure that comment describes
        // and is harder to notice. A grant to a principal that is not here
        // permits nothing and can never begin to — `effectivePrincipals` walks
        // from the caller, and nobody resolves to an id that names no row — so
        // it sits in `GET /v1/grants` forever looking like access somebody has.
        //
        // The mistake it catches is not hypothetical: `principal_type` and
        // `principal_id` are two fields, and picking `user` while pasting a
        // service account's id is a row that inserts cleanly and does nothing.
        //
        // Written out per table rather than assembled, like the scope check —
        // `principalType` is a checked union and this keeps it structural.
        const principalExists = await client.query(
          input.principalType === 'user'
            ? `SELECT 1 FROM users WHERE org_id = $1 AND id = $2`
            : input.principalType === 'group'
              ? `SELECT 1 FROM groups WHERE org_id = $1 AND id = $2`
              : `SELECT 1 FROM service_accounts WHERE org_id = $1 AND id = $2 AND revoked_at IS NULL`,
          [auth.orgId, input.principalId],
        )
        // A revoked service account is refused rather than accepted: its key
        // stopped working and is never reissued, so a grant to it is a row that
        // can never be exercised. A *disabled* user is accepted — disabling is
        // reversible and the grant is meant to survive it.
        if (principalExists.rowCount !== 1) return undefined

        const { rows } = await client.query<{ id: string; effect: string; source: string }>(
          `INSERT INTO grants
             (org_id, principal_type, principal_id, scope_type, scope_id, permission, effect, source)
           VALUES ($1,$2,$3,$4,$5,$6,'allow','api')
           ON CONFLICT (org_id, principal_type, principal_id, scope_type, scope_id, permission)
             DO UPDATE SET effect = 'allow'
           RETURNING id, effect, source`,
          [
            auth.orgId,
            input.principalType,
            input.principalId,
            input.scopeType,
            input.scopeId,
            input.permission,
          ],
        )

        const row = rows[0]
        if (row === undefined) return undefined

        return {
          id: row.id,
          principalType: input.principalType,
          principalId: input.principalId,
          scopeType: input.scopeType,
          scopeId: input.scopeId,
          permission: input.permission,
          effect: row.effect as GrantRecord['effect'],
          source: row.source,
        }
      },
      this.scope,
    )
  }

  /**
   * Withdraw a grant.
   *
   * A real DELETE, not an effect flip. Setting `effect = 'deny'` would look
   * equivalent and is not: a deny is a commercial capability this build refuses
   * to issue, and it beats an allow at any depth — so a "revocation" written
   * that way would also suppress a grant the principal holds through a group or
   * a parent scope. Removing the row leaves whatever else they were given.
   *
   * Admin on the grant's own scope, resolved from the row rather than from
   * anything the caller sent. Reading the scope first and checking it after is
   * the only order that works: the caller names an id, and the permission
   * question is about what that id points at.
   */
  async revoke(auth: AuthContext, grantId: string): Promise<boolean> {
    if (!/^[0-9a-f-]{36}$/i.test(grantId)) return false

    return withOrg(
      this.pool,
      auth.orgId,
      async (client) => {
        const { rows } = await client.query<{ scope_type: string; scope_id: string }>(
          `SELECT scope_type, scope_id FROM grants WHERE org_id = $1 AND id = $2`,
          [auth.orgId, grantId],
        )

        const row = rows[0]
        // Absent, another organization's, and one whose scope this caller
        // cannot administer all answer the same. Rule 4 does not stop applying
        // because the object is a grant rather than a document.
        if (row === undefined) return false

        const context = await contextFor(client, auth, this.principalsCache)
        const scope = {
          type: row.scope_type as 'workspace' | 'layer' | 'document',
          id: row.scope_id,
        }
        if (!referenceAllows(context, scope, 'admin')) return false
        if (!(await narrowingAdmits(client, auth, [scope], 'admin'))(scope)) return false

        const result = await client.query(`DELETE FROM grants WHERE org_id = $1 AND id = $2`, [
          auth.orgId,
          grantId,
        ])

        // The trigger on `grants` bumps groups_version, which is what makes the
        // worker recompute the payload tags and what the propagation gauge then
        // measures. Nothing here has to do that by hand, and nothing here
        // should: a second place that bumps it is a second place to forget.
        return (result.rowCount ?? 0) > 0
      },
      this.scope,
    )
  }
}


/**
 * Reading the access log back.
 *
 * Scoped through `withOrg` like every other tenant read, so the row-level
 * policy on `audit_events` is the second line of defence behind the role check
 * in the handler. `SELECT` is the only grant the application role has on this
 * table and that stays true — nothing here writes.
 *
 * ## Newest first, and what that does to the cursor
 *
 * Every other paged collection here reads oldest-first, because a catalog is a
 * set and the order is arbitrary. A log is not: the useful end is the recent
 * one, and an auditor paging forward from the beginning of a 400-day retention
 * window to find yesterday is not a feature. So this orders
 * `(occurred_at, id) DESC` and the seek predicate is `<` rather than `>`.
 *
 * The cursor still means "everything after the last row you saw", which is the
 * same contract read in the other direction. It is worth being explicit because
 * copying the seek clause from the layers adapter — where it is `>` — would
 * produce a first page that works and a second page that silently returns the
 * beginning of the log.
 */
/** What `summarize` groups by. Each is a fixed expression; nothing a caller sends reaches the SQL. */
export type AuditGrouping = 'actor' | 'action' | 'result' | 'surface' | 'connection' | 'layer' | 'document' | 'day' | 'hour'

/** A JSON array in `target`, or an empty one: `jsonb_array_elements_text` raises on anything else. */
const targetArray = (field: string): string =>
  `jsonb_array_elements_text(CASE WHEN jsonb_typeof(e.target->'${field}') = 'array' THEN e.target->'${field}' ELSE '[]'::jsonb END)`

/**
 * The keys one event contributes, as a set-returning subquery over `e`.
 *
 * A layer is reported by slug whichever shape recorded it: an id is looked up
 * in this organization's own layers, so two spellings of one layer are one
 * bucket rather than two half-counts.
 */
const GROUPING_KEYS: Readonly<Record<AuditGrouping, string>> = {
  actor: 'SELECT e.actor_label',
  // A template rather than a quoted string: `lint:audit-actions` reads every
  // quoted `action:` under the writers as an action somebody records, and this
  // is a grouping, not a record.
  action: `SELECT e.action`,
  result: 'SELECT e.result',
  surface: 'SELECT e.surface',
  connection: 'SELECT e.client',
  layer: `SELECT l.slug FROM layers l WHERE l.org_id = e.org_id AND l.id::text = e.target->>'layer_id'
          UNION SELECT e.target->>'layer' WHERE e.target->>'layer' IS NOT NULL
          UNION SELECT ${targetArray('layers')}`,
  document: `SELECT e.target->>'document_id' WHERE e.target->>'document_id' IS NOT NULL
             UNION SELECT ${targetArray('returned_docs')}`,
  day: "SELECT to_char(date_trunc('day', e.occurred_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD')",
  hour: "SELECT to_char(date_trunc('hour', e.occurred_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD\"T\"HH24:00\"Z\"')",
}

export const AUDIT_GROUPINGS = Object.keys(GROUPING_KEYS) as readonly AuditGrouping[]

export interface AuditBucket {
  /** The value grouped on; `null` where events carry none, such as a document for a sign-in. */
  readonly key: string | null
  readonly events: number
  readonly denied: number
  readonly errors: number
  readonly first: string
  readonly last: string
}

export class PostgresAuditReader implements AuditReader {
  constructor(
    private readonly pool: Pool,
    private readonly role?: string,
    /** See `principalsFor`. Absent means recompute the closure every time. */
    private readonly principalsCache?: PrincipalsCache,
  ) {}

  /**
   * Actions that record a substantive access to a document's contents.
   *
   * Withheld from `platform_admin`, per rule 2 in docs/authz.md as
   * docs/audit.md applies it to the journal. Named as a deny-list rather than
   * an allow-list of administrative actions, and that is the uncomfortable
   * direction: a new action defaults to *visible* to a platform administrator
   * rather than hidden.
   *
   * Chosen anyway, because the alternative fails worse. An allow-list means a
   * new administrative action is invisible to the operator who administers the
   * installation until someone remembers to add it — a silent gap in an
   * operational tool. This way a new *access* action is visible until someone
   * adds it here, which is a disclosure to an already highly-privileged role
   * within one installation. Both are bugs; only one of them is quiet.
   *
   * It is `documentAccess` on the core's action catalogue rather than a list of
   * its own. The list that stood here named `document.get`, `document.read` and
   * `chunk.read`, none of which anything records — while the REST route and the
   * MCP tool both record a fetch as `get_document`, so every document fetch was
   * on a platform administrator's log. `lint:audit-actions` holds the catalogue
   * against every writer, which is what keeps this derivation honest.
   */
  private static readonly DOCUMENT_ACCESS = DOCUMENT_ACCESS_ACTIONS

  /**
   * The predicates every read of the log shares beyond time, actor, action and
   * result — and the platform administrator's restriction, which is here so
   * that `summarize` cannot be written without it. A count of document reads
   * is a record of document access as much as the rows are.
   */
  private static narrowing(query: AuditQuery, bind: (value: unknown) => string): string[] {
    const where: string[] = []
    // A layer and a document are each recorded in three shapes: an
    // administrative write names `layer_id`, an ingest the `layer` slug, and a
    // search the `layers` it reached and the `returned_docs` it answered with.
    // A filter on one shape would miss the reads, which are the rows an
    // investigation is usually after.
    if (query.layer !== undefined) {
      const slug = bind(query.layer.slug)
      where.push(
        `(target->>'layer_id' = ${bind(query.layer.id)} OR target->>'layer' = ${slug} OR target->'layers' ? ${slug})`,
      )
    }
    if (query.documentId !== undefined) {
      const id = bind(canonicalId(query.documentId))
      where.push(`(target->>'document_id' = ${id} OR target->'returned_docs' ? ${id})`)
    }
    if (query.client !== undefined) where.push(`client = ${bind(query.client)}`)
    if (query.surface !== undefined) where.push(`surface = ${bind(query.surface)}`)
    if (query.administrativeOnly === true) {
      where.push(`action <> ALL(${bind(PostgresAuditReader.DOCUMENT_ACCESS)}::text[])`)
      // A request that failed is recorded under its path, and a path under
      // these names the document or the job it was about.
      where.push(`action NOT LIKE ALL(ARRAY['/v1/documents%', '/v1/search%', '/v1/jobs%', '/v1/uploads%'])`)
    }
    return where
  }

  /**
   * Counts, computed in the database. docs/mcp-admin.md's `summarize_audit`:
   * an agent asked "who read `contracts` most this month" must not page
   * through a million rows to count them, and a person asking the console the
   * same thing should not have to export a CSV.
   *
   * The window is **required** and bounded. A count over a whole retention
   * window on every call is the expensive thing `read` was written never to
   * do, and an unbounded `GROUP BY` is that with extra steps.
   */
  async summarize(
    auth: AuthContext,
    query: AuditQuery & { readonly from: string; readonly to: string },
    by: AuditGrouping,
    limit: number,
  ): Promise<readonly AuditBucket[]> {
    return withOrg(
      this.pool,
      auth.orgId,
      async (client) => {
        const where: string[] = ['org_id = $1']
        const params: unknown[] = [auth.orgId]
        const bind = (value: unknown): string => {
          params.push(value)
          return `$${params.length}`
        }
        where.push(`occurred_at >= ${bind(query.from)}::timestamptz`)
        where.push(`occurred_at < ${bind(query.to)}::timestamptz`)
        if (query.actorId !== undefined) where.push(`actor_id = ${bind(query.actorId)}::uuid`)
        if (query.action !== undefined) where.push(`action = ${bind(query.action)}`)
        if (query.result !== undefined) where.push(`result = ${bind(query.result)}`)
        where.push(...PostgresAuditReader.narrowing(query, bind))

        const keys = GROUPING_KEYS[by]
        const { rows } = await client.query<{
          key: string | null
          events: string
          denied: string
          errors: string
          first: string
          last: string
        }>(
          // One row per (event, key). For most groupings an event has exactly
          // one key; for a layer or a document a search has several, and an
          // event naming none drops out — "reads by document" is not about a
          // sign-in. UNION inside the lateral, so one event counts once per
          // key however many of its shapes name it.
          `SELECT k.key, count(*) AS events,
                  count(*) FILTER (WHERE result = 'deny') AS denied,
                  count(*) FILTER (WHERE result = 'error') AS errors,
                  min(occurred_at)::text AS first, max(occurred_at)::text AS last
             FROM audit_events e
             CROSS JOIN LATERAL (${keys}) AS k(key)
            WHERE ${where.join(' AND ')}
            GROUP BY k.key
            ORDER BY 2 DESC, 1 NULLS LAST
            LIMIT ${Math.max(1, Math.min(limit, 200))}`,
          params,
        )
        return rows.map((r) => ({
          key: r.key,
          events: Number(r.events),
          denied: Number(r.denied),
          errors: Number(r.errors),
          first: new Date(r.first).toISOString(),
          last: new Date(r.last).toISOString(),
        }))
      },
      this.scopeFor(),
    )
  }

  async read(auth: AuthContext, query: AuditQuery, page: Page): Promise<PageResult<AuditRecord>> {
    return withOrg(
      this.pool,
      auth.orgId,
      async (client) => {
        const where: string[] = ['org_id = $1']
        const params: unknown[] = [auth.orgId]
        const bind = (value: unknown): string => {
          params.push(value)
          return `$${params.length}`
        }

        if (query.from !== undefined) where.push(`occurred_at >= ${bind(query.from)}::timestamptz`)
        if (query.to !== undefined) where.push(`occurred_at < ${bind(query.to)}::timestamptz`)
        if (query.actorId !== undefined) where.push(`actor_id = ${bind(query.actorId)}::uuid`)
        if (query.action !== undefined) where.push(`action = ${bind(query.action)}`)
        if (query.result !== undefined) where.push(`result = ${bind(query.result)}`)
        where.push(...PostgresAuditReader.narrowing(query, bind))

        // Descending, and `<` to match. See the note on the class.
        if (page.after !== undefined) {
          where.push(
            `(occurred_at, id) < (${bind(page.after.createdAt)}::timestamptz, ${bind(page.after.id)}::bigint)`,
          )
        }

        // One more than asked for, so "is there another page" is answered
        // without a second query and without a count — a count over a
        // retention window is the expensive thing this endpoint must not do on
        // every request.
        const { rows } = await client.query<AuditRow>(
          `SELECT id::text, occurred_at, occurred_at::text AS occurred_at_text,
                  actor_type, actor_id, actor_label, action,
                  surface, client, target, result, detail, request_id
             FROM audit_events
            WHERE ${where.join(' AND ')}
            ORDER BY occurred_at DESC, id DESC
            LIMIT ${page.limit + 1}`,
          params,
        )

        const items = rows.slice(0, page.limit).map(
          (r): AuditRecord => ({
            id: r.id,
            occurredAt: r.occurred_at.toISOString(),
            actorType: r.actor_type,
            actorId: r.actor_id,
            actorLabel: r.actor_label,
            action: r.action,
            surface: r.surface,
            client: r.client,
            target: r.target ?? {},
            result: r.result,
            detail: r.detail ?? {},
            requestId: r.request_id,
          }),
        )

        // From the row rather than from the mapped record, because the record
        // carries an ISO string and this cursor needs full precision.
        //
        // This one **skips** rather than repeats, and that is the same bug seen
        // from the other side: the ordering is descending, so a bound truncated
        // downwards excludes the row it came from *and* everything between the
        // truncated value and the real one. On a listing that would lose a page
        // of layers; on the access log it silently loses events, in the one
        // place the product promises a precise answer.
        const lastRow = rows[Math.min(page.limit, rows.length) - 1]
        const last = items[items.length - 1]
        const nextCursor =
          rows.length > page.limit && last !== undefined && lastRow !== undefined
            ? encodeCursor({ createdAt: lastRow.occurred_at_text, id: last.id })
            : null

        return { items, nextCursor }
      },
      this.scopeFor(),
    )
  }

  private scopeFor(): { role?: string } {
    return this.role === undefined ? {} : { role: this.role }
  }
}

interface AuditRow {
  readonly id: string
  readonly occurred_at: Date
  /** Full precision, for the cursor. See `Position.createdAt`. */
  readonly occurred_at_text: string
  readonly actor_type: string
  readonly actor_id: string | null
  readonly actor_label: string
  readonly action: string
  readonly surface: string
  readonly client: string | null
  readonly target: Record<string, unknown> | null
  readonly result: string
  readonly detail: Record<string, unknown> | null
  readonly request_id: string | null
}

/**
 * Starting a reindex, and reporting on one.
 *
 * The work is the worker's. This writes the intent — `layers.reindex_state` —
 * counts what there is to do, and declares the new named vector on the
 * collection.
 *
 * That last part belongs here and an earlier version of this comment said the
 * opposite: that Qdrant creates a named vector when a point is first written
 * with it, so the worker's first batch would bring it into existence. It does
 * not. `updateVectors` against an undeclared name answers
 * `Not existing vector name error`, and the reindex that assumed otherwise
 * started cleanly, reported `running`, and failed every document forever with
 * the progress gauge sitting at zero — which is step 1 of the sequence in
 * docs/architecture.md being skipped, and the document has it first for a
 * reason.
 *
 * Doing it here rather than in the worker also puts the failure where somebody
 * is looking: an operator who cannot create the vector finds out from the
 * response to their own request, not by watching a counter not move.
 */
export class PostgresReindex implements Reindex {
  constructor(
    private readonly pool: Pool,
    private readonly vectors: { vectorsOf(collection: string): Promise<Record<string, number>> },
    private readonly role?: string,
    /** See `principalsFor`. Absent means recompute the closure every time. */
    private readonly principalsCache?: PrincipalsCache,
  ) {}

  private get scope(): { role?: string } {
    return this.role === undefined ? {} : { role: this.role }
  }

  async start(
    auth: AuthContext,
    layerId: string,
    providerId: string,
  ): Promise<ReindexOutcome | undefined> {
    return withOrg(
      this.pool,
      auth.orgId,
      async (client): Promise<ReindexOutcome | undefined> => {
        // Administering a layer, not reading it. A reindex rewrites every
        // vector in the layer and changes which model answers every future
        // query — `read` is nowhere near enough, and `write` is about putting
        // documents in rather than about the layer itself.
        const plan = activeResolver().resolve(await contextFor(client, auth, this.principalsCache), 'admin')
        if (plan.kind === 'none') return undefined
        if (!withinDelegation(auth, layerId, 'admin')) return undefined

        // Locked for the whole decision. Two starts arriving together would
        // both read "no reindex running" and both write a state, and the loser
        // would leave a shadow vector nothing is filling.
        const { rows: layers } = await client.query<{
          id: string
          vector_name: string
          reindex_state: unknown
        }>(
          `SELECT id, vector_name, reindex_state FROM layers
            WHERE org_id = $1 AND id = $2 AND deleted_at IS NULL
            FOR UPDATE`,
          [auth.orgId, layerId],
        )
        const layer = layers[0]
        if (layer === undefined) return undefined
        if (plan.kind === 'scoped' && !plan.layers.includes(layer.id)) return undefined

        const running = fromStateJson(layer.reindex_state)
        if (running?.status === 'running') {
          // The live remaining count, not zero. A caller who collides with a
          // running reindex is asking "how far has it got" as much as "why was
          // I refused", and the answer they get should be the same one `GET`
          // gives — not a placeholder that reads as finished.
          const remaining = await this.remaining(client, auth.orgId, layerId, running.shadowVector)
          return {
            kind: 'conflict',
            status: this.statusOf(layerId, layer.vector_name, running, remaining),
          }
        }

        // The provider may be the organization's own or the installation-wide
        // default, which is the one row with a NULL org_id. Same rule the
        // policy on that table encodes; repeated here because a caller naming
        // another tenant's provider must get "no such provider" rather than a
        // reindex onto a model they cannot reach.
        const { rows: providers } = await client.query<{ model: string; dimensions: number }>(
          `SELECT model, dimensions FROM embedding_providers
            WHERE id = $1 AND (org_id = $2 OR org_id IS NULL)`,
          [providerId, auth.orgId],
        )
        const provider = providers[0]
        if (provider === undefined) return { kind: 'unknown_provider' }

        const shadow = vectorName(provider.model, provider.dimensions)
        if (shadow === layer.vector_name) {
          return { kind: 'already_current', vectorName: shadow }
        }

        // Counted now, and it is a starting figure rather than a bound.
        // Documents ingested during the reindex have no shadow vector either,
        // so the same pass picks them up and `done` can pass `total` — which is
        // why the progress ratio is clamped rather than trusted.
        // Which half this layer starts in.
        //
        // A named vector cannot be added to a live Qdrant collection, so the
        // slot has to already exist. If the organization's collection has it —
        // because an earlier reindex made it — this layer goes straight to
        // embedding. If not, the collection has to be rebuilt with room for it
        // first, and that is org-wide work the worker does.
        const { rows: orgs } = await client.query<{ vector_collection: string }>(
          'SELECT vector_collection FROM organizations WHERE id = $1',
          [auth.orgId],
        )
        const collection = orgs[0]?.vector_collection
        if (collection === undefined) return undefined

        const present = await this.vectors.vectorsOf(collection)
        const width = present[shadow]
        if (width !== undefined && width !== provider.dimensions) {
          // Same name, different width. The name is derived from model and
          // dimensions so this cannot come from the API — it means the vector
          // was made by hand, and writing 768 values into a 1024-wide slot is
          // the kind of failure that surfaces months later as bad recall.
          return { kind: 'unknown_provider' }
        }
        const phase = width === undefined ? ('copying' as const) : ('embedding' as const)

        // One copy at a time for an organization. Two layers starting reindexes
        // onto two different models would otherwise each rebuild the
        // collection, and the second would throw away the first's work along
        // with the pointer that made it live.
        if (phase === 'copying') {
          const { rows: busy } = await client.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM layers
              WHERE org_id = $1 AND deleted_at IS NULL
                AND reindex_state ->> 'status' = 'running'
                AND reindex_state ->> 'phase' = 'copying'`,
            [auth.orgId],
          )
          if (Number(busy[0]?.n ?? 0) > 0) {
            const other = fromStateJson(layer.reindex_state) ?? {
              status: 'running' as const,
              phase: 'copying' as const,
              shadowVector: shadow,
              providerId,
              startedAt: new Date().toISOString(),
              total: 0,
              done: 0,
              failed: 0,
            }
            return { kind: 'conflict', status: this.statusOf(layerId, layer.vector_name, other, 0) }
          }
        }

        const total = await this.remaining(client, auth.orgId, layerId, shadow)

        const state: ReindexState = {
          status: 'running',
          phase,
          shadowVector: shadow,
          providerId,
          startedAt: new Date().toISOString(),
          total,
          done: 0,
          failed: 0,
        }

        await client.query(
          'UPDATE layers SET reindex_state = $3::jsonb WHERE org_id = $1 AND id = $2',
          [auth.orgId, layerId, JSON.stringify(toStateJson(state))],
        )

        // `remaining = total`: nothing has been reindexed yet, so `done` is 0.
        // Passing 0 here said `done: total, progress: 1` on the 202 — a reindex
        // reporting itself finished in the same breath as starting.
        return {
          kind: 'started',
          status: this.statusOf(layerId, layer.vector_name, state, total),
        }
      },
      this.scope,
    )
  }

  async status(auth: AuthContext, layerId: string): Promise<ReindexStatus | undefined> {
    return withOrg(
      this.pool,
      auth.orgId,
      async (client): Promise<ReindexStatus | undefined> => {
        // `read` here, not `admin`. Knowing that the layer you can search is
        // being migrated is not an administrative fact — it explains why a
        // result set moved — and hiding it from someone who can already read
        // the layer buys nothing.
        const context = await contextFor(client, auth, this.principalsCache)
        const plan = activeResolver().resolve(context, 'read')
        if (plan.kind === 'none') return undefined
        // Inside the narrowing too: a reindex's state is a fact about M. T43.
        if (!withinDelegation(auth, layerId, 'read')) return undefined

        const { rows } = await client.query<{
          id: string
          vector_name: string
          reindex_state: unknown
        }>(
          `SELECT id, vector_name, reindex_state FROM layers
            WHERE org_id = $1 AND id = $2 AND deleted_at IS NULL`,
          [auth.orgId, layerId],
        )
        const layer = rows[0]
        if (layer === undefined) return undefined
        if (plan.kind === 'scoped' && !plan.layers.includes(layer.id)) return undefined

        const state = fromStateJson(layer.reindex_state)
        if (state === undefined) return undefined

        // The live remaining count rather than a stored `done`, because the
        // worker never writes one — the number is derived, so there is nothing
        // to go stale between batches.
        const left = await this.remaining(client, auth.orgId, layerId, state.shadowVector)
        const status = this.statusOf(layerId, layer.vector_name, state, left)
        // The scores name reference queries and `unresolved` names external
        // ids from the set, which is `admin`'s to read.
        const administersLayer =
          referenceAllows(context, { type: 'layer', id: layerId }, 'admin') &&
          withinDelegation(auth, layerId, 'admin')
        if (administersLayer || status.check === null) return status
        const check = { ...status.check, scores: [] }
        delete (check as { unresolved?: unknown }).unresolved
        return { ...status, check }
      },
      this.scope,
    )
  }

  /**
   * Live documents in the layer that do not yet carry this vector.
   *
   * The same predicate the worker's claim uses and the same one the switch is
   * guarded by. Three places, one meaning — and if they ever disagree, the
   * switch is the one that is right, because it is the only one inside the
   * statement that performs it.
   */
  private async remaining(
    client: PoolClient,
    orgId: string,
    layerId: string,
    shadowVector: string,
  ): Promise<number> {
    const { rows } = await client.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM documents
        WHERE org_id = $1 AND layer_id = $2 AND deleted_at IS NULL AND chunk_count > 0
          AND reindexed_vector IS DISTINCT FROM $3`,
      [orgId, layerId, shadowVector],
    )
    return Number(rows[0]?.n ?? 0)
  }

  private statusOf(
    layerId: string,
    currentVector: string,
    state: ReindexState,
    remaining: number,
  ): ReindexStatus {
    const done = state.status === 'complete' ? state.total : Math.max(0, state.total - remaining)
    const live: ReindexState = { ...state, done }
    return {
      layerId,
      status: state.status,
      phase: state.phase,
      shadowVector: state.shadowVector,
      currentVector,
      providerId: state.providerId,
      startedAt: state.startedAt,
      finishedAt: state.finishedAt ?? null,
      total: state.total,
      done,
      failed: state.failed,
      progress: reindexProgress(live),
      // Through the redactor for the same reason the document path is, and
      // found by widening the check that holds that one. A reindex fails the
      // way an ingest does — `String(error)` off an unreachable embedder — so
      // this carries the endpoint's address, and `GET /v1/layers/{id}/reindex`
      // hands it to whoever holds `admin` on the layer. That is a narrower
      // audience than the document path's `read`, and `admin` is still a
      // ceiling value a delegation can hold.
      error: state.error === undefined || state.error === null ? null : withoutHosts(state.error),
      check: state.check ?? null,
    }
  }
}

/**
 * The reference query set behind the reindex recall gate.
 *
 * `admin` on the layer for both operations, and that is a decision rather than
 * a copy of the reindex adapter above. Reading the set reveals which documents
 * an operator considers the canonical answers to a query, which is a statement
 * about the layer's contents; rule 7 makes `admin` the permission that implies
 * being allowed to see them, and rule 6 means `write` does not.
 */
export class PostgresReferenceQueries implements ReferenceQueries {
  constructor(
    private readonly pool: Pool,
    private readonly role?: string,
    private readonly principalsCache?: PrincipalsCache,
  ) {}

  private get scope(): { role?: string } {
    return this.role === undefined ? {} : { role: this.role }
  }

  /**
   * The layer, if this caller may administer it.
   *
   * `undefined` for a layer that is not there and for one they may not touch —
   * one answer, which the handler turns into `404`. Deleted layers are not
   * there: a reference set on a deleted layer describes nothing.
   */
  private async administrable(
    client: PoolClient,
    auth: AuthContext,
    layerId: string,
  ): Promise<boolean> {
    const plan = activeResolver().resolve(await contextFor(client, auth, this.principalsCache), 'admin')
    if (plan.kind === 'none') return false
    if (plan.kind === 'scoped' && !plan.layers.includes(layerId)) return false
    if (!withinDelegation(auth, layerId, 'admin')) return false

    const { rows } = await client.query<{ id: string }>(
      'SELECT id FROM layers WHERE org_id = $1 AND id = $2 AND deleted_at IS NULL',
      [auth.orgId, layerId],
    )
    return rows.length > 0
  }

  async list(auth: AuthContext, layerId: string): Promise<readonly ReferenceQuery[] | undefined> {
    return withOrg(
      this.pool,
      auth.orgId,
      async (client): Promise<readonly ReferenceQuery[] | undefined> => {
        if (!(await this.administrable(client, auth, layerId))) return undefined

        const { rows } = await client.query<{ id: string; query: string; expected: string[] }>(
          `SELECT id, query, expected FROM reference_queries
            WHERE org_id = $1 AND layer_id = $2 ORDER BY ordinal`,
          [auth.orgId, layerId],
        )
        return rows.map((r) => ({ id: r.id, query: r.query, expected: r.expected }))
      },
      this.scope,
    )
  }

  async replace(
    auth: AuthContext,
    layerId: string,
    queries: readonly { query: string; expected: readonly string[] }[],
  ): Promise<readonly ReferenceQuery[] | undefined> {
    return withOrg(
      this.pool,
      auth.orgId,
      async (client): Promise<readonly ReferenceQuery[] | undefined> => {
        if (!(await this.administrable(client, auth, layerId))) return undefined

        // Delete then insert, in the transaction `withOrg` already opened. A
        // set is one statement about the layer, so there is no moment at which
        // half of the old one and half of the new one are both in the table —
        // which matters because the worker reads this to decide whether a layer
        // has a gate at all.
        await client.query('DELETE FROM reference_queries WHERE org_id = $1 AND layer_id = $2', [
          auth.orgId,
          layerId,
        ])

        const inserted: ReferenceQuery[] = []
        for (const [ordinal, q] of queries.entries()) {
          const { rows } = await client.query<{ id: string }>(
            `INSERT INTO reference_queries (org_id, layer_id, query, expected, ordinal)
             VALUES ($1, $2, $3, $4, $5) RETURNING id`,
            [auth.orgId, layerId, q.query, [...q.expected], ordinal],
          )
          inserted.push({
            id: rows[0]?.id as string,
            query: q.query,
            expected: [...q.expected],
          })
        }

        // The external ids are deliberately **not** validated against
        // `documents` here. A reference set is often written before the
        // documents it names are ingested, and refusing it then would make the
        // gate impossible to set up on a new layer. The check resolves them
        // when it runs, and an entry that resolves to nothing fails the reindex
        // by name — which is the moment it actually matters.
        return inserted
      },
      this.scope,
    )
  }
}
