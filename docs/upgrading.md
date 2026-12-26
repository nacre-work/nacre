# Upgrading

What to do when a release comes out. The procedure is the same every time; what
changes is the per-version section at the bottom, and that is the part to read
first.

Pre-1.0, so **any `0.x` release may break something** — see
[SECURITY.md](../SECURITY.md). Security fixes ship only for the latest `0.x`, so
a deployment that stays behind stops receiving them. There is no long-term
branch to sit on yet.

## What a release is

A version is a string that every publishable `packages/*/package.json` agrees
on. Merging that agreement to `main` **is** the release — there is no tag to
push and no button to press. The pipeline publishes to npm first and writes the
`v{version}` tag and the GitHub release afterwards, so a tag that exists is a
tag whose artifacts exist.

What comes out of one release:

| Artifact | Where |
|---|---|
| `@nacre.work/core`, `@nacre.work/api`, `@nacre.work/mcp`, `@nacre.work/sdk`, `@nacre.work/cli` | npm, at the same version |
| `ghcr.io/nacre-work/nacre:{version}` and `:latest` | api, mcp, worker and the migrator — one image, four entry points |
| `ghcr.io/nacre-work/nacre-parser:{version}` and `:latest` | the Python sidecar |
| `ghcr.io/nacre-work/nacre-web:{version}` and `:latest` | the front door: the console behind nginx, which also routes `/v1`, `/oauth`, `/.well-known` and `/mcp` |
| `ghcr.io/nacre-work/nacre-embedding-adapter:{version}` and `:latest` | the hosted-embeddings sidecar, `hosted` profile only |

Each is mirrored to Docker Hub as `nacrecontextlayer/<image>` at the same tags
by the same build. `ghcr.io` is the canonical address and the one every
Compose file and the chart name: Docker Hub rate-limits pulls by account, and
an installation that pins the mirror pins a registry with a different failure
mode.

`@nacre.work/worker` and `@nacre.work/admin` are `private` and deliberately not
on the registry: the worker is reached through the image's entry point and the
admin UI is a static bundle the `web` front door serves, so neither is something
an application installs. `@nacre.work/sdk` is the one an application does — it
moves with the rest, and a client older than the API is fine for anything the
contract did not change.

Commercial modules are released separately, from `nacre-enterprise`, as tarballs
on a GitHub Release there. They declare the core as a **peer** dependency at a
range — so the core and the modules move together, and a core outside that range
is a refusal at install time rather than a subtle failure at runtime.

## The short version

```bash
# Compose
git pull                              # or edit the image tag you pin
docker compose --profile full pull
docker compose --profile full up -d   # migrate runs first; api/mcp/worker wait
```

```bash
# Helm — the chart is attached to every release from 0.29.3, versioned with it
V=0.29.3
helm upgrade nacre "https://github.com/nacre-work/nacre/releases/download/v$V/nacre-$V.tgz" -f values.yaml
# the migration Job is a pre-upgrade hook; it completes before any pod is replaced
```

The chart's `appVersion` is the release, so an untouched `image.tag` already
names the images of the version you are installing; `--set image.tag` is only
for pinning one workload apart from the rest. From a checkout, the same chart is
`./deploy/helm/nacre` at the release's tag. Before 0.29.3 this said
`nacre/nacre`, a chart repository that never existed.

Then read [the checks](#after) below. If either command's migration step fails,
**stop** — the section on [when a migration fails](#when-a-migration-fails) is
the one that matters, and starting the new code anyway is the mistake this
document exists to prevent.

## Migrations run first, and nothing checks that they did

Both deployment shapes enforce the order structurally:

- **Compose** — `migrate` is a one-shot service in every profile, and api, mcp
  and worker each carry `condition: service_completed_successfully` on it. It is
  a separate service rather than a step inside the API on purpose: three
  replicas racing to migrate means two of them report a failure that is not one.
- **Helm** — the migration Job is annotated `helm.sh/hook: pre-install,pre-upgrade`
  at `hook-weight: "-5"`, so it runs and completes before any Deployment is
  updated. `hook-delete-policy: before-hook-creation` removes the previous Job so
  an upgrade is not blocked by an immutable object; a **failed** Job is
  deliberately kept, because `kubectl logs` on it is the whole diagnosis.

Outside those two shapes the order is yours to enforce, and there is now one
safety net:

> **`/v1/ready` refuses while the schema is behind the image.** It compares the
> migrations this build ships against `schema_migrations` and reports
> `schema: false` — so a pod started against an unmigrated database is `503`
> and never enters rotation, instead of reporting ready and failing every
> request. Under an orchestrator that is the difference between a rollout that
> halts and one that replaces working pods with broken ones.

A database that is **ahead** stays ready, which is the middle of a rolling
upgrade: the migrator has run for the newer build and the old replica has to
keep serving. Only what the running build ships and the database lacks counts.

The missing migration's name goes to the log and never into the response —
`/v1/ready` is unauthenticated, and a probe does not need to be told which
migration a deployment is missing.

This is a check, not a handshake: it says the schema is at least as new as the
code, and nothing stops you starting an old build against a new schema. The
per-version notes below say which releases that is safe for.

## What the migrator does

`node packages/core/dist/migrate-main.js`, the same image as everything else.

- **Forward-only. There is no down path** — no `--down`, no revert file, no
  generated inverse. Getting back to a previous schema is a restore, which is
  why [rolling back](#rolling-back) is a section about backups rather than about
  a command.
- **Idempotent.** Every already-recorded file is skipped; a re-run on an
  up-to-date database applies nothing and prints
  `{"msg":"migrations complete","applied":0,...}`.
- **Each migration and its ledger row commit together.** A failure rolls that
  one back and stops, so the database is never left holding a migration the
  ledger does not know about.
- **An applied migration cannot be edited.** The text is checksummed; changing a
  file that has run anywhere is refused by name, because the databases that
  already ran the old text would never receive the change.
- **`lock_timeout` is 10 s per migration**, so a migration needing an
  `ACCESS EXCLUSIVE` lock waits behind a long-running transaction for ten
  seconds and then gives up rather than queueing behind it and blocking every
  reader in the meantime. A `55P03` is not a broken migration — it is a lock it
  could not get, and re-running once the holder is gone is the whole remedy.
  `statement_timeout` is deliberately not set: a migration that legitimately
  takes minutes should be allowed to.

### The role, and why a wrong one only bites at upgrade time

The migrator connects as the role in `NACRE_PG_URL`, and that role must be a
**superuser or hold `BYPASSRLS`**. Several migrations read tenant tables; every
tenant table is `FORCE ROW LEVEL SECURITY`, which applies the policy to the
table's *owner* too, and the policy reads `app.current_org` — unset during a
migration.

The migrator refuses up front, naming the provisioning it needs. It is worth
knowing exactly when that refusal happens:

> **The privilege check runs only when there is something to apply.** A re-run
> against an up-to-date database is a no-op whatever role it connects as. So a
> deployment provisioned with the wrong role can migrate cleanly for months and
> fail on the first release that adds a migration.

If you are seeing that refusal for the first time during an upgrade, nothing is
broken and nothing has been half-applied — the check is before the first
statement. Provision the role and re-run:

```sql
ALTER ROLE <the role in NACRE_PG_URL> BYPASSRLS;
CREATE ROLE nacre_worker NOLOGIN BYPASSRLS;              -- if it does not exist
GRANT nacre_worker TO <the role in NACRE_PG_URL> WITH ADMIN OPTION;
```

`WITH ADMIN OPTION` is required and plain membership is not: migration `0008`
grants `nacre_worker` onward to `nacre_app`, and only a member holding ADMIN may
do that.

This is **not** the role the application connects as. The three roles and what
each may do are in [config.md](./config.md); the short form is owner → migrations
only, `nacre_app` → API and MCP with RLS applying, `nacre_worker` → the worker's
queue. In Helm the Job takes `postgres.migrations` and the workloads take
`postgres`, and the chart refuses if the Job is enabled and the second is unset.
Deployments with one role for both set `reuseApplicationCredential=true`
explicitly — it is an opt-in, never a fallback.

### When a migration fails

1. Read the message. It names the migration and says whether it was rolled back.
2. `55P03` — a lock it could not get. Find the holder
   (`SELECT * FROM pg_stat_activity WHERE state <> 'idle'`), let it finish,
   re-run. Nothing was applied.
3. The privilege refusal — provision the role above and re-run. Nothing was
   applied.
4. Anything else — the failing migration is rolled back, the ones before it are
   committed and recorded. **Do not start the new code.** The previous version's
   code against a partially-migrated schema is the state with the fewest
   guarantees. Roll the image tag back to the running version, which is safe as
   long as the migrations that did apply are additive, and open an issue with
   the message.

In Helm the failed Job is kept on purpose; `kubectl logs job/<release>-migrate`
is the message. `backoffLimit` is 3 and there is no `activeDeadlineSeconds`, so
a genuinely slow migration is not killed for being slow.

## Rolling back

**Rolling the schema back is a restore, not a command.** Take the backup
[backup.md](./backup.md) describes before an upgrade, not after it goes wrong.
That page also says the part that is not obvious: the database is dumped
*before* the bucket is copied, because ingest writes a document's bytes before
its row.

Rolling the *code* back while leaving the schema forward is safe **only** where
every migration in between was additive. This is a per-release fact and it is in
the per-version notes below; the shape to look for is a migration that drops a
column, tightens a `CHECK` or a unique constraint, or adds a `RESTRICTIVE` RLS
policy. Old code meets those as errors, not as missing features.

Three things move on a clock rather than on your command, and each closes a door
behind it:

- **`NACRE_COLLECTION_RETENTION_DAYS`** (default 7) is a *rollback window*, not
  a tidiness delay. The cheap way back from a layer reindex is moving
  `organizations.vector_collection` to the previous collection, and that works
  only while the previous collection still exists. The worker also reclaims the
  superseded vector slot inside the surviving collection on the same window, and
  that half is not reversible. See the reindex rollback runbook for the four
  states.
- **`NACRE_GC_GRACE`** (default 3600) is how long a deleted document's points
  survive before the collector purges them. A code rollback during a purge
  backlog is fine; the purge itself is not undone.
- **`NACRE_AUDIT_RETENTION_DAYS`** (default 400, floor 30) prunes the access
  log hourly. Deletion is irreversible and the retention floor is refused at
  startup rather than clamped.

## Mixed versions during the rollout

In Helm, api and mcp roll normally, so **two versions of the API answer requests
at the same time** for the length of the rollout. That is fine for an additive
release and is the thing to think about for one that changes a response shape —
a client can see both.

The worker uses `strategy: Recreate` deliberately: a rolling update would
briefly run two versions claiming from one queue.

In Compose there is no rollout — `up -d` replaces containers.

## After

```bash
curl -fsS localhost:8080/v1/health          # liveness, touches no dependency
curl -fsS localhost:8080/v1/ready           # postgres, qdrant, redis, s3
docker compose logs migrate | tail -1       # {"msg":"migrations complete",...}
```

Then drive one real thing rather than trusting the checks: a search that returns
a known document, and an ingest that reaches `indexed`. Both surfaces —
`/v1/search` and the MCP tool — because they are two code paths and a release
has broken one of them before.

`/v1/ready` returning 200 now covers the schema as well as the dependencies,
which is most of what used to make it weak. It still cannot tell you that a
release behaves the way you expect — that is what driving one real search and
one real ingest is for.

### When a release changes what a point carries

A migration moves the schema and the migrator is the thing that runs it. There
is no equivalent for the *index*: a release that changes what gets written into
a point changes it for documents written **after** the upgrade, and every
document already in the collection keeps whatever it was written with.

Nothing here breaks when that happens, and that is the difficulty — a filter, a
payload field or a vector slot that half the corpus lacks answers normally for
the half that has it. So the release note says so, and the remedy is always the
same command:

```bash
docker compose run --rm api node packages/api/dist/rebuild-collection.js --org {slug}
```

It reads the collection name and the per-layer slots from Postgres, recreates
the collection and requeues every live document, so everything is written by the
build you are now running. It re-embeds, so it costs what the original ingest
cost — plan it like a reindex rather than like a restart, and note that search
keeps answering from the old collection until it completes.

The one release so far that asks for it is the one that made search hybrid: the
`bm25` slot is filled at ingest, so until a rebuild the lexical half of every
query sees only documents ingested since the upgrade. Dense retrieval is
unaffected and no result is wrong; what a rebuild buys is that exact-term
matching covers the whole corpus rather than the recent end of it.

---

## Per-version notes

Each section says what the version asked of an operator. A release that asked
nothing says so.

### 0.41.8 — a security release; read this before upgrading

Fixes to authentication and sessions. No migration.

**Compose.** The API's own port (8080) is published on `127.0.0.1` only, and the
API trusts one proxy, so sign-in limits count real clients behind the `web`
front door instead of everybody as one. Three things to check:

- A `.env` copied from an earlier `.env.example` carries `NACRE_TRUST_PROXY=0`,
  which still wins. Remove the line.
- Something on another host calling port 8080 should call the `web` port
  (8082), which serves the same API. To keep 8080 published set
  `NACRE_API_BIND=0.0.0.0` and `NACRE_TRUST_PROXY=0`.
- With a TLS proxy in front of `web`, set `NACRE_TRUST_PROXY=2`. An
  `NACRE_API_HOST_PORT` that included an address belongs in `NACRE_API_BIND`.

**Helm.** `limits.trustProxy` now defaults to what the chart renders — one for
`web`, one for the ingress. Set it if a load balancer appends to
`X-Forwarded-For` in front of the ingress. `--reuse-values` carries the old `0`
forward; set `limits.trustProxy=null`.

**What behaves differently.**

- A disabled or demoted account loses its authority on its next request, not
  when its access token expires. A console or script holding a disabled user's
  token gets `401`.
- Changing, resetting or recovering a password disconnects the applications
  connected to act as that person. They are approved again through the consent
  screen. Disabling an account ends its sessions for good.
- Adding a second factor to an account that has one takes a code or a key from
  it. A client calling `POST /v1/me/second-factor` or `.../webauthn` for a
  second factor sends `code` or `assertion`.
- Service account keys of a deleted organization are refused.
- `init` run against an existing organization refuses an address that is not
  already one of its administrators, and sets no password where the
  organization has other people in it.
- `/metrics` answers on exactly that path, and the front door refuses a path
  starting `//` or containing an encoded slash.

Fixes from a security audit. No migration. In the order they can bite:

- **Mail over `smtp://` now requires STARTTLS** unless the relay is on this
  host. For a plaintext relay on a private network add `?requireTLS=false` to
  `NACRE_SMTP_URL`.
- **`rediss://` is now really TLS**, with the certificate verified; it used to
  be spoken in plaintext. A private CA goes in `NODE_EXTRA_CA_CERTS`. A
  `NACRE_REDIS_URL` that is not `redis://` or `rediss://` — `localhost:6379`
  included — is refused at start-up.
- **The parser bounds memory and time.** An extraction may use
  `NACRE_PARSER_EXTRACT_MEMORY_MB` (1024 in Compose, 384 in the chart); raise
  it, and the container's limit, if large documents start to fail. A URL that
  could not be fetched is refused in one wording whatever went wrong, and
  `168.63.129.16` is never fetched from.
- **The chart**: with `web.enabled: false` the Ingress routes only `/v1`,
  `/.well-known` and `/oauth` to the API. An enabled embedding adapter gets a
  NetworkPolicy admitting only this installation's pods; set
  `embeddingAdapter.restrictIngress: false` if something else calls it.
- **The embedding adapter refuses a body over 16 MiB** or one that does not
  arrive within a minute.
- **The `nacre` command** no longer sends a stored sign-in to a different
  `NACRE_API_URL`. Run `nacre login` against it, or set `NACRE_TOKEN`.
- **A service account name or an address with control characters is refused.**
  A notification reaches at most fifty addresses.

**New limits on what a request may carry.**

No migration and no new variable. Pull the images. What a client can now see:

- A document `title` and `external_id` are at most 2048 characters and hold no
  NUL, a search query is at most 8192 characters, and a document's `metadata` is
  at most 8 KiB. MCP `ingest_document` is held to the same size limit as REST.
- A request path that begins with `//` is refused.
- `POST /v1/me/password` counts against the sign-in limit and can answer `429`.
- A connected application can no longer reset the password of its own person.
- A password change, an administrator's reset and disabling an account now end
  any reset link already sent.
- A layer's recall check shows `scores` and `unresolved` only to somebody who
  administers the layer.
- Deleting a group or removing a member says which denies that lifts.
- MCP no longer accepts `subscriptions/listen`; nothing here ever sent a
  notification.
- A model server's reply is read up to a byte limit, and an embedding provider
  whose name does not resolve within five seconds is refused.
- Text for a notification may not contain `host.tld:port`, or a dotted name
  followed by a path, query or fragment.
- A skill may not hold two paths that differ only in case.

### 0.41.7 — asks nothing of an operator

The dependency floor is five days now rather than two weeks, and this is what
the shorter one admits. The MCP server moves to `@modelcontextprotocol/server`
`2.5.0` (and the client to match), `jose` to `6.3.1`, `nodemailer` to `10.6.5`,
`undici` to `8.14.1`, and the parser to `pdf-inspector` `1.27.2` — the
parser's suite run against it. The development chain's `minimatch` moves past
GHSA-3924-r96c-gp9w. No migration, no new variable. Nothing to configure: pull
the images.

### 0.41.6 — asks nothing of an operator

A routine dependency sweep, no migration and no new variable. `jose` moves to
`6.2.18` (api, core), `nodemailer` to `10.6.2` and `undici` to `8.14` (core),
and the parser's two extractors to `pdf-inspector` `1.27.1` and
`firecrawl-anydoc` `0.2.5` — each the newest release at least two weeks old,
and the parser's suite run against both. The development chain's `cross-spawn`
moves past its three advisories. `@modelcontextprotocol/server` and `client`
stay at `2.4.0`, their newer release being younger than that, and TypeScript
stays on 6, since `typescript-eslint` does not yet admit 7. Nothing to
configure: pull the images.

### 0.41.5 — asks nothing of an operator

Fixes from code scanning, no migration and no new variable. Nineteen places
stripped trailing slashes with `/\/+$/`, which is quadratic in a long run of
the character — one of them on the RFC 8707 resource indicator a consent
carries, which any signed-in member can send — and the email rule, the IPv6 dotted
quad, `withoutHosts`'s rules and the console link a proposal names had the
same shape. All are linear now, and
`lint:trailing-strip` refuses the idiom. Every answer is unchanged: the email
rule is held case for case against the expression it replaced. The SDK exports
`trimTrailing` beside the client. Nothing to configure: pull the images.

### 0.41.4 — asks nothing of an operator

A routine dependency sweep, no migration and no new variable. `jose` moves to
`6.2.14` (api, core) and `@modelcontextprotocol/ext-apps` to `2.0.4` (mcp) —
both already past this project's two-week floor, nothing load-bearing, and
`@modelcontextprotocol/server`/`client` and `@qdrant/js-client-rest` stay where
0.41.3 left them. Nothing to configure: pull the images.

### 0.41.3 — asks nothing of an operator

A routine dependency sweep, no migration and no new variable. The one fix
worth naming: `@qdrant/js-client-rest` moved to `1.20.0`, which itself pins an
exact `undici` the workspace's own override no longer matched (the override's
selector was `undici@<7.29.1`, and the client's new pin is exactly `7.29.1`),
so the transitive `undici` this process talks to Qdrant through had drifted
onto a version carrying four high and four moderate advisories — a
content-encoding/TLS-renegotiation denial of service, cache poisoning via a
cross-origin redirect, and a TLS-option-drop certificate bypass among them.
The override's floor moves with it, to `undici@<7.30.1`, which is the fix: not
a new vulnerability introduced by this release, but one this workspace's own
pin would otherwise have reintroduced silently the next time `@qdrant/js-client-rest`
took a patch.

Everything else that moved — `@modelcontextprotocol/server`/`client`,
`jose`, `nodemailer`, and the dev-only `@redocly/cli`, `typescript-eslint` and
`vite` — is each package's newest release at least two weeks old, with nothing
load-bearing bumped across a major: TypeScript stays at `6.0.3` because
`typescript-eslint`'s newest release does not yet support TypeScript 7.

### 0.41.2 — a security release

**One migration, and two things to check if they describe you.**

- **If `.env`'s `NACRE_JWT_SECRET` (or `NACRE_JWT_SECRET_PREVIOUS`) is still the
  value `.env.example` used to ship, generate a real one before upgrading.**
  Both are now refused unconditionally, in both `loadJwtKeys` and
  `loadJwtVerification`, because a signing key anybody reading the source can
  see is a key anybody reading the source can forge tokens with — there was
  never a safe default to leave in place. `.env.example` ships the variable
  empty now; `printf 'NACRE_JWT_SECRET=%s\n' "$(openssl rand -base64 32)" >>
  .env` is the one line this asks for, and every session the old secret signed
  ends with it.
- **Migration `0045` can fail, and that is the point.** It adds a `UNIQUE`
  index on `organizations.vector_collection`. On an installation where two
  organizations already share one Qdrant collection name — a latent collision
  the code never checked for — this migration refuses rather than applying
  silently over data already in that state; it names the index in its error.
  Resolving which organization actually owns the collection and rebuilding the
  other's from Postgres (`rebuild-collection --replace`, see
  [the reindex rollback runbook](operations/reindex-rollback.md)) is an
  operator decision the migration should not make for you. An installation
  with no such collision applies it instantly — it is one index on a table
  with as many rows as organizations.

What changed underneath, for an operator reading the log afterwards:

- **A skill's zip is rejected on its total compressed size, and before the
  permission check that would otherwise run after parsing it.** A write-skill
  call from somebody who may not write there now gets refused before any
  CPU goes into the zip at all, on both REST and MCP.
- **A raw backslash in a request path is refused by nginx itself, not only by
  the API behind it.** `/v1/..\metrics` used to resolve two different ways on
  the two sides of the proxy; both now agree, at the edge.
- **A revoked service account's refresh token stops working on its next
  rotation, not only on its next sign-in.** Rotating used to re-check the
  person's `disabled_at` and never the service account's own revocation.
- **An organization can never again lose its last `org_admin` to a race.**
  Two concurrent demote/disable requests targeting different administrators
  used to each pass the count check before either wrote; the guard now takes
  an advisory lock on the organization first.
- **A deleted layer and a document being ingested into it can no longer cross
  paths.** The two lookups now take row locks that serialize them.
- **A narrowed delegation's workspace listing matches its layer listing.**
  `GET /v1/workspaces` was the one surface that still ignored the narrowing.
- **An unscoped login or recovery lookup is bounded** at 500 organizations
  scanned, rather than unboundedly, on the one path with no slug to narrow it.
- **The sign-in and enrolment challenge is excluded from the idempotency
  cache**, like every other once-shown credential 0.38.0 already excluded —
  this one was missed, and `/v1/me` is excluded from the response cache as a
  second line of defense.
- **A Client ID Metadata Document client's consent screen and its
  `/oauth/authorize` apply the same freshness rule.** The two could
  previously disagree about how stale a cached document was allowed to be.
- **A delegated token can no longer list or revoke a connection it did not
  approve**, matching the refusal `POST /v1/oauth/consent` already had.
- **A symlink is no longer followed during CLI ingest**, in `collect()` or
  `watch()`.
- **A transient parser outage is retried rather than classified as permanent**
  — `classifyIngestFailure`'s availability check runs before its substring
  match on "parser" in the message, which used to shadow it.

Every item above came out of this project's own first security audit of
itself; the full write-up is
[`docs/security-audits/2026-11-01/`](security-audits/2026-11-01/REPORT.md).

### 0.41.1 — dependency fixes: zod, nodemailer and undici past their advisories

**No migration and nothing to configure: pull the images.**

- **zod 4.6.7** under the MCP SDK. Below 4.6.6, validating an oversized
  constrained collection can exhaust memory, and the MCP transport validates
  every tool's arguments through it — a high-severity advisory on a surface a
  connected client reaches.
- **nodemailer 10.1.7** and **undici 8.12.2** (and 7.30.1 under the vector store
  client), each past a moderate advisory.
- Everything else moved to its newest release at least two weeks old; the
  development chain (vite, vitest, eslint) is past its advisories too.

A deployment installing `@nacre.work/core` from the registry into a workspace of
its own resolves these through the package's ranges: refreshing its lockfile is
enough, and no override is needed for any of them.

### 0.41.0 — a budget per caller, registration bounded, and clients identified by their metadata document

**Nothing to do on most installations; read the first item if anything you run
sends more than ten requests a second as one principal.**

- **Every authenticated request now counts against the caller.**
  `NACRE_RATE_REQUESTS_PER_MIN`, 600 by default, on REST and MCP as one budget,
  per principal — a person, a service account, or a delegation counted as its
  person. Until now only search and ingest were counted, so a client in a loop
  over a listing or `tools/list` was bounded by nothing. A bulk job that runs as
  one service account above that rate will start seeing `429`s with a
  `Retry-After`; raise the variable (the chart's `limits.requestsPerMin`) rather
  than spreading the job across accounts.
- **The window slides.** Search, ingest, sign-in and the new limits all count
  the current window plus the overlapping part of the previous one, where they
  used to reset on a fixed boundary. The nominal rates are unchanged; what goes
  away is the burst of twice the limit across a boundary. A refused request is
  no longer counted, and `Retry-After` is the time until the next request fits —
  which can be longer than the rest of the current window, up to two windows.
- **`rate_limited` is written once per window, not once per refusal.** A
  client hammering a limit used to write an access-log row per request.
- **`/oauth/register` is limited per client address**:
  `NACRE_RATE_CLIENT_REGISTRATION_PER_HOUR`, 100 by default, counted the way
  sign-in counts one, so `NACRE_TRUST_PROXY` matters here too. A refusal is
  `429` with `{"error": "temporarily_unavailable"}`.
- **Registrations nobody approved are deleted** by the worker after seven days
  unseen. A client with a consent — revoked or not — is never deleted, and one
  being approved is not, because reaching the consent screen marks it seen.
  Nothing in the console changes: an unapproved client was never on a screen.
- **A client may be identified by the URL of its metadata document**, beside
  registering. The authorization server metadata now advertises
  `client_id_metadata_document_supported`, and an MCP client that has a
  document will use it instead of registering. The API fetches the document
  through the egress guard — public addresses only, no redirects, five seconds,
  five kilobytes, cached between five minutes and a day. **On `airgapped`, or
  anywhere the API must make no outbound request a client chose, set
  `NACRE_OAUTH_CIMD=false`** (the chart's `oauth.metadataDocuments`);
  registration is unaffected. An intranet client's document needs its origin in
  `NACRE_OAUTH_CIMD_ALLOWED_ORIGINS`. The consent screen names such a client by
  the domain that served its document, and says so when the code goes to a
  program on the same computer.
- **The SDK honours `Retry-After`** on a retried `429` or `503`, up to ten
  seconds, and hands a longer wait back as `NacreError.retryAfter` rather than
  sleeping through it.
- **A module can hold an organization to limits of its own** through the eighth
  extension point, `registerRateLimits` — a total across everybody in it, and
  its own per-caller, search and ingest numbers. Nothing changes without one:
  the open core does not count an organization's total at all. `tenancy` is
  the module that uses it.

**Migration `0044`** adds three columns to `oauth_clients`, an index on it, and
indexes on `client_id` in `oauth_consents` and `oauth_authorizations`, which
neither had. All three tables are small; the index builds take a brief lock on
each. It grants `nacre_app` the columns the metadata cache rewrites and
`nacre_worker` `DELETE` on `oauth_clients`, for the sweep.

### 0.40.0 — linking people and groups to an identity provider without SQL

**Nothing to do, unless you linked groups by hand — then read the migration
note.** `users.external_id` is the subject an identity provider signs a person
in as, and `groups.external_id` is the id a directory sync addresses a group by.
The commercial SSO module reads both, and until this release nothing in the
product could write either: an installation that bought SSO opened `psql` before
anybody could sign in through it.

- **REST.** `POST /v1/users` and `PATCH /v1/users/{id}` take `external_id`
  (`null` on the `PATCH` unlinks), `POST /v1/groups` takes it, and
  `PATCH /v1/groups/{id}` is new and sets or clears it. Both `User` and `Group`
  now carry `external_id`, `null` when unlinked — an additive change.
- **CLI.** `nacre users link <id> <subject>` and `nacre users unlink <id>`,
  `nacre groups link <id> <directory-id>` and `nacre groups unlink <id>`, and
  `--external-id` on both `create` commands.
- **Console.** The **People** screen's **Edit** dialog carries the subject, a
  group has a **Link** action, and a linked account or group is tagged
  `linked`.

A subject already on another account in the organization, or a directory id
already on another group, is a `409` that says which kind of id it was. A
platform administrator's subject is not changed through this surface — the same
`403` every other write to that account answers. Setting or clearing a user's
subject is recorded as `update_user` with `external_id` in the detail; a group's
is the new action `update_group`.

**Migration `0043` can refuse.** It adds a unique index on
`groups (org_id, external_id)` for linked groups: SCIM finds a group by that id
and replaces its people, so two groups linked to one id would have had a sync
land in whichever a lookup found first — and with it, that group's grants. If
somebody linked two groups to one id by hand, the migration fails naming
`groups_org_id_external_id_key`. Find them as the role that owns the schema:

```sql
SELECT org_id, external_id, array_agg(name) AS groups
  FROM groups WHERE external_id IS NOT NULL
 GROUP BY org_id, external_id HAVING count(*) > 1;
```

Unlink all but the one the directory means (`UPDATE groups SET external_id =
NULL WHERE id = …`), then run the migrator again. Nothing was applied by the
failed run.

### 0.39.1 — an MCP transport that kept every request, and a search that read the organization

**Upgrade the MCP transport promptly; the migration takes a short write lock.**
Two defects found by putting the stack under load, neither visible to a suite.

The MCP transport grew by about 80 KB on **every** request and never gave it
back: each request builds its own server, and building one compiled every tool's
input schema with Ajv, on a validator the SDK keeps for the life of the process
and which keeps everything it compiled. With its heap capped at 200 MB the
transport died with `JavaScript heap out of memory` after some 3,600 searches;
uncapped it simply takes longer. A schema is compiled once per process now. The
same change makes a search over MCP cost about half the CPU it did, so the
transport's throughput roughly doubles on the same hardware. If you had been
restarting `mcp` on a schedule, or raised its memory limit, you no longer need to.

Every search ended by looking its hits up in `chunks` by `point_id`, which had no
index, so Postgres walked every document of the organization to find ten chunks —
cost growing with the corpus, at 36 ms a search on 27,000 chunks. Migration
`0042` adds `chunks_org_point_idx`, and the query now looks the chunks up first
and joins outward, so a small, never-analyzed `layers` table cannot lead the
planner back to the walk. On that corpus searches went from 65 to 125 a second
with Postgres at a third of the CPU. It is not built
`CONCURRENTLY`, because the migrator applies each file in a transaction: writes
to `chunks` — the worker indexing — wait for the build, roughly a second per
million rows, while searches go on. Where that is too long, build it first
without the lock and `0042` finds it and does nothing:

```sql
CREATE INDEX CONCURRENTLY chunks_org_point_idx ON chunks (org_id, point_id);
```

### 0.39.0 — rebuilding a collection that survived a restore

**Nothing to do unless you restore.** `rebuild-collection` takes `--replace` now,
for a database restored onto a vector store that kept running: the collection
exists and no longer matches Postgres — a restored document flagged deleted in
the index is never found, and a newer one's points take places in `top_k` that
nothing fills. Without the flag, a collection that exists is still refused. See
[operations/restore-from-backup.md](./operations/restore-from-backup.md), step 4.

The rebuild is a library function now, `rebuildOrganizationIndex` in
`@nacre.work/core`, and the command is its command line: a restore that brings
Postgres back on a running installation is a second caller, and two answers about
what an organization's collection is made of would be two answers about the thing
every search depends on.

### 0.38.3 — Search offers Delete only where you may delete

**Nothing to do.** Every search result carried a **Delete** button, so a member
who only reads was offered one on every hit and refused by each. Deleting a
document needs `write` on its layer — the same check as adding one — and the
Search screen now asks which layers the caller may write and offers **Delete**
only there. The server's answer is unchanged; this is the screen stopping
offering what it refuses, the Layers screen's 0.38.1 fix one screen over.

### 0.38.2 — three console fixes, each now a rule

**Nothing to do.** Three things on the console, found by walking it to write
its manual:

- The **People** screen's **New group** and **New user** sat in the middle of
  the row instead of at its right edge, where every other screen puts its
  actions.
- The **Access log** printed every id it could not see as a whole value: a
  search's returned documents as a run of full uuids, and a grant's
  `scope: layer:<uuid>`. Every id there is shortened now, wherever in a value it
  occurs, a list stops after five with how many more there are, and a list of
  slugs reads `handbook, engineering`. The export still carries every id whole.
- The **Security** screen's "No second factor" box centred its words and put
  its buttons at the left.
- Four controls had **no accessible name**, so a screen reader announced only
  the kind of control: the principal and scope pickers in **Issue a grant**, the
  member picker on a group, and the boxes showing a new password or a new
  service account key once. Each is named by the words beside it now.

`scripts/layout-rules.mjs` gains a rule for each — head actions at the edge,
ids shortened in a table, an empty state's actions centred, every control
named — and a console built on the extension seam is held to them from the
version that ships them. `picker` takes an optional second argument, the
control's name, which defaults to its noun with a capital.

### 0.38.1 — the Layers screen by permission

**Nothing to do.** The Layers screen offered **Rename**, **Model** and
**Delete** on every row to whoever could see the row, so a member who only
reads a layer was shown three controls the server refuses them. It offers each
where the caller may use it now: renaming and deleting need `admin` on the
layer's workspace, moving a layer onto another model needs `admin` on the layer,
and **Skill** stays on every row because reading a skill needs only seeing the
layer. Nothing about what the server permits changed — the refusals were always
there, and this is the screen stopping offering them. `Layer` in the SDK carries
`workspaceId`, which the server has always sent as `workspace_id`.

### 0.38.0 — a security release

**One migration, and three things to check if they describe you.** Migration
`0041` adds `prune_admin_proposals` and an index; the migrator applies it as
usual and nothing is rewritten. Everything else is a fix that needs nothing
from you, except where one of these is true:

- **You embed the console in a frame.** The front door now sends
  `X-Frame-Options: DENY` and `frame-ancestors 'none'` on the console, because
  the console's own policy is a `<meta>` tag and a browser ignores
  `frame-ancestors` there. Any site could otherwise frame it over its own page,
  the consent screen's Approve included. A portal that iframed the console
  stops showing it; open it in its own tab instead.
- **Your parser reaches another container by name.** In Compose the parser is
  on a network of its own, shared with the worker and nothing else, so it no
  longer reaches Postgres, Qdrant or Redis. A deployment that set
  `NACRE_PARSER_ALLOW_PRIVATE_URLS=true` to index a wiki running as another
  container on the default network must add that container to the `parsing`
  network in its own override. The embedding adapter likewise takes only the 22
  variables it reads, rather than all of `.env`.
- **A client retries a credential call with the same `Idempotency-Key`.** A
  response carrying a once-shown value — a generated password, a service account
  key, the codes of a second factor, a session — is no longer stored in the
  idempotency cache, where it sat in plaintext for 24 hours. A retry with the
  same key therefore runs the call again rather than replaying it. A repeated
  `POST /v1/users` answers `409` for the address it already created.

What changed underneath, for an operator reading the log afterwards:

- **A delegation narrowed to some layers administers nothing outside them**, and
  no longer counts as the organization's administrator at all. Renaming,
  deleting or reindexing a layer, its grants and its reference queries all check
  the narrowing, as reads always did. T42–T44.
- **A document deleted, or re-sent, while it is being indexed stays deleted or
  stays the new version.** A worker pass is fenced on its own claim, writes its
  points while holding the document's row, and a delete takes that row first.
  The old order could return a deleted document until the collector ran.
- **An upload ticket asks its authority again on redemption**, so a connection
  or a service account revoked after minting uploads nothing (`404`).
- **Decided proposals are pruned** at `NACRE_AUDIT_RETENTION_DAYS`, like the
  access log that records them, and a connection may hold at most 25 waiting. A
  skill proposal shows every file's text, and one over 40,000 characters is
  refused. Write a larger skill on the Skills screen or in the skill panel.
- **Consent's Cancel goes through the server**, which checks the client's
  registered redirect, so a hand-written consent link cannot redirect elsewhere.
- **Recovery links and WebAuthn sign-in are limited per client**, like
  password sign-in, and a recovery link that never existed costs no scrypt.
- **`/metrics` reports the reindex and retired-collection gauges** on a
  deployment connecting as `nacre_app`, where they were silently absent.
- **The parser bounds a fetch at 60 seconds overall** and parses eight
  documents at once; a ninth waits, then gets `503`, which the worker retries.

### 0.37.1 — the Connections screen by role

**Nothing to do.** "Connect a client" on the Connections screen now shows a
member the MCP endpoint and how a client takes it, and nothing else. The
administrative MCP and the REST API, with its example requests and the link to
the contract, are shown to somebody who administers the organization. A
member's agent needs only the MCP endpoint — the client sends them here to sign
in — while every REST example needs a service account key, which only an
administrator can mint. `GET /v1/endpoints` is unchanged and still answers
anybody who asks with the REST base; this is what the screen draws, not what
the server tells.

### 0.37.0 — the grants panel, and a module's read can open it

**No migration and nothing to configure.** `list_grants` on the administrative
MCP opens a panel: the grants, a Revoke on each, and — listed by a layer or a
workspace — a form to give access there. Every press is a proposal the person
applies, as before.

`registerMcpTools` gains an optional `panel` on a read, so a commercial module's
listing can open the same panel; the commercial `acl-advanced` module does from
its 0.12.0, for documents. A module built against an older core sends nothing
new and is unaffected.

`list_grants`'s answer to the model is unchanged; the panel's data is in the
result's `_meta`.

### 0.36.1 — `undici` 7.30.0 under the vector store client

**No migration and nothing to configure: pull the images.** `@qdrant/js-client-rest`
pins `undici` at exactly 7.29.0, which carries two high-severity advisories —
a TLS certificate check that a dropped connection can skip, and a WebSocket
denial of service — and five moderate ones, every one fixed in 7.29.1. The
newest release of that client still pins the old one, so the workspace
overrides it: the images, built from this lockfile, carry 7.30.0.

The override travels with the **images** and not with the npm packages. A
deployment that installs `@nacre.work/core` from the registry into a workspace
of its own resolves the client's pin itself, and should add the same override
there — `"pnpm": { "overrides": { "undici@<7.29.1": "^7.29.1" } }`, or npm's
`overrides` — until the client releases a version that moves it.

### 0.36.0 — the administrative MCP's read panels

**No migration and nothing to configure.** Four reads on `/mcp/admin` open a
panel in a client that renders MCP Apps — the access log, connections,
effective access, and a new read tool, `layer_status`, for one layer's health.
A client that does not render them gets the same answers as text, exactly as
before.

An administrative connection approved before this release is offered
`layer_status` and the panels on its next `tools/list`; nothing about what it
may do changed. The Connections panel's Revoke is the existing
`revoke_connection` proposal, applied by the person like any other.

The built-in guide and the default skill change by two sentences, so an agent
updating a document it found sends that document's own `external_id` rather
than inventing one. An organization that wrote its own skill keeps it; the guide
reaches everybody.

### 0.35.0 — notifications and alert rules on the administrative MCP

**Migration 0040, and nothing new to configure.** It adds `notifications`, an
outbox, and `alert_rules`, and gives the worker read access to skill versions
and OAuth connections, which a rule asks about. Both tables hold user ids and
never an address.

**The relay reaches the worker now**, because the worker is what sends. Under
Compose it already did — `.env` is read by every application service. The chart
gives the worker `NACRE_SMTP_URL` and `NACRE_MAIL_FROM` from the same `mail.*`
values as the API, and gives the MCP transport `NACRE_MAIL_FROM` alone, which is
how it knows to offer the tools; the relay's password stays out of that pod.
**Under `networkPolicy.strict`, add the relay to the worker's egress** as it is
already in the API's: without it a notification is retried, then recorded as
failed in the access log, and nothing else says so.

An installation **without** a relay changes nothing: the four tools are not
offered, the worker sends nothing, and no rule exists to evaluate.

`oauth.consent` events carry `surface` from this release on. Older ones do not,
so an `admin_connection` rule reads approvals made after the upgrade — which is
the only window a rule created after it looks at anyway.

### 0.34.0 — the administrative MCP writes, as proposals a person applies

**Migration 0039, and nothing to configure.** It adds `admin_proposals` — a
change an agent proposed on `/mcp/admin`, waiting ten minutes for its person to
apply it — and a unique key on `oauth_consents (id, org_id)` that the new
table's composite foreign key needs. The worker sweeps expired proposals once a
minute, so it has to run the new image too; until it does, an expired proposal
is still refused (the check is on `expires_at`, not on the status) and is only
recorded late.

Eighteen write tools appear on the administrative MCP, each opening a change
panel in a client that renders MCP Apps. **A client that does not** — a
terminal — leaves the proposal on the console's new **Proposals** screen, which
a line above every other screen links to while something is waiting. Nothing changes for an
ordinary `/mcp` connection, and an administrative connection approved before
this release is offered the writes on its next `tools/list`: the consent screen
always said changes were the person's to make, and they still are — pressing
Apply is that.

**`GET /v1/endpoints`** says where a client connects — the REST base, the MCP
endpoint, and for an organization administrator the administrative one — from
`NACRE_CANONICAL_URL` and `NACRE_MCP_CANONICAL_URL`, and the console's
Connections screen shows them with example requests. **If those addresses are
wrong, the screen is now where people read them**: check that
`NACRE_CANONICAL_URL` is the name your users reach the front door by, and set
`NACRE_MCP_CANONICAL_URL` on the API as well as on the MCP process if the
transport is published at a different origin.

### 0.33.0 — the skill panel

**Nothing to do.** A fourth MCP App view, `ui://nacre/skill.html`, opens from
`get_skill` and `list_skills` in a client that renders apps; a client that does
not ignores it. `get_skill` gains `writable` and, for a layer's skill,
`by_agent`; `update_skill` takes `zip_base64` as an alternative to `files`, and
no longer requires `files` on its own — exactly one of the two. No schema
change, no variable.

### 0.32.0 — the administrative MCP reads, and the access log names the connection

**Migration 0038, and nothing to configure.** It adds `oauth_consents.surface`,
puts it in the one-connection-per-application key so the same application can
be connected to both resources, and admits `mcp-admin` in the access log's
`surface`. Every existing connection is `default` and keeps working unchanged.

The MCP process now also serves `/mcp/admin`, and both it and the API serve
`/.well-known/oauth-protected-resource/mcp/admin`. Nothing reaches the new
resource until an organization administrator approves a connection to it on the
new consent screen, so serving the path admits nobody by itself. **A front door
or ingress that routes `/mcp` by exact match** rather than by prefix will not
reach it — the Compose front door and the chart both route by prefix, and need
nothing.

**`audit_events.client` is written now**, as `connection:<id>`, for every
request made through a connected application. Rows written before this release
have none; a query filtering on it reaches back only to the upgrade.

And the question 0.31.1 could not answer from the log is answerable for anything
after it: an approval an application tried to make with its own token would
carry its connection.

### 0.31.1 — a connected application can no longer approve a wider connection

**A security fix; upgrade.** The consent endpoint checked that the caller was a
person and not that the person was signed in. A connected application's token
*is* its person's, and the API accepts it — so an application connected with a
restricted ceiling could register a client of its own, approve a connection for
it with its own token and no ceiling, and exchange the code for one that reaches
everything its person does. Every release since a person could approve a
connection as themselves has it.

`POST /v1/oauth/consent` now refuses a connection's token with the `404` it
gives every caller who may not approve, and stores nothing. A person approving
in the console is unaffected. Nothing to configure and no schema change.

**The access log cannot tell you whether it happened**, and that is worth
knowing before reading it. Every approval is recorded as `oauth.consent` with the
client's name, but the actor is the person either way: the log records whose
token it was and not which connection carried it. What is checkable is the
result. Each person's connections are on their Connections screen, and an
administrator's lists the organization's. A connection nobody remembers
approving, especially one for a client named like an application already
connected, is the sign. Forgetting it there ends it on the next request.

### 0.31.0 — the consent screen's Edit skill box, and what a connection is listed

**Migration 0037**, run by the migrator as usual: the CHECKs on
`oauth_consents.permissions` and `oauth_consent_layers.permissions` admit `skill`
beside `read`, `write` and `admin`. Nothing is rewritten — the new constraint
admits a superset. Rolling back to 0.30.0 is safe: that build hands a stored
`skill` to the resolver as a value no permission matches, so a connection
approved with the box simply cannot write the skill again until you upgrade, and
gains nothing.

**The consent screen offers "Edit skill", per layer**, on the layers the person
administers. Ticked, the connection may write that layer's skill — through
`update_skill` or `PUT /v1/skills/layers/{id}` — and nothing else: `skill` is not
a permission, the resolver never sees it, and one file in the API reads it. A
connection whose ceiling holds `skill` on some layer is now offered
`update_skill` in `tools/list`; one that holds `admin` still is.

**Three answers change for connected applications, and each is a correction.**

- **A narrowed connection is listed only its layers.** `GET /v1/layers` and the
  MCP `list_layers` tool listed a connection narrowed to one layer every layer
  its person reads, with names and document counts, and the MCP catalog also
  ignored the connection's ceiling — a `{write}` connection was listed every
  layer its person reads. Both now list what the connection reaches. An
  integration that read layer names it was never narrowed to will see fewer.
- **`GET /v1/oauth/consents` matches its contract.** Each `layers` entry is
  `{ id, permissions? }` — what the server already sent, while the contract
  said bare ids — and `permissions`, documented all along, is now sent. The
  SDK's `Connection.layers` is that object array; it used to come back as
  `[object Object]` strings.
- **A layer says what the caller may do on it**: `permissions` on every item of
  `GET /v1/layers`, and in the SDK's `Layer`. The contract also had the layer's
  `failed_count` filed under `Document`; it is under `Layer`, where it was
  always sent.

The Connections screen now says under each application what it may do.

### 0.30.0 — skills on the console

Nothing to do, and nothing in the schema. The console has a **Skills** screen:
the organization's skill with its history, files and the two markers, and
every layer the caller can reach with its skill. A layer's skill also opens
from **Skill** on the Layers screen. Writing, loading a folder or a `.zip`,
clearing and restoring all go through the same REST surface as before, so the
access log records them as `rest`.

A platform administrator gets the installation's skill on that screen. Until
now it could only be written through the API.

### 0.29.4 — a document re-ingested during a reindex is not left behind

Nothing to do. A document re-sent while its layer was being moved onto another
model could be counted as migrated without the new model's vector: ingest
replaces a document's points under fresh ids and writes only the live slot, and
nothing cleared the marker the reindex had already set on it. The switch then
moved the layer onto a slot that document was absent from, and it stopped
matching dense search — lexical search still found it — with no error anywhere.
A re-ingest now clears the marker, and the embedding pass marks a document only
if its points are still the ones it wrote to.

**If a layer of yours finished a reindex while documents in it were being
re-sent**, those documents may be missing from the new slot.
`rebuild-collection --org {slug}` re-indexes every document onto the slots the
layers use now, and is the remedy: re-sending identical content does not help,
because an unchanged document is not re-indexed, and `retry` applies only to a
document that failed.

### 0.29.3 — the Helm chart is public, and attached to the release

Nothing to do for Compose. **For Helm**, the chart is in this repository at
`deploy/helm` and every release from this one carries it packaged, at
`https://github.com/nacre-work/nacre/releases/download/v0.29.3/nacre-0.29.3.tgz`
— see [the short version](#the-short-version). Its `version` and `appVersion`
are the release's; a chart installed before this, from wherever it came,
continues to work with the same values.

The migrations Job applies the migrator of every module named in `modules`, by
that list, after the core's. It used to apply whichever module migrators the
image happened to carry; a deployment that names its modules sees the same
migrations run, and one whose image carries modules it does not load no longer
creates their tables.

The four runbooks about operating the product are in
[`docs/operations`](./operations/): restoring from a backup, rotating the JWT
key, rolling back a reindex, and a climbing tombstone backlog.

### 0.29.2 — a connected application is shown what it may use

Nothing to do, and nothing in the schema. `tools/list` for a delegated
connection leaves out every tool whose permission is outside the ceiling the
person approved: a read-only connection no longer sees `ingest_document`,
`delete_document`, `request_upload` or `update_skill`, and a write-only one no
longer sees `search`. Nothing a call answers changes — those calls were refused
before and are refused now, as an unknown tool rather than as a layer that is
not there. A service account, or a person's own token, is listed every tool as
before. A client that cached the old list sees the new one the next time it
connects.

### 0.29.1 — the built-in guide

Nothing to do, and nothing in the schema. What an MCP client receives in
`instructions` is now a guide in four parts — permissions, how to work with the
tools, how to read a skill and what a skill may decide, and what the panels are
— followed by the base skill as before. The default skill shrank to the
organization's half: what to store, what never goes in, and how a document is
written. If you wrote an organization skill on 0.29.0 that restates how ingest
works, it can drop that now; the guide says it, and an organization's skill no
longer has to.

### 0.29.0 — skills: an agent that connects already knows how to work here

**Migration 0036**, run by the migrator as usual: two tables, `skill_versions`
(per organization, with the usual row-level security) and
`installation_skill_versions` (no organization, so no policy), both `INSERT` and
`SELECT` to `nacre_app` and nothing else — a version is a record of what agents
were told and is never rewritten. No existing table changes, and 0.28.1 runs
unchanged against the migrated database, so rolling back is safe; it simply
stops serving skills.

**Nothing to configure.** An installation nobody has configured hands every
agent the default skill shipped in the image — how to search, what never goes
into the index, how to name and tag a document, and that `queued` is not
`indexed` — in `instructions`, after the built-in text. To change what agents
are told:

- the **installation's** skill, for every organization that has not set its
  own: a platform administrator, `PUT /v1/skills/installation`, never over MCP;
- an **organization's**, which replaces it: an organization administrator,
  `PUT /v1/skills/organization`;
- a **layer's**, which is added to whichever applies: `admin` on the layer,
  `PUT /v1/skills/layers/{id}` or the `update_skill` tool.

Each takes the folder as JSON or as the `.zip` Claude exports, names the version
it was based on (`0` the first time), and is a new version that
`POST …/versions/{n}/restore` can go back from. `docs/skills.md` has the rules.

**`instructions` are per organization now**, so `initialize` and
`server/discover` are cached `private` rather than `public`. A cache in front of
the MCP transport that kept `server/discover` across callers must stop doing
so, or one tenant's skill reaches another. Three tools join the catalog —
`list_skills`, `get_skill`, `update_skill` — and `list_layers` says per layer
whether it has a skill.

### 0.28.1 — a Docker Hub mirror, and the layers view's More button

Nothing to do. The four images are now also pushed to Docker Hub as
`nacrecontextlayer/<image>` at the same tags by the same build; `ghcr.io`
stays the canonical address and the one the chart and the Compose files name,
because Docker Hub rate-limits pulls by account. And the MCP layers view's
More button is gone once the last page has been read — it stayed on the
screen and appended the first page again on every press.

### 0.28.0 — the MCP server on the reference SDK

No schema change and no new configuration, and 0.27.0 runs unchanged against
this database — so rolling back is safe. What changed is the wire, and only for
one kind of client.

**The MCP server is `@modelcontextprotocol/server` 2.x**, the reference
implementation of the 2026-07-28 revision, on both transports. Everything a
client does today keeps working: `initialize`, the negotiation, `tools/list`,
`tools/call`, `ping`, the RFC 9728 walk, service account keys and delegations
— every shipping client is a legacy-era client and that era is served as it
was. The SDK's own client was driven against the transport in both eras, and
so was every hand-written frame the suite had.

**A 2026-07-28 client is held to that revision now.** A request that carries
the `_meta` envelope must also carry `MCP-Protocol-Version` and `Mcp-Method`,
and `Mcp-Name` on `tools/call`; a missing one is refused with `-32020` where
0.27.0 let it through. The SDK's client sends all of them, so the only caller
this reaches is one that was hand-writing modern frames without the headers.

**An unknown tool is a JSON-RPC `-32602` naming the tool**, where it used to
be the same `isError` result a failing tool gets. A failing tool still answers
`Not found` and nothing about why. Anything that matched on the old `Not found`
for a mistyped tool name should match on the error code instead.

**`Accept` is no longer something a caller can get wrong.** A POST that does
not name `text/event-stream` is answered in JSON, which is what every POST is
answered in; a `curl` or a check script needs no header it did not have.

**A file can reach the index without passing through a model.** `POST
/v1/uploads` mints a single-use, five-minute ticket for a layer the caller may
write to, and `POST /v1/uploads/{ticket}` takes the file as the raw body with
no credential — the ticket is one. Over MCP the same ticket comes from the new
`request_upload` tool, which hands the model a `curl` line. The ticket store
is the Redis every deployment already has; nothing to configure. The redeem
endpoint is the one path on the API answering `Access-Control-Allow-Origin:
*`, and the reason it is safe is stated in `docs/api.md`. The MCP STDIO
process now opens Redis too, for exactly this — `NACRE_REDIS_URL` was already
required of it.

**The MCP server carries three MCP App views.** `search`, `list_layers` and
the new `upload_file` tool open a panel in a host that renders MCP Apps —
Claude, VS Code, Goose and others — showing the permitted result set with
layers, ids and scores, the layer catalog, and a file input whose bytes go to
a ticket and never through the conversation. A client that does not render
apps is unaffected and does not see `upload_file`. The views are served as
`ui://nacre/*` resources, so the server now declares a `resources`
capability. The upload view's CSP names `NACRE_CANONICAL_URL`'s origin, which
is where the bytes go; nothing to configure beyond what every deployment
already sets.

**`get_document` links the original bytes.** Where a document lives in
object storage, the tool's result carries a `resource_link` content block
beside the JSON, pointing at the same presigned `source_url` — a client that
knows the block fetches the file directly. Clients that read the JSON see
what they saw before.

### 0.27.0 — Office and OpenDocument files, EPUB and RTF are accepted

One migration, 0035, which widens the `CHECK` on `documents.content_type`
to the new list — run the migrator first, as always; an API at 0.27.0 against
a schema at 0034 accepts a Word document at the edge and answers `500` on the
row insert. Otherwise nothing to do unless you upload binary files: the parser
image carries a second extractor and the formats a multipart upload may
declare grew from one to nine. Pull `nacre-parser:0.27.0` with the rest; an
API at 0.27.0 in front of a parser at 0.26.x accepts a Word document at the
edge and fails it in the worker with `unsupported content type`, which is the
mixed-version window and not a defect — the document retries on its own once
the parser moves.

**The table.** `application/pdf`; the Office formats
(`application/vnd.openxmlformats-officedocument.wordprocessingml.document`,
`…presentationml.presentation`, `…spreadsheetml.sheet`); OpenDocument
(`application/vnd.oasis.opendocument.text`, `…presentation`,
`…spreadsheet`); `application/epub+zip`; and `application/rtf` (`text/rtf`
is accepted as the same thing). It lives in `packages/core/formats.ts` and the
edge, the worker and the sidecar all read it. The rules are the PDF path's:
the part declares the type **and** the bytes carry the family's signature, a
binary upload needs `NACRE_S3_*`, and `content_hash` is over the bytes.
Legacy `.doc`, `.xls` and `.ppt` are deliberately not in it — the extractor
does not recognise their signature and nothing has watched one convert. CSV
is unchanged: it is text and is indexed as `text/plain`.

**The parser sidecar has two dependencies now.** `anydoc`, Firecrawl's
converter, pinned at 0.2.4 — one Rust wheel, no Python dependencies, no
models, and no network: its only mode that reaches anything is hosted OCR,
which this sidecar never requests, by a literal argument a test holds. The
`airgapped` profile is unchanged. `pdf-inspector` moves from 0.2.6 to 1.25.2
in the same change; PDF stays on it rather than on `anydoc`'s own PDF path,
and `services/parser/requirements.txt` says why in terms that were measured.
The one visible change from the bump: a PDF that declares no pages is still
refused with "the PDF declares no pages", through a different error from the
library.

**The SDK uploads files.** `documents.add` takes `bytes` and `contentType`
(and an optional `filename`) as a third source beside `content` and `url`,
and sends them as the multipart form the contract describes. `nacre ingest`
still reads text only.

### 0.26.7 — the console's masthead holds more sections than one line

Nothing to do. The masthead had a fixed height of 56px. A console that loads
extension screens has twelve sections, which is more than one line holds at
1440, so the nav spilled out of the bar and "Sign out" broke across two lines
beside it. The masthead now has a minimum height and grows: the sections wrap
inside their own box, and the brand and the right-hand controls keep their
width. A console with the core's own sections alone renders exactly as before;
all twenty screenshots are byte-identical.

`.table td.fit` is new: an action cell that shrinks to its widest button, so
stacked `btn-block` buttons in it are one width rather than stretching across
a full-width table.

### 0.26.6 — the console's lists search and page, and a platform administrator no longer sees document fetches

Nothing to do. Layers, Grants, People, Service accounts and Connected
applications have a search box and pages of fifty, over the whole collection
the SDK already loads — no API change. The Access log's Action box offers the
action names as they are recorded, and a User field turns an address or a
service account's name into the actor filter.

Writing that list found the deny-list that keeps a `platform_admin` from being
shown who read what naming `document.get`, `document.read` and `chunk.read` —
names nothing records — while REST and MCP both record a fetch as
`get_document`. A platform administrator's `GET /v1/audit` therefore included
every document fetch. It is derived from one catalogue of actions now
(`packages/core/audit-actions.ts`, copied into the SDK as `AUDIT_ACTIONS`), and
`lint:audit-actions` holds every writer to it. Records already written are
unchanged; what a platform administrator is *shown* of them changes on upgrade.

### 0.26.5 — `tools/list` is never cached, and says so in a word clients know

Nothing to do. `tools/list` answered `ttlMs: 300000, cacheScope: "user"`. The
caching utility defines two scopes, `public` and `private`, so `user` was not a
value a client could act on; and the five-minute TTL, inert while the result
carried no `resultType`, took effect the day 0.26.1 added one — a client that
honours it served its cached catalog through every manual refresh of the tool
list for five minutes after each fetch. It is `ttlMs: 0, cacheScope:
"private"` now: the catalog names the caller's layers, changes with a grant,
and this server sends no `list_changed`, so no copy of it is ever fresh.

### 0.26.4 — the MCP server's registry name is the domain

Nothing to do. `@nacre.work/mcp` declares `mcpName: work.nacre/nacre` rather
than `io.github.nacre-work/nacre`, so the MCP Registry entry is verified by a
DNS record on `nacre.work` instead of by membership of a GitHub organization.
The name was changed before the first publish, which is the only moment
changing it costs nothing.

### 0.26.3 — Node 24, and the egress guard holds at connect time

No migration, no new variable. **The server packages now require Node 24**
(`@nacre.work/core`, `api`, `mcp`; the images were already the only supported
way to run them and now ship `node:24-alpine`). Anyone running the packages
outside the images needs Node 24 first. `@nacre.work/sdk` and
`@nacre.work/cli` still run on Node 22 — they are client libraries and nothing
in them moved. Every dependency was brought up to its latest release, with one
held back: TypeScript stays on 6.x, because typescript-eslint does not yet
support 7.

The egress change: The guard 0.26.0 put on
`POST /v1/embedding-providers` judged a tenant's endpoint when the row was
written, and the worker and both search surfaces resolved the name again when
they sent — so a name that rebinds to an internal address after the check, or
any row written before 0.26.0, still reached it. Every embedding request to an
endpoint that is not the installation's own now goes through `egressFetch`,
which refuses at connect time if any address the name resolves to is not
public, and dials the address it judged. The address classifier was rewritten
on `net.BlockList` and now decodes every IPv6 form that carries an IPv4
address — hex-mapped `::ffff:a9fe:a9fe`, IPv4-compatible, 6to4 and NAT64 —
where it had matched only the dotted mapped spelling.

What stays trusted is unchanged: the global provider rows and
`NACRE_EMBED_ALLOWED_HOSTS`, matched by exact origin. A tenant provider that
names an internal host and worked until now stops working, and its documents
fail with `refused to connect … not a public address`; name its origin in
`NACRE_EMBED_ALLOWED_HOSTS` if it is an embedder you run.

The parser closes the same gap for `POST /v1/documents` with a `url`: the
socket connects to the address that was checked, TLS still verifies the
hostname, and the environment's proxy variables are no longer read.

### 0.26.2 — a tool that fails no longer drops the client's connection

No migration, no new variable. A tool call that failed — a document that is
not there, a layer the caller may not read, an unknown tool — answered with a
JSON-RPC error on an HTTP `404`. On Streamable HTTP a `404` means the session
is gone, so a client following the specification dropped its connection and
re-initialized; claude.ai surfaced it as "Couldn't reload tools from the
server". It is now a `CallToolResult` with `isError: true` on a `200`, and the
text is still the single `Not found` for every failure, so nothing about which
object exists leaks through it. STDIO answers the same way. An unknown
*method* is still a `404`, as the 2026-07-28 revision requires.

### 0.26.1 — MCP tool results a current client accepts

No migration, no new variable, nothing to do but upgrade — and upgrade soon if
anything connects over MCP. The 2026-07-28 revision requires `resultType` on
every result, and this server sent it on `server/discover` only; a client
speaking that revision (Claude Code among them) listed the tools and then
refused **every** tool result as malformed. `tools/list`, `tools/call` and
`ping` carry it now. Every tool also carries MCP `annotations` — read-only,
destructive, idempotent, open-world — so a client can tell `search` from
`delete_document` before calling either.

The `full` Compose profile's object store is `cgr.dev/chainguard/minio` rather
than `minio/minio`, which is no longer published on Docker Hub. Same server,
same data directory, same credentials; the volume carries over.

### 0.26.0 — an egress guard, and listings that page at scale

No migration and no new variable. Two behaviour changes worth reading before
you upgrade.

**`POST /v1/embedding-providers` now refuses an internal endpoint that is not
your embedder.** This endpoint is `org_admin`-gated, and the guard matters most
in **multi-tenancy**: an `org_admin` administers one tenant, not the
installation, and could point the shared worker at `http://169.254.169.254/…`
or an internal service — an SSRF from a privileged position, reaching cloud
metadata credentials that are installation-wide. (In the single-organization
open core the `org_admin` is the operator, so there it is defence in depth.) An
endpoint is now admitted only if it is a **public `https://`** address, or is
the origin your installation is configured with in
`NACRE_DEFAULT_EMBEDDING_ENDPOINT` (the internal embedder, which may be a
single-label host like `http://embedder`). If you run a **second** internal
embedder and point a provider at it by another name, add it as the configured
default, add its origin to `NACRE_EMBED_ALLOWED_HOSTS`, or front it with the
embedding adapter — the supported ways to reach a private model. The
`platform_admin` installation-default screen is unaffected. Existing provider
rows are not re-validated; this gates new writes.

**A managed multi-tenant platform can turn the surface off entirely** with
`NACRE_EMBED_TENANT_PROVIDERS=false`: there `POST /v1/embedding-providers`
answers `404` to a tenant `org_admin`, because embedding is a service the
platform provides rather than something a customer configures. Default `true`
is the open core, where the `org_admin` is the operator.

**`list_layers` (MCP) and every `.list()` in the SDK now page.** `list_layers`
answers `{ layers, next_cursor }`, one page per call — `{ limit }` up to 500,
`{ cursor }` to continue — where it used to return the whole catalog in one
result. A client that read `result.layers` already works; one that treated the
result as the complete list sees a page and a cursor now. The SDK's `list()`
methods walk that cursor to the end for you, so a console using them is
unchanged for organizations under ~10,000 rows and throws with a clear message
past that, pointing at the filtered directory (an enterprise module) or the
API's own `?cursor`. The search tool's description names a sample of your
layers rather than all of them.

### 0.25.1 — the retry counter an operator reads was one behind

**Nothing to do.** No migration, no configuration, and the number of attempts a
document actually got was always right.

`Claim.attempts` is documented as "including this claim — the claim statement
increments it", and for one release it did not: the `SELECT` reads the row and
the `UPDATE` increments it afterwards, so the field arrived one behind. Both of
its readers were wrong in the same direction — the worker logged `attempts: 0`
on a *first* attempt, beside a `max_attempts` printed on the same line, and the
backoff's exponent started a step low, so the first two attempts shared one
thirty-second ceiling instead of doubling.

The bound was never affected, which is why nothing failed: `recordFailure`
compares the row's own post-increment count inside the statement that writes the
verdict, so `NACRE_INDEX_MAX_ATTEMPTS=3` always meant three attempts. What was
wrong was every number a person reads.

Found by starting the released 0.25.0 image against a dependency that was down
and reading the worker's own log.

### 0.25.0 — a failed document is not necessarily failed for good

**Migration 0033.** `documents.retry_after`, nullable, plus a partial index on
the queue. Nothing to backfill: NULL means claimable now, which is what every
existing row and every fresh document carries.

Until this release the worker recorded **any** failure as permanent, on the
first attempt. `attempts` and `NACRE_INDEX_MAX_ATTEMPTS` existed and were read
by the reaper alone — the case where a worker *dies* holding a document — so
the far commoner case had no retry: an embedder restarting, a Qdrant that
blinked, a parser that timed out, and every document in flight was `failed`
forever. Nothing retries `failed`, so the only way out was somebody re-sending
the bytes, while the layer went on answering searches out of whatever had
indexed. Quietly worse, with nothing in a log a person reads.

**Nothing to do.** After the migration the worker requeues a transient failure
by itself, with a window that doubles from thirty seconds and caps at fifteen
minutes, bounded by `NACRE_INDEX_MAX_ATTEMPTS`. `too_long`, `unreadable` and
`quota` still fail immediately, because re-sending cannot help — that is what
those reasons have always meant, and it is the classifier's own documentation
made executable rather than a new judgement.

**Worth doing once:** documents that failed *before* this release are still
`failed`, including the ones whose cause was a blip years of uptime ago. There
are two ways to put them back:

```bash
# one document, needing no bytes — new in this release
curl -sX POST -H "authorization: Bearer $TOKEN" \
  "$NACRE_API_URL/v1/documents/$ID/retry"

# or, if you still have the corpus, the way that always worked
nacre ingest ./corpus --layer handbook
```

`POST /v1/documents/{id}/retry` needs `write` on the layer, answers `204`, and
answers `409` — not `404` — for a document that has not failed. It resets
`attempts`, because that count measures one run against one deployment and the
deployment is what you just changed.

To find them, an enterprise installation running `enterprise-directory` 0.9.3 or
later has

```
GET /v1/admin/directory/layers/{layer_id}/documents?status=failed
```

— the layer is a path segment, and `status` is compared against the states the
schema admits, so a value outside them is refused by name rather than answered
with an empty page.

On the open core the honest answer is that there is no listing yet: what you
have is the job id ingest returned, `nacre ingest` again, or a query.

This sentence was wrong twice when 0.25.0 shipped — it named a `?layer_id=`
query parameter the route does not take, and a `status` filter that did not
exist at all. Both are recorded here rather than quietly corrected, because a
URL written into a normative document from memory is exactly the kind of claim
this repository has no mechanical check for, and the version that says which
release makes it true is the part that was missing.

### 0.24.0 — the second audit round; one repair you may want to run by hand

No migration, no new variable, no schema change. Two of the fixes describe
state your installation may already be in, which is why they need a note
rather than a changelog line.

**A document that was deleted and then re-ingested with identical content is
invisible.** Until this release, that sequence resurrected the row to
`indexed` while its points kept the tombstone's `deleted: true` — a live
document no search returns, with the ingest answering `unchanged: true`.
The fix makes every resurrection requeue, so the repair for a document
already in that state is simply to **re-send it** (same content is enough
now). Finding candidates, if you suspect any:

```sql
SELECT id, external_id FROM documents
 WHERE deleted_at IS NULL AND status = 'indexed' AND chunk_count > 0
   AND updated_at > created_at;  -- then re-send the ones a search cannot find
```

**Concurrent refreshes could stop the API entirely.** Twenty
`POST /v1/auth/refresh` in flight at once — one busy application is enough —
each held a pool connection while waiting for a second, forever; the only
remedy was a restart. If you have ever seen the API stop answering with the
database idle, this was likely it. Fixed structurally; nothing to configure.

Also in this release, asking nothing of you: the collection copy a model
migration runs is claimed with a lease and a fencing token, so scaled-out
workers no longer race it; the worker's background sweeps (GC, lease reaping,
retention, the reindex itself) keep running while the ingest queue is busy;
a malformed percent-escape in a URL path answers `404` instead of `500`; and
re-sending the same `{url}` source is now documented for what it always was —
a refresh that re-fetches and re-embeds (docs/api.md says so beside the
idempotency rules).

### 0.23.10 — reranking, if you configured it, was never running

**Something to do, and only if you run `full` or `airgapped` with a reranker.**
No variable, no schema, no route.

`HttpReranker` sends the whole candidate set in one call —
`NACRE_RERANK_CANDIDATES`, 50 by default — and Text Embeddings Inference
refuses a client batch over `--max-client-batch-size`, whose default is **32**.
Those two profiles passed no such flag, so every search with more than 32
candidates was answered `413 batch size 50 > maximum allowed batch size 32`.

Nothing broke, which is why this needs saying rather than a changelog line.
Reranking fails **open** on purpose: a refused reranker degrades the search to
fusion order with a counter and a log line. So an installation that configured
a reranker has been getting searches that answered, ranked by fusion, and no
error anywhere a person looks.

`docker-compose.yml` passes the flag now. **A running deployment needs
`--force-recreate` on that service**, because Compose does not restart a
container for a changed command on its own:

```bash
docker compose --profile full up -d --force-recreate reranker
```

Confirm it took, rather than assuming:

```bash
curl -s http://localhost:8081/info | grep -o '"max_client_batch_size":[0-9]*'
```

**If you point `NACRE_RERANKER_ENDPOINT` at a reranker of your own**, this
release does not touch it: give that server the same flag, or set
`NACRE_RERANK_CANDIDATES` below its limit. `lint:rerank-batch` holds the two
numbers together for the servers this repository ships and can say nothing
about yours.

### 0.23.9 — two things in the console, seen by looking at it

**Nothing to do.** No variable, no schema, no route.

A `<select>` that asks you to choose said `pick a organization…`. The article was
built by hand from the noun, which is wrong for every noun beginning with a
vowel — and computing it from the first letter would fix that and break `user`,
which the same control takes. There is no article now: the label beside the
control already names the thing.

And a **disabled button looked exactly like a working one**. There was no
`:disabled` rule in the console's stylesheet at all, so a disabled primary
button rendered in full teal and a press did nothing. The rule it breaks is
written three lines away, about a select with one option — *"a control that
cannot be operated still invites operating it"* — and nothing held it for a
button.

Both were found by rendering a screen and looking at it, in a console from
another repository that loads this one's `extensions.js`, and both are held by
`lint:admin-layout` now.

### 0.23.8 — the object-storage client tries again

**Nothing to do.** No variable, no schema, no route.

Every request to object storage is now retried on a transport failure, on a
`5xx` and on a `429` — three more attempts inside a thirty-second budget, with
full jitter on the wait and `Retry-After` honoured where the store sends one.
Nothing else is retried: a `403` re-signs with the same inputs and arrives at
the same refusal, a `404` is an answer, and `501` means the store does not have
the operation.

**What this changes for you is a restore that survives a blip.** The client had
no retries on a stated argument — that its callers, the ingest queue and the
collector, already retry whole units of work. That was true of them and stopped
being true when `backup`'s `verify` and `restore` arrived: those read an archive
part by part, so a 1.6 GB artifact is two hundred requests, and one transient
`503` from a real cloud store ended the whole run — the operation somebody runs
when the database is already gone.

A readiness probe is the one caller that opts out and still makes exactly one
attempt. Retrying inside `/v1/ready` would turn "the bucket is not answering"
into no answer at all, which an orchestrator reads as a pod to kill rather than
as a dependency that is down.

If a deployment watches its logs, expect a new `warn` line — `s3 request
retried`, with the status, the attempt and the wait. A retry that happened
silently is a system that got slower for a reason nothing recorded.

### 0.23.7 — object storage on Node 24

**Nothing to do on Node 22, and this is the release that makes Node 24 work.**

The S3 client set `content-length` on every PUT and put it in the signature.
That is a **forbidden request header**: the Fetch standard has the runtime
compute it from the body, and undici 7 stopped tolerating one set by hand —
`InvalidArgumentError: invalid content-length header`, thrown before the request
leaves the process. Node 22 ships undici 6 and accepted it. **Node 24 ships
undici 7**, so on that runtime every write to object storage failed: an ingest
of a PDF, and every backup written to a bucket.

Nothing was signed away with it. What binds the body is `x-amz-content-sha256`,
which is in the canonical request either way — a body that changes in flight
still fails the signature rather than being stored. SigV4 never required
`content-length` among the signed headers.

Found by running the client under a runtime that had already moved rather than
by reading a changelog: a test harness that brings its own undici 7 failed where
a plain `node` script passed.

### 0.23.6 — the object-storage client can list

**Nothing to do.** One method on an internal client, used by nothing the open
half ships.

`packages/core/s3.ts` said in its own header that listing was deliberately
absent, *"because nothing needs to enumerate a bucket"*. Something does: the
commercial `backup` module's archive reader refuses a part its manifest does
not name, and an archive written to a bucket must not lose a refusal an archive
on a disk has. A reason that has stopped being true is corrected rather than
worked around at the caller — the alternative was that check holding for one
destination and not its sibling.

The signer gained a real canonical query string with it, which had been an
unconditional empty line. That is a change to how **every** request is signed,
so it was driven against a real MinIO: put, get, remove and a listing, a key
containing `!'()*`, and 1200 objects to force a continuation token — 1200
listed, no duplicates, nothing missing, nothing extra.

### 0.23.5 — the enrolment QR named a URL, not an account

**Nothing to do, and nothing to re-enrol.** An authenticator that already holds
a code keeps working: a TOTP code is `HMAC(secret, step)` and the label is not
an input to it. What changes is the label a **new** enrolment writes.

`otpauth://` labels are `issuer:account`, so the colon is the separator, and the
API was passing `NACRE_JWT_ISSUER` — a URL — as the issuer. An app that decodes
the path before splitting therefore read `https` as the issuer and the rest of
the URL as the account name, and showed

```
https://playground.nacre.work: //playground.nacre….
```

on the one screen whose job is to say which account you are looking at. The
issuer is `NACRE_CANONICAL_URL`'s **hostname** now — the same value the WebAuthn
relying party has always used, three lines further down the same object and for
the same reason.

`otpauthUrl` refuses a colon in either half outright rather than stripping it,
and `SecondFactors` makes that call once when it is constructed — so a
deployment that reintroduces a URL there is a container that does not start,
by name, rather than a label somebody has to live with for as long as that
authenticator exists.

**If you enrolled before this release** and want the corrected label, remove the
authenticator under `/v1/me` and add it again. Nothing forces that, and an
installation that leaves it alone is not broken in any way — the entry is
mislabelled and the codes are right.

### 0.23.4 — the access log's two columns

**Nothing to do**, and one screen reads differently.

The Result column's three pills were three *widths* — one size fixed the type in
0.23.3 and left the boxes ragged, which down a column reads as the values
meaning different amounts of something. They are one width now, taken from the
longest value, and `allow` is ringed rather than bare so the three read as one
control with three states. The same rule reached the Grants screen's Permission
column, which had the same ragged edge between `read` and `write`.

And the **Actor** column named nobody: it rendered `audit_events.actor_label`,
which every writer of an event builds as `` `${type}:${id}` `` — so a whole uuid
sat above a shortened one where an operator expects an address. The id is
resolved to an email or a service account's name now, and where it cannot be —
a deleted account, or a `platform_admin`, whom `GET /v1/users` refuses — the
fallback is the actor's kind as a word.

**No API change and no migration.** `actor.label` is still in the response and
still means what it meant; the console simply stopped treating it as a name.
An operator reading the log through `GET /v1/audit` directly sees exactly what
they saw before.

### 0.23.3 — one column, one size

**Nothing to do**, and one screen looks different. The access log's Result
column rendered its three values at three type sizes — `allow` at the table's
own sans, `deny` inside a chip, `error` inside a tag — which a reader going down
the column sees as three kinds of thing rather than as three values of one
field. It is one control at one size now; only the fill differs, and an `allow`
still carries none, because it is what almost every row says.

Nothing about the log itself changed: the same events, the same filters, the
same two roles seeing two different logs.

**A console extension is unaffected.** The contract is still 2 and no member
moved; `chip` on the kit is the *permission* chip and answers exactly the four
it always did. The two classes this column needed are stylesheet-only, and the
view that uses them builds its class directly, because a log's result is not a
permission.

### 0.23.2 — the console's extension contract is 2

**Nothing to do on the open image**, and nothing changed on any screen. The
extension file it ships is the same stub registering the same nothing.

`ConsoleKit` gained `copyControl` — the control that takes a value, for a value
shown once. It is there because the first screen written against this contract
was one that hands a generated password over, and the kit could only offer the
`copyText` primitive: assembling a button around that is a second control with
the same job, which is how one of them gets the clipboard fallback, the
checkmark timing or the accessible name wrong.

**An additive change moves the number**, deliberately. An extension built
against 2 and loaded by a console at 1 finds `undefined` where it expected a
helper, which is a screen that draws nothing with an error in nobody's log. So
an image carrying console extensions has to be built for this core — which its
tag already says, and which the console says out loud if it is not.

### 0.23.1 — one sentence, on the screen a platform administrator lands on

**Nothing to do.** The message a `platform_admin` sees in a tenant's console
called the access log "the one exception", which is a claim about the whole
navigation — and an image that adds screens through 0.23.0's extension file
makes it read as a miscount. It names what that role reaches *in this
organization* now, which is a statement nothing outside the console can
falsify. No behaviour changed and no screen moved.

### 0.23.0 — an access log on a screen, and a console a commercial image can add to

**No migration, no new variables, and nothing to do.** Both changes are surfaces;
neither asks a deployment for anything it does not already have.

**The access log has a screen.** `GET /v1/audit` has been readable, cursor-paged
and exportable since the journal landed, and nothing in the product showed it —
the only way to start the investigation `docs/audit.md` opens with was `curl`
with an `Accept` header, or `psql`. The console has an **Access log** view now,
at `#/audit`, with filters for the action, the result and a date range.

It offers **no field for an actor's id**, deliberately: nobody knows a uuid, and
a mistyped one comes back as an empty log, which reads as *nothing happened*.
Pressing an actor in the log narrows to that actor instead.

An `org_admin` and a `platform_admin` see the two different logs they have always
seen — the second is shown administrative actions and never which documents were
read — and the screen now *says which*, because a log with no document reads in
it is indistinguishable from an organization where nobody read anything.

There is still no export button. The endpoint serves JSONL and CSV by content
negotiation, a browser cannot set `Accept` on a link, and fetching a whole
journal into a tab's memory to hand it back as a file is not an improvement.
`nacre audit` is the route for that.

**A commercial image can put a screen in this console.** The `web` image now
ships one file, `extensions.js`, that registers nothing; an image built `FROM`
it may replace that file to add views. **On the open image nothing changes** —
the file is there, it registers nothing, and the console is exactly what it was.

Two consequences worth knowing if you build your own front door. The console
fetches `/extensions.js` at start-up, so a proxy or a CDN in front of it must
serve that path from the same directory as `app.js` rather than falling through
to `index.html`; and the file is loaded under `script-src 'self'`, so it must be
same-origin. The contract is documented in
[extensions.md](./extensions.md#the-consoles-extension-file).

### 0.22.0 — the console hands its secret over, and the mail is in the brand

**No migration, no new variables, and nothing to do.** Everything here is what a
person sees; nothing changes what a deployment has to be given.

**The enrolment dialog can hand its values over.** A TOTP secret is thirty-two
base32 characters and had to be retyped by hand: there is a **QR code** on that
screen now, the secret has a copy control beside it, and the `otpauth://` link
is shown in full rather than truncated into a tooltip a phone has no pointer
for. The recovery codes can be copied and saved as a file from the one dialog
they will ever appear in.

The QR code is encoded in the console and needs nothing from the deployment: no
image is fetched, no service is called, and the page's `script-src 'self'` is
unchanged. It is drawn black on white whatever theme the browser asks for,
because that is a scanning requirement rather than a palette choice.

**The messages this installation sends are now `multipart/alternative`.** The
same words in plain text, plus an HTML part in the product's own palette. Both
parts are rendered from one description, so a client that refuses HTML — or a
person who has turned it off — reads exactly what the other reads.

There is nothing to configure. `NACRE_SMTP_URL` and `NACRE_MAIL_FROM` are what
they were, an installation with neither still sends nothing and still hides the
recovery link, and no message fetches an image or carries a tracking pixel.
Anything that filtered or archived on the text part goes on working, because the
text part is still there and still first.

A message that asks for an action now shows the link **as its own URL** beside
the button, so a reader taught to check a link before pressing it can. If your
relay rewrites links for click tracking, that rewriting will be visible to the
recipient — which is the correct outcome and worth knowing before somebody asks.

**A provisioning race is fixed**, and it is worth reading if you script tenant
creation. Two organizations provisioned *at the same moment* on an installation
with no default embedding provider row could both try to insert one, and since
0.8.0's `NULLS NOT DISTINCT` constraint (migration 0028) the loser failed outright with
`duplicate key value violates unique constraint "embedding_providers_org_name"`
— no organization created, and the error naming a constraint rather than a race.
It is an `ON CONFLICT` now. Nothing to do on an existing installation: a
deployment that already has a default provider row was never reachable by it.

### 0.21.0 — two additions for module authors, and nothing for an operator

**No migration, no new variables, and nothing to do.** Both changes are to
interfaces a commercial module implements; an installation running none is
unaffected, and one running a module upgrades the module the way it always does.

`SignInContext` gains **`holdsOwnCredentials`**, which is `false` for a shared
account — the property 0.20.0 added. A gate that answers `enrol` without reading
it would send somebody to enrolment routes that answer `404` to them, which is a
lockout with no route back, produced by the one verdict that exists so a policy
*has* a route back. It cannot be inferred from `enrolled`: that reads `false`
for a shared account and for a person who has simply not enrolled yet.

`migrate()` takes an options object, so a module can apply its own schema with
the core's runner instead of shipping a second copy of it. `ledgerTable` names
the module's own history — never `schema_migrations`, which `/v1/ready` reads to
decide whether the schema matches the image — and `requirePrivileges: false`
says the module's SQL touches only its own table and therefore needs no
`BYPASSRLS`. See [extensions.md](./extensions.md).

Both are additive. Existing calls compile and behave identically.

### 0.20.0 — a module can require a second factor, and a shared account cannot

**One migration, no new variables.** `0032` adds `users.shared` — `false` for
every existing row, so nothing changes for any account that belongs to somebody
— and a trigger that refuses a second factor on one.

#### If you publish a login, mark it shared

This is the half to act on. An account **more than one person holds** — a demo
login printed on a page, a shared read-only account handed round a team — could
until now enrol a second factor and change its own password. The first holder to
do either **locks out every other one**, and an administrator deliberately
cannot remove somebody's second factor, so the only repair is to reissue the
credential and tell everybody.

Until 0.19.0 a deployment had an accidental guard: with no `NACRE_2FA_KEY` the
whole surface answered `404`. WebAuthn needs no key, so that guard is gone —
correctly, because it was installation-wide and this property is not. An
installation may have one shared account and a hundred people.

Mark such an account when you create it:

```
nacre users create demo@example.com --shared
```

or `{"shared": true}` on `POST /v1/users`. It then has no `/v1/me` credential
surface at all — no second factor, no password change, no reset link — while
`POST /v1/users/{id}/password` still sets its password, which is how you rotate
a published one. It cannot be changed afterwards; a new account is cheap.

**There is no migration for an account you have already published.** The column
defaults to `false` and nothing can guess which of your accounts are shared. If
somebody has already enrolled a factor on one, that account is not recoverable
as itself — create a replacement with `--shared` and publish that.

`GET /v1/me` gains `holds_own_credentials`, which is what the console reads to
leave those controls off rather than drawing ones that answer `404`.

The `demo` Compose profile marks its two logins shared, so a stand started from
this release is closed by default.

#### The extension point

**No migration, no new variables, and nothing changes on a deployment running
no commercial module.** `registerSignInGate` is a sixth extension point; the
open core registers none, so every credential it verifies still mints a session
exactly as before.

What it asks of an operator is nothing. What it asks of anybody **writing a
client** is one thing, and it applies whether or not you run a module today:
`POST /v1/auth/login`, `POST /v1/auth/second-factor`, `POST /v1/auth/refresh`
and `POST /v1/me/password` can now answer `200` with
`{second_factor_enrolment_required: true, challenge, expires_in, reason}`
instead of tokens, and `403` where a gate refuses outright. A client that reads
a `200` from those endpoints as "tokens are in the body" will read `undefined`
for an access token the first time a customer turns a policy on.

The four are four because a gate runs where a session is minted, and there are
four such paths. A **renewal** is one of them deliberately: without that, a
policy turned on while people are signed in would do nothing for any of them for
as long as they kept renewing.

On `POST /v1/me/password` the password **is** changed when this is answered.
The statement commits before the session is minted, so it is a person with a new
password and no session rather than a change that failed — report it that way or
they will go on trying the old one.

The enrolment challenge is not a session and is refused everywhere an access
token is accepted. It reaches four routes, listed in
[extensions.md](./extensions.md), and confirming a factor through it answers
with the recovery codes **and** a session.

**The SDK and the console handle all of this**, so a deployment running the
shipped admin UI needs nothing. Two changes are visible to anybody writing
against `@nacre.work/sdk`:

- `secondFactor.confirm` and `secondFactor.finishWebAuthn` return
  `{ recoveryCodes, tokens }` rather than a bare list of codes. `tokens` is
  present only where the enrolment was reached with an enrolment challenge.
- `changePassword` distinguishes its two `403`s by the problem **type**. If you
  match on the status alone, a policy refusal will read as a wrong password.

`onSignInGate` is a new client option: it fires when a **renewal** is answered
by a gate. Without it the only signal is the `401` every request afterwards
gets, which looks exactly like an expired session.

### 0.19.0 — a second factor you cannot be phished out of

**One migration, no new variables, and nothing to configure.** WebAuthn needs
only `NACRE_CANONICAL_URL`, which every deployment already sets: its hostname is
the relying party id and its origin is what an assertion is checked against,
plus whatever `NACRE_API_ALLOWED_ORIGINS` already admits. A second variable
would have been a second answer to a question the deployment has answered twice.

Migration 0031 widens `user_second_factors` and adds `webauthn_challenges`. Run
the migrator as usual; existing TOTP rows are untouched and every one of them
goes on working.

**What changes without you doing anything** is that installations with no
`NACRE_2FA_KEY` — which is most of them — now offer a second factor where they
offered none. That is deliberate: a security key stores a public key here and no
secret, so there is nothing to seal and nothing a database dump could use.
Nobody is required to enrol one; the Security screen simply has a control it did
not have.

**If you want no second factor at all**, that is now a deployment with no
canonical URL, which is not a deployment this product supports. There is no flag
to turn it off, and adding one would be a switch whose only effect is to make
accounts easier to take over.

#### Two defects fixed here that shipped in 0.18.0

`DELETE /v1/me/second-factor/{id}` answered `404` for every id, so **a second
factor could be enrolled and never removed**. If somebody on 0.18.0 is stuck
with a factor they cannot take off, upgrading is the fix; there is nothing to
run.

`GET /v1/auth/methods` answered `404` as well, because the sign-in surface
accepted only `POST`. The console reads that endpoint to decide whether to show
the "forgotten your password" link, so **the link was hidden on every
deployment**, including the ones with `NACRE_SMTP_URL` configured. If password
recovery looked like it was not working, it was working and unreachable from
the console; `POST /v1/auth/password-reset` was correct throughout.

And on an installation with no `NACRE_2FA_KEY`, a **recovery code could not be
spent**. That path could not be reached before this release, since there was no
factor to enrol without a key — it is listed because the fix is in the same
place and an operator reading the code will see it.

### 0.18.0 — three ways to hold an account, and two of them are optional

**Two migrations and two optional groups of variables**, and doing nothing is a
supported answer for both: without them the surfaces answer `404` and sign-in is
exactly what it was.

The third — changing your own password — needs nothing configured at all and is
described further down. It is the one recovery path every installation has,
which is why it is not behind a variable.

Migration `0030` adds `password_reset_tokens`, and recovery is offered where the
installation names a relay and a sender:

```
NACRE_SMTP_URL=smtps://nacre%40example.com:secret@smtp.example.com:465
NACRE_MAIL_FROM=Nacre <nacre@example.com>
```

Both or neither — a relay with no sender parses and then fails on the first
message, which is a log line rather than a refusal you would notice. Without
them, `GET /v1/auth/methods` reports `password_reset: false` and the console
leaves the link off its sign-in screen rather than showing one that cannot work.

The link a message carries is built from `NACRE_CANONICAL_URL`, never from a
`Host` header — a recovery link built from a request header points wherever the
requester said. If that variable names something a person cannot open in a
browser, the link will not be openable either.

Two things worth knowing before you turn it on. A reset **ends every other
session** for that account, which is the point rather than a side effect. And a
reset **does not touch a second factor**: if it did, an email account would be a
way around one.

Migration `0029` adds `user_second_factors` and `user_recovery_codes`. It
creates two tables and grants the application role on them; it reads nothing
and rewrites nothing, so it applies to a live database in the ordinary way and
an older replica serving beside it is unaffected.

To offer a second factor, generate a key and name it:

```
NACRE_2FA_KEY=$(openssl rand -base64 32)
```

Base64 or hex and **exactly 32 bytes**. An arbitrary string is refused rather
than stretched, or every sealed secret would be worth whatever somebody typed.

**One variable, and there is no file form.** A file is the better place for key
material — an environment variable is readable through `docker inspect` and
`/proc/<pid>/environ` — and where your platform mounts one, that is a line of
shell in whatever sets the variable:

```
NACRE_2FA_KEY=$(cat /run/secrets/nacre_2fa.key)
```

rather than a second variable this product carries for good. `NACRE_JWT_SECRET`
beside it is a plain value too; `NACRE_JWT_PRIVATE_KEY_REF` is file-only for the
opposite reason and is likewise one form, because a private signing key must not
be in the environment at all.

The API is the only process that needs it: the MCP transport verifies tokens and
never issues one.

**There is no mode that stores a TOTP secret in the clear.** Unset the variable
and enrolment is refused rather than degraded; a product that half-does a second
factor is worse than one that does none, because the operator believes
something.

**Back the key up where you back up the signing key.** Losing it makes every
enrolled authenticator useless — the secrets are sealed with it and nothing else
can open them. That is what recovery codes are for: ten per person, minted at
enrolment and printed once, and they work while a factor is locked. Somebody who
has lost their phone cannot ask for them afterwards, which is why they are
issued at the one moment the product has their attention.

**Removing the variable later** leaves the rows in place and stops offering the
feature: enrolled people sign in with a password alone, and putting the same key
back makes their authenticators work again. Putting a *different* key back does
not, and the failure is a refusal rather than a message about keys — treat it as
losing the key.

Nothing about permissions changed. A second factor decides whether a session
starts and grants nothing; the permitted set is still computed per request from
`grants`, and a token minted after a correct code reaches exactly what the same
token reaches without one.

One thing to expect on the day you enrol: **the code that confirms an enrolment
is spent by confirming it**, so signing in immediately afterwards waits for the
next one. That is the replay bound working, not a fault.

**A person can change their own password**, at `POST /v1/me/password`, and the
console's Security screen has the form. No migration and no variable — it needs
nothing configured, and it works on an installation with no relay and no
second-factor key, which is what makes it the one recovery path every deployment
has. Changing a password ends every other session for that account and returns
the pair that replaces the caller's own, so a client written against this must
adopt what comes back; the SDK's `changePassword` and the console do.

**Two operations that used to answer `500` under load now answer `503`**, and
the two new ones join them. `POST /v1/users` generates a password and
`POST /v1/users/{id}/password` sets one; the number of scrypt calls running at
once is bounded inside the process, and past the bound the call is refused
rather than queued further. Only sign-in translated that into a `503` with
`Retry-After` — the others surfaced it as an internal error, which is what a
client reports as a broken server and an operator investigates as a bug.
Nothing about the bound changed, only the answer. If you alert on `5xx` by
class you will see the same volume; if you alert on `500` specifically, some of
it moves.

### 0.17.5 — a browser MCP client can read this installation's metadata

**Take the `nacre` image**, and nothing else. No migration, no new variable, and
nothing to do afterwards. A deployment with both allow-lists empty — which is
the default and what most installations have — is unaffected either way.

If you did name an origin in 0.17.4, one request of the OAuth walk was being
refused and you would not have noticed. `Access-Control-Allow-Headers` was
written out by hand on each surface; the MCP transport's carried
`mcp-protocol-version` and the API's did not — and the API is what serves both
`/.well-known` documents a browser MCP client reads. The preflight admitted the
origin and refused the header, so the browser cancelled discovery before it was
sent.

Nothing broke, which is why this needed finding rather than reporting. The MCP
SDK retries discovery without the header, so the walk finished and what a
deployment saw was two `net::ERR_FAILED` lines in a browser console and a flow
that worked anyway. A client that does not retry gets no metadata at all.

`curl` sees none of it, because `curl` sends no preflight: both documents answer
`200` with the right `Access-Control-Allow-Origin`. If you want to check your own
installation, send an `OPTIONS` with `Access-Control-Request-Headers:
mcp-protocol-version` and look for that name in the answer.

### 0.17.4 — a browser can reach this installation, if you name its origin

**Nothing is required.** Both allow-lists are empty by default, which is what
every existing deployment has, and an empty list emits no CORS header and
refuses a preflight exactly as before this release.

What changed is that naming an origin now works. `NACRE_MCP_ALLOWED_ORIGINS`
made the transport stop refusing a browser and did not make it answer one —
there was no preflight handler and no `Access-Control-Allow-Origin`, so the
browser discarded a reply it had been allowed to receive. Setting it did nothing
you could observe.

Set `NACRE_MCP_ALLOWED_ORIGINS` **and** `NACRE_API_ALLOWED_ORIGINS` if a browser
client talks to this installation: it reads the `401` from the transport and
then registers and exchanges its authorization code on the API, so admitting it
on one surface and not the other is a walk that stops one step after it starts.

`*` is refused at startup on either list. Nothing here treats it as a wildcard —
an origin is admitted by exact match — so a deployment that sets one gets a
configuration error naming the variable rather than a list that quietly matches
nothing.

### 0.17.3 — a document's failure stops naming your infrastructure

**Take the `nacre` image**, and nothing else. No migration, no new variable, no
new service, and nothing to do afterwards.

Two things a caller could see that it should not have, and both are on the path
a failed document leaves behind.

`GET /v1/documents/{id}` returned `documents.error` **verbatim** — and so did
`get_document` over MCP, which resolves `read` and is therefore reachable by a
third party acting through a delegation somebody approved. That column holds
whatever went wrong, written by the worker for an operator reading a log: the
embedding endpoint's address, the parser's, and whatever a sidecar put in its
message. `/v1/jobs/{id}` had taken those out since 0.17.2; this endpoint had
not.

And the redaction itself held for a hostname with a dot in it and for nothing
this product ships with. Service names in the Compose files and in the Helm
chart are single-label — `embedder`, `qdrant`, `parser`, `minio` — so the rule
covered the example in its own documentation and missed every deployed
configuration. The way one survived is worth recognising if you have looked at
one of these messages: the URL *was* removed, and then the HTTP client appended
its cause, leaving `getaddrinfo ENOTFOUND embedder` at the end of an otherwise
clean sentence. IPv6 was not redacted in any form.

A host is now recognised by where it can appear rather than by what it looks
like: after a scheme, inside brackets, as `name:port`, after a DNS or socket
error code, and after the phrases this product writes itself.

**What this costs you.** A filename in a parser's message is redacted too —
`could not extract text from contract.pdf` reads `… from [host]`. That is
deliberate: `contract.pdf` and `example.com` are the same shape, a list of file
extensions goes stale, and of the two ways to be wrong only one of them leaks.
The unredacted text is unchanged in `documents.error` and in the worker's log,
which is where an operator already is. `SELECT error FROM documents WHERE
status = 'failed'` still tells you the filename.

**Nothing is retroactive and nothing needs re-ingesting.** The redaction happens
when the row is read, so upgrading is enough — documents that failed before this
release answer the same way as documents that fail after it.

Also in this release, and asking nothing of an operator: the admin console's
layout at phone widths, where the control that copies an id was invisible on a
touch device and unreachable as a result; and both MCP transports now answer
`tools/list` with the same object, where STDIO had been returning an extra
`permission` field that is not part of MCP's `Tool`.

### 0.17.2 — a document over 22 KB indexes, and the ones that failed need re-ingesting

**Take the `nacre` image** — it carries the API and the worker, and the defect
was in both — and then **re-ingest anything that failed**, which is the part no
upgrade does for you.

Both embedding clients sent a document's whole chunk list as one request. An
endpoint does not split a batch that is too large; it refuses it. Text
Embeddings Inference, which every Compose profile here starts and which most
self-hosted deployments run, answers `413` above `--max-client-batch-size`, and
that defaults to **32**. A chunk is 800 characters, so anything past roughly
**22 KB of text** produced more than 32 chunks and failed.

Those documents stayed failed. Nothing retries `failed`, and the layer went on
answering searches out of the documents that had indexed — so the symptom is
not an error anywhere a person looks, it is retrieval quietly missing your
longest documents. It was found on a running stand with **twenty-six failures
out of fifty**.

To find yours:

```sql
SELECT l.slug, d.external_id, d.error
  FROM documents d JOIN layers l ON l.id = d.layer_id
 WHERE d.status = 'failed' AND d.deleted_at IS NULL
 ORDER BY l.slug, d.external_id;
```

An `error` mentioning `413` or `maximum allowed batch size` is this defect.
Re-ingesting is enough — ingest is idempotent on `(layer, external_id)`, and a
document whose content has not changed is re-embedded rather than duplicated.
`nacre ingest <path> --layer <slug>` re-sends a directory; the API and MCP
ingest paths do the same thing.

`NACRE_EMBED_BATCH` is new and defaults to 32, which is not a guess at
throughput: it is the limit the most common self-hosted embedder enforces. Raise
it if your endpoint takes more — a hosted vendor usually takes far more — and
nothing needs setting to get the fix.

No migration, no new service, and no change to the permission model.

### 0.17.1 — the front door stops overwriting the client's scheme

**Take the `nacre-web` image**, and nothing else. No migration, no new variable,
no new service, and no change to the API, the transports or the worker.

If your console sits behind anything that terminates TLS — an ingress
controller, `nginx-proxy`, Traefik, Caddy — this release is worth taking, and
the symptom it fixes is one you may have already met without recognising it.

Every proxying `location` in that image sent `X-Forwarded-Proto $scheme`, and
`$scheme` is the scheme of the connection *into* the container, which behind a
TLS terminator is plaintext. So the front door replaced the outer proxy's
correct `https` with `http`. The MCP transport builds its RFC 9728 identifier
from the request unless `NACRE_MCP_CANONICAL_URL` is pinned, so an
unauthenticated `POST /mcp` answered:

```
www-authenticate: Bearer resource_metadata="http://your-host/.well-known/oauth-protected-resource"
```

while the document at that URL correctly said `"resource":"https://your-host"`.
One installation disagreeing with itself about its own scheme, and a client sent
to a plaintext URL for an OAuth discovery document — refused outright by some
clients and reached only through a redirect by the rest.

A `map` now preserves what an outer proxy sent and falls back to `$scheme` only
where nothing is in front, which is the one case it was ever right for. Two
consequences worth knowing:

- **A client talking to the container directly can now claim `https`** on a
  plaintext connection, and will be handed links it cannot follow. That is
  self-inflicted and affects only that client; the old behaviour broke every
  correctly-deployed one.
- **Pinning `NACRE_MCP_CANONICAL_URL` remains the stronger answer** where the
  address is known, because it consults no header at all. A deployment behind
  two proxies should prefer it.

`pnpm lint:nginx` holds every proxying location to this and to `Host
$http_host`, and the end-to-end smoke asserts both branches — no header keeps
the connection's own scheme and port, `X-Forwarded-Proto: https` comes back
`https://`.

The other change in this release is `--profile demo` only:
`NACRE_DEMO_EMAIL_DOMAIN` sets the domain of the seeded identities, defaulting
to the `${ORG}.local` it always was. Nothing to do unless you want to change it.

### 0.17.0 — a platform administrator cannot be touched from inside an organization

**Nothing to do**, unless a `platform_admin` account of yours lives in an
organization that has other administrators. Then read the last paragraph.

No migration, no new variable, no new service. One behaviour change, and it is a
refusal that was missing.

`POST /v1/users` has always refused to *issue* `platform_admin`: that surface is
scoped to one organization and the role spans all of them, so minting one there
would be an escalation out of the scope doing the minting. Nothing enforced the
same argument in the other direction. An `org_admin` could take a platform
administrator whose account happened to be in *their* organization and:

| Request | What it did |
|---|---|
| `PATCH /v1/users/{id}` `{"role":"member"}` | demote them |
| `PATCH /v1/users/{id}` `{"disabled":true}` | disable them |
| `DELETE /v1/users/{id}` | the same call, the same effect |
| `POST /v1/users/{id}/password` | **reset the password and read the plaintext back** |

The last one is not a demotion. That endpoint returns the new password in the
response, so it was a takeover of the account that administers the installation,
performed by somebody who administers one tenant.

All four now answer **`403`** when the target holds `platform_admin`, in one
wording. Not `404`: `GET /v1/users` lists that person with their role, so the
caller is looking straight at the row and there is nothing invisible to protect.
Not `409` either — the last-administrator refusal beside it goes away once there
is a second administrator, and this one never does.

**What might break for you.** A script that disables leavers by walking
`GET /v1/users` and calling `DELETE` on each will now get a `403` for a platform
administrator it used to disable silently. That is the fix working; skip that
row. Nothing else on this surface changed, and every path still administers
everybody else exactly as before.

**Who can still change the role.** Nobody, through the API — by design. It is
issued and revoked by a command holding the database credentials. If you run the
commercial modules, `admin-global` ships one; if you do not, you have one
`platform_admin` at most and `init` never made it.

**Worth doing once, whatever else you do.** Give your platform administrator an
organization of their own. It was the arrangement that avoided all four of the
above before this release, and it stays the one that makes the question moot.

### 0.16.0 — the CLI administers an organization

**Nothing to do.** No migration, no new variable, no new service, and no server
change at all — this release is the `nacre` command reaching a surface the API
has served since 0.12.0 and the admin UI since 0.13.0.

```bash
npx @nacre.work/cli@0.16.0 users
npx @nacre.work/cli@0.16.0 audit --result deny --limit 100
```

`users`, `groups`, `service-accounts` and `audit`, all of them `org_admin`. If
you have been onboarding colleagues with `curl` against `/v1/users`, this is the
same endpoints with the argument parsing and the slug resolution in front of
them. A password is still generated and never accepted, and a service account
key is still shown once.

Two notes for anyone scripting against it:

- **`audit --limit` counts records, not pages.** It follows the cursor to the
  end of what you asked for, so a nightly export gets what it asked for rather
  than the first page repeated or truncated.
- A record carries both a `target` and a `detail` object and which one is filled
  depends on the event — `audit.read` fills the first, administrative events
  fill the second. `--json` gives you both verbatim; the human rendering merges
  them. If you already parse this endpoint, read both.

The npm pages for `@nacre.work/core`, `api`, `mcp` and `sdk` are also real pages
from this release rather than a title and one sentence. That changes nothing you
run.

### 0.15.0 — search is hybrid, and there is a `nacre` command

**One thing to do, and only if you want the change to reach documents you
already have.** No new variable, no migration, no service.

Search now carries the lexical branch it has always been described as carrying.
The `bm25` slot was created on every collection from the first release and
nothing ever wrote to it, so every query was dense-only; the worker fills it at
ingest now and the search path asks it.

That means **the lexical half sees documents ingested from 0.15.0 onwards**. A
collection built before this has the slot and no data in it, so nothing is
wrong and nothing is worse — dense retrieval is untouched, no result changes,
no query errors. What you do not get, until you say so, is exact-term matching
over the documents already there.

```bash
docker compose run --rm api node packages/api/dist/rebuild-collection.js --org {slug}
```

It recreates the collection and requeues every live document, so everything is
written by the build you are now running. **It re-embeds**, so it costs what the
original ingest cost — plan it like a reindex, not like a restart. Search keeps
answering from the old collection until it completes.

A deployment that skips it keeps working indefinitely. This is a quality
improvement with a backfill, not a correctness fix.

**New artifact: `@nacre.work/cli`**, the `nacre` command — `login`, `layers`,
`grant`, `ingest` (with `--watch`), `search` and `eval`. Nothing installs it on
your behalf and no deployment changes because of it; it is what a person or a
pipeline runs against an installation. `npx @nacre.work/cli`.

> **`@nacre.work/cli@0.14.3` on npm is broken and this release replaces it.** It
> was published by hand with a bare `npm publish`, which does not rewrite
> `workspace:*` into a concrete version, so its manifest names a dependency npm
> cannot resolve and `npm i` fails. It is deprecated on the registry. Nothing
> else was affected — every other package at 0.14.3 was published by the
> pipeline, which packs with pnpm. See [releasing.md](./releasing.md).

`GET /v1/documents/{id}` gains `external_id`, the identifier you ingested the
document under. Additive, and it follows the document's own permission like
every other field there.

### 0.14.3 — the adapter says which credential it is holding

**Nothing to do**, no migration and no new configuration. Only relevant if you
route embeddings or reranking through the embedding adapter.

0.14.2 named the variable. The question that leaves is the one an operator
cannot answer from outside: **a rotated token and a redeployed container fail
identically whether the new token is wrong or the old one is still in the
environment.** Same 401, same message. A `docker compose` `environment:` entry
overriding an `env_file:`, or a Deployment that did not roll, both produce the
second.

The adapter now reports a fingerprint of each credential it loaded — never the
credential — at startup, in `GET /health`, and in the refusal:

```
cloudflare answered 401, rejecting this adapter's credential sha256:1d4bedd426ab
from NACRE_EMBED_CLOUDFLARE_API_KEY[_FILE]
```

`printf %s "$TOKEN" | sha256sum | cut -c1-12` on the token you deployed answers
it. This is the shape the core already logs for the JWT signing key, and the
argument is the same: anyone who can read this log can read the environment it
came from, so it grants nothing that was not already granted.

`GET /health` gained a `credentials` object and its `rerank` object gained a
`credential` field. Both are fingerprints. If you parse `/health`, nothing was
removed.

**A credential the container cannot use is now refused at startup**, which is
the other half of the same incident. `NACRE_..._API_KEY="cf-token"` — quoted
where the quoting is not removed, as a Kubernetes manifest value or a secret
store round-tripping JSON both do — sent `Authorization: Bearer "cf-token"` and
got a `401` from a token that was correct. So did one carrying a line break
from a paste, which failed inside the HTTP client several layers from the
variable holding it. Both are refused by name now, and neither is repaired:
stripping the quotes would hide the deployment that added them.

If your credential is quoted and has been working, it has not been — the
container would be failing every request. If it is quoted and this refusal is
new to you, remove the quotes before upgrading.

**And 0.14.2's message was too long for its own reader.** The core bounds an
endpoint's reason at 200 characters, because a vendor's error can quote the
input it rejected — a bound that applies to the adapter's messages too, since
nothing on that side can tell whose message it is. The credential refusal was
337 characters for `cloudflare` and 250 for `openai-compatible`, so its tail was
cut. It is 145 at worst now, and the guidance that used to be prose is a
structured field on the adapter's own log line, which has no bound. A test holds
every entry in both vendor tables against the bound read out of the core, so
the next variable name long enough to overflow fails there rather than in
somebody's log.

### 0.14.2 — a vendor's 401 names the variable that holds the credential

**Nothing to do**, no migration and no new configuration. Only useful if you
route embeddings or reranking through the embedding adapter to a hosted vendor.

0.14.1 made a vendor's refusal travel, and the first thing it surfaced was
`cloudflare answered 401` — accurate, and one step short. A 401 from a *vendor*
means the credential the adapter holds was rejected, which is the **opposite**
of the 401 an endpoint you pointed at directly gives: that one means it wants a
credential and Nacre sends none. The two read alike and point opposite ways.

The message now says which, and names the pair of variables that could hold it:

```
cloudflare answered 401 — it rejected the credential this adapter holds, rather
than refusing the request. Check NACRE_EMBED_CLOUDFLARE_API_KEY or
NACRE_EMBED_CLOUDFLARE_API_KEY_FILE …
```

The pair is carried from the table entry that resolved the credential rather
than looked up by vendor name, because `cloudflare` is in **both** the embedding
and the reranking tables under different variables — a rerank failure naming
`NACRE_EMBED_CLOUDFLARE_API_KEY` sends you to a variable that is not in play.

Only 401 and 403. A 429 is a quota and a 5xx is the vendor's own outage; those
keep the bare status, because a paragraph about credentials on either is noise
on a failure nobody at your end can fix. `docs/config.md` has the table.

### 0.14.1 — a refusal says why, in the log

**Nothing to do**, no migration and no new configuration. 0.14.0 runs against
this database, so rolling back is safe. Both changes are about what a log holds
when something refuses, and neither changes what goes on the wire.

**A model endpoint's own reason now travels.** A vendor refusing reached you as
`the embedding endpoint at http://embedding-adapter:8091/embeddings answered
502` — which names the one process in the chain that did not decide anything.
502 is the embedding adapter's word for "somebody else's service failed", and
which vendor and what it said were in its response body, which the core
discarded. The message now carries it:

```
… answered 502: cloudflare answered 429
```

**And the adapter logs its refusals.** Its whole log was the line it printed at
startup, so a container answering 502 to every request looked healthy in
`docker logs`. Every refusal is a line now — `"level":"error"` for 5xx,
`"level":"warn"` for a request that was the caller's mistake, and still nothing
at all on success. If your deployment does not route through the adapter this
changes nothing you will see.

Neither ever carries the vendor's response body. A vendor's error can quote the
input it rejected and the input is document text, so the adapter forwards only
its own sentence and the core takes one declared field, bounded at 200
characters.

**Authentication refusals say why in the log too.** The 401 on the wire is
unchanged and stays unchanged deliberately — invariant 4 makes "no permission"
and "no such object" indistinguishable, and a 401 that explained itself would
be a probing oracle. The log now carries the reason with the request id, so
"this client cannot connect" is answerable from the server side. A missing
bearer and an unverifiable token log at `debug`, so a scanner on a public port
does not fill a disk; raise `NACRE_LOG_LEVEL` to `debug` to see those two.

### 0.14.0 — disabling somebody is reversible on the wire, and the connections list says who

**Nothing to do**, no migration and no new configuration. 0.13.0 runs against
this database, so rolling back is safe.

Both changes came out of one report: an MCP client that never recovered from
*connect → the person is disabled → the person is re-enabled*.

**A suspended person is now a retryable refusal.** Disabling somebody suspends
the connections they approved and deliberately does not spend their refresh
tokens, so re-enabling is a restoration rather than a reconnection —
`docs/authz.md` has said so since delegations existed, and the promise stopped
at the table. The refusal reached the client as `400 invalid_grant`, which RFC
6749 defines as *this grant is dead*, so every conforming client discarded the
token the server had gone out of its way to keep. `/oauth/token` answers **503
with `Retry-After: 60` and `temporarily_unavailable`** for that one case now.
Every other refusal — expired, revoked, unknown, replayed — is unchanged and
still `invalid_grant`.

Worth knowing if you have ever disabled somebody and found their applications
never came back: they could not, and re-approving through the consent screen was
the only route. It is not any more. A client that has never heard of
`temporarily_unavailable` still reads 503 with `Retry-After` as "ask again",
which is the whole reason the status carries the behaviour rather than the code.

**The connections list names the person.** "Acts as" read `the person who
approved it` on every delegation row — a constant, which on an administrator's
list withheld the one fact the column exists for. `GET /v1/oauth/consents`
returns **`approved_by_email`** and **`approver_disabled`**, both `required` in
the contract, and the screen reads `you` for your own and the address for
anyone else's. The second field is the one that matters after the paragraph
above: a delegation of a disabled person is refused on every request and its
renewal is refused too, so a connection that looks live and answers nothing now
says why on its own row.

If you generate a client from `docs/openapi.yaml`, regenerate it. Nothing was
removed, so an existing client keeps working.

### 0.13.0 — one command on every platform, and reranking through a vendor

**No migration.** 0.12.1 runs against this database, so rolling back is safe.
There is **one thing to remove** before upgrading, and it applies to exactly one
kind of deployment.

**Remove `COMPOSE_FILE` from `.env` if it names `docker-compose.apple-silicon.yml`.**
That overlay is deleted in this release, and Compose exits on a file it cannot
open — before it starts anything, so the failure is at least immediate and names
the path. The two keys the overlay carried are in `docker-compose.yml`
unconditionally now: `host.docker.internal` on the application services, and
`platform: linux/amd64` on the two Text Embeddings Inference services, which
publish no arm64 image. Both are inert where they are not needed, so
`docker compose --profile minimal up -d` is the whole command on macOS and Linux
alike. If you set `COMPOSE_FILE` for any other reason, see "Local overrides" in
[config.md](./config.md) — naming it turns off the automatic `docker-compose.override.yml`,
silently, and that is unchanged.

`.env.example` is regrouped, and if you copy a fresh one there is one difference
worth knowing: the embedder is now **three commented choices** rather than a
half-filled default. Uncomment one — a host-native endpoint, the `full`
profile's own TEI, or the adapter — because there is no endpoint worth shipping
as a default and `init` refuses by name until there is one. Your existing `.env`
is unaffected.

**The API and the worker no longer require `NACRE_DEFAULT_EMBEDDING_ENDPOINT`
and `NACRE_DEFAULT_EMBEDDING_MODEL` to start.** Only `init` does, which is the
one command that has to decide what a *new* organization's first provider is;
every other process resolves an embedder out of `embedding_providers` in
Postgres and always did. Nothing you have set stops working — this only removes
a refusal that had nothing behind it, and it is what lets a deployment run
entirely on providers created through `/v1/embedding-providers`.

New, and off unless you configure it:

- **Reranking through a hosted vendor.** `HttpReranker` speaks Text Embeddings
  Inference's `/rerank`, so a deployment with no GPU had nowhere to point
  `NACRE_RERANKER_ENDPOINT`. The embedding adapter answers that shape now, which
  means **the core needs no code**: point `NACRE_RERANKER_ENDPOINT` at the
  adapter instead of at a TEI container and nothing else changes. Vendors are
  `cloudflare`, `cohere`, `jina` and `voyage`, one per adapter, chosen with
  `NACRE_RERANK_VENDOR` and `NACRE_RERANK_MODEL`. Credentials are separate from
  the embedding ones even where the vendor is the same, because an adapter that
  only reranks must not have to set an embedding variable.
- **`voyage` as an embedding vendor.** Its wire format is OpenAI's and it still
  has its own entry, because Anthropic publishes no embeddings API and points at
  Voyage — so that is where "embeddings from Anthropic" has to land, and it
  should not require knowing a URL.
- **A route may name the vendor's own spelling of the model**:
  `NACRE_EMBED_ROUTES=bge-m3=cloudflare:@cf/baai/bge-m3`. The left-hand side
  stays the routing key and stays what a caller sends. This is what lets an
  installation already indexed against `bge-m3` move onto a vendor's copy of the
  same weights **without a reindex** — a layer's named vector is derived from the
  model, so renaming the model is a different slot and therefore a collection
  replaced and every point copied, to move vectors that did not need to move.
  Every existing `model=vendor` is exactly what it was; a trailing colon is
  refused rather than read as "no substitution", and `GET /health` reports the
  substitution so a typo surfaces before a vendor answers 400.

Both of those are in the adapter, which is `--profile hosted` and is absent from
`minimal`, `full` and `airgapped` rather than switched off in them. Routing a
model through it means the text of your documents leaves your installation, and
that is not something a profile name should hand you.

Three fixes worth knowing about:

- **The `web` front door resolves its upstreams per request.** nginx resolves a
  literal `proxy_pass` name once at load and caches it forever, so restarting
  `api` or `mcp` — anything that changes a container's address — left the
  console proxying to an address nothing was on, until `web` was restarted too.
- **Re-sending a document that failed retries it.** The ingest upsert compared
  only the content hash, so a document that failed for a transient reason — an
  embedder that was down — was answered `queued` and never re-queued. Sending
  the identical bytes again is the obvious thing to try and it did nothing.
- **A reindex with nothing to re-embed finishes.** A layer whose documents were
  all already on the target model left the migration in progress forever,
  because the completion check only ran after a claim and there was never
  anything to claim.

### 0.12.1 — a 401 from a model endpoint explains itself

**Nothing to do**, no migration and no new configuration. 0.12.0 runs against
this database, so rolling back is safe. No behaviour changed: the same requests
succeed and the same ones fail.

What changed is what a failure *says*. An embedder or reranker endpoint
answering `401` or `403` now explains that it wants a credential, that Nacre
sends none and structurally cannot — `embedding_providers` has no column for
one, deliberately, since a vendor key there would reach every database dump —
and that the embedding adapter is the way to reach a hosted vendor. Other
statuses are unchanged.

Worth knowing if you have ever tried pointing an endpoint straight at OpenAI or
another hosted API and could not work out why it refused: that is the case, it
never could work, and `docs/config.md` previously implied otherwise. Both that
paragraph and `docs/apple-silicon.md` are corrected.

### 0.12.0 — three documents moved in the contract, not in the server

**Nothing to do**, no migration and no new configuration. 0.11.0 runs against
this database, so rolling back is safe. Nothing the server does changed.

What changed is `docs/openapi.yaml`, and it is worth a line because a generated
client may have been wrong. The contract declares one server,
`https://nacre.work/v1`, and `/metrics` and both `/.well-known` documents are
served at the **origin root** — with no per-path override, a client generated
from the contract asked for `/v1/.well-known/jwks.json`, which is under the
authenticated surface and answers `401`. Not 404: the address exists as far as
the auth gate is concerned, and it demands a credential.

If you generate a client from this file, regenerate it. If you fetch those
three by hand, you were already using the right addresses — they are what the
`WWW-Authenticate` header on every 401 has always named, and what RFC 8615
fixes for a well-known document.

### 0.11.0 — the hosted-embeddings sidecar has an image

**Nothing to do**, no migration and no new configuration. 0.10.0 runs against
this database, so rolling back is safe.

`ghcr.io/nacre-work/nacre-embedding-adapter` is published from this release
onwards. The service shipped in 0.8.0 and its Dockerfile was built by CI on both
architectures from the day it was written — and named by no release step, so
there was no artifact to pull. `docker compose --profile hosted` built it from
source and hid that; anything not building from source could not have hosted
embeddings at all.

Nothing about the service changed. If you are on the `hosted` Compose profile
you can keep building it or start pulling it; if you deploy any other way, this
is the release that makes the profile available to you.

`lint:images` is what stops the next Dockerfile arriving the same way: every one
under `docker/` must be named by a step that pushes, and every image pushed must
be in the loop that reads its manifest back and asserts both architectures.

### 0.10.0 — nothing to do, and generated passwords got stronger

**No migration and no new configuration.** 0.9.0 runs against this database, so
rolling back is safe.

**Every password this product generates is stronger, and existing ones are
unaffected.** There were two generators — one beside `init` and one behind
`POST /v1/users` and `POST /v1/users/{id}/password` — with two different word
lists, so the same product minted credentials at two strengths depending on
which door they came through:

| | words | strength |
|---|---|---|
| `init` | 60 | 41.9 bits |
| the user endpoints | 28 | **35.3 bits** |

The weaker one is the door an administrator onboards a colleague through. There
is one list now, at 71 words and 43.4 bits, and the number is computed from the
list rather than written in a comment — the old comment claimed "roughly 70".

**Nothing to do.** A password already in use keeps working: this changes what
new ones are drawn from, not how any of them are stored or checked. Online
guessing was bounded three ways already — per address, per client, and by the
cap on concurrent scrypt calls — so 35 bits was not a live hole; the number that
improved is the offline one, against a stolen `password_hash` column.

If you would rather not wait for the next rotation, `POST /v1/users/{id}/password`
issues a new one at the new strength.

**An organization slug is checked in one more place**, and it is a place a
self-hosted installation never reached: `provisionOrganization` refuses a slug
that is not 2–40 lowercase characters before it writes anything. `init` already
refused those, so nothing that worked stops working — the check moved so that a
caller which is not a CLI cannot skip it. Uppercase is the case that mattered:
`organizations.slug` is `citext` and the collection name is not, so `ACME` over
an existing `acme` would have found the row and left a second, empty collection
behind.

### 0.9.0 — nothing to do, and one defect worth knowing about

**No migration, no new configuration, and no behaviour an existing installation
will notice.** 0.8.0 runs against this database, so rolling back is safe.

What changed is where provisioning lives: creating an organization is one
function in `@nacre.work/core` now, and the `init` command is a caller rather
than the definition. The command's arguments, output and idempotency are
unchanged.

**The defect that move found affects installations with more than one
organization.** The installation default embedding provider — the
`embedding_providers` row with a `NULL` `org_id` — is created once and reused
by every organization after it. `init` was ignoring the model it was handed
whenever one existed, but still building the new organization's Qdrant
collection out of `NACRE_DEFAULT_EMBEDDING_MODEL` and
`NACRE_DEFAULT_EMBEDDING_DIM`.

So if you changed either of those between running `init` for one organization
and running it for another, the second organization has a collection whose
named vector no layer will ever write to. The worker takes that name from
`layers.provider_id`, so **every document in that organization fails in the
worker forever while the API reports `queued`**.

Whether you are affected:

```sql
SELECT o.slug, o.vector_collection, p.model, p.dimensions
  FROM organizations o
  JOIN layers l ON l.org_id = o.id AND l.deleted_at IS NULL
  JOIN embedding_providers p ON p.id = l.provider_id
 WHERE o.deleted_at IS NULL
 GROUP BY 1,2,3,4;
```

Then ask Qdrant which named vectors each of those collections actually has —
`GET /collections/{name}` — and compare against `v_{model}_{dimensions}` with
every character outside `[A-Za-z0-9]` replaced by an underscore. A collection
missing the slot its layers name is the case.

The repair is `rebuild-collection --org {slug}`, which reads the real collection
name and the per-layer slots from Postgres, recreates the collection with them,
and requeues every live document. It re-embeds, so it costs what a first ingest
of that organization cost.

**It refuses while the collection is still there**, deliberately — rebuilding
over a live one deletes every vector in it, and that refusal is what stops the
command being run against a healthy organization by mistake. Here the collection
does exist and holds nothing worth keeping, since no document in it was ever
indexed, so drop it first:

```bash
curl -X DELETE "$NACRE_QDRANT_URL/collections/$(psql "$NACRE_PG_URL" -tAc \
  "SELECT vector_collection FROM organizations WHERE slug = 'the-slug'")"
node packages/api/dist/rebuild-collection.js --org the-slug
```

Stop the worker first, as `runbooks` say for every rebuild: a running worker and
a recreated collection is a race.

New organizations created from 0.9.0 onward get a collection named after the
provider they actually resolved, and `init` now says so out loud when the
installation default differs from what the configuration asked for.

### 0.8.0 — embeddings from a hosted API, and a collection that can be sharded

**No migration.** The schema is unchanged, and 0.7.0 runs against this database,
so rolling back is safe.

**Nothing is required.** Both of this release's features are off unless a
deployment asks for them, and an installation that changes nothing behaves
exactly as it did.

**`NACRE_QDRANT_SHARDS` and `NACRE_QDRANT_REPLICATION_FACTOR`**, both defaulting
to `1`, are what a Qdrant collection is created with. They are **fixed at
creation** — a collection cannot be resharded — so they decide the shape a
deployment lives with, and changing either afterwards means building a new
collection and copying every point into it. That is not impossible: the copy is
what a model migration already does, moving every point without recomputing
embeddings. It costs an organization-wide copy and the disk to hold both
collections at once.

Left at `1` they are omitted from the request entirely, so a collection this
version creates is byte for byte what 0.7.0 created. Set them when the cluster
exists and not in anticipation of one: shards above 1 on a single node buys
segments and no parallelism, and a replication factor above the number of nodes
cannot be met — Qdrant accepts the number and the collection stays
under-replicated.

They apply to what the process **creates** — a new organization's collection, a
model migration's target, a `rebuild-collection` — and to nothing it reads. So
raising them affects the next collection and never an existing one.

**A new Compose profile, `hosted`,** is `minimal` plus an adapter that routes
embeddings to a vendor's API — for a laptop with no GPU, where the honest
alternative was "run one".

Read this part before turning it on: **routing a model there means the text of
your documents leaves your installation.** That is the opposite of what this
product otherwise is, so it is never on by accident. There is no default vendor
and no default endpoint; an unrouted model is refused by name rather than
falling through to whichever vendor happens to be configured; with no routes at
all the container refuses to start; and it is **absent from the `airgapped`
profile** rather than disabled in it, so that profile keeps its rule by
construction. `docs/config.md` has the whole surface.

Routing needs no schema change: the request already carries `model`, and
`embedding_providers.model` is the routing key. Point a provider's `endpoint` at
`http://embedding-adapter:8091`. Two organizations can sit on two vendors with
nothing new.

You may not need it at all — anything already speaking OpenAI's embeddings
contract works by pointing `embedding_providers.endpoint` straight at it, and
always has.

**`NACRE_PARSER_ALLOW_PRIVATE_URLS` is documented for the first time**, and it
has existed and been read by the parser since binary ingest. It is off unless
literally `true`, and it decides whether ingest-by-URL may reach a private
address — so where it is set, any tenant who can call `POST /v1/documents` can
make that container read the cloud metadata endpoint or the API beside it.
Nothing changed in its behaviour; it was invisible because the check holding
`docs/config.md` against the code could not see Python. Worth confirming you did
not set it.

### 0.7.0 — a delegation can be restricted to reading

**Run the migrator.** Migration 0026 adds one nullable column to
`oauth_consents` with two CHECKs. Nothing existing changes meaning: `NULL` is
"no ceiling", which is what every delegation written by 0.6.0 has.

**The consent screen now asks what an application may do**, not only which
layers it may reach. Two tick boxes, and only *Search and read documents* is
ticked — a person connecting an MCP client means "let it search", and a screen
whose default is everything is a screen nobody reads.

Anyone who connected an application under 0.6.0 keeps what they had: no ceiling,
so the delegation reaches every verb its person holds. Re-approving the same
application replaces the answer rather than adding to it, so reconnecting is how
somebody narrows a connection they already made.

**The two are a set, not a level.** `write` does not imply `read` anywhere in
this model, so a delegation restricted to writing can ingest and cannot search
what it ingested. That is deliberate and it is what rule 6 exists to express.

**`admin` is a ceiling value and is not on the screen.** The MCP surface has no
administrative tool, so the choice would do nothing where the person is looking
and a great deal through the REST API, where they are not. It stays available
through `POST /v1/oauth/consent` for an `org_admin` who deliberately wants an
administrative delegation — it is not an escalation, since a ceiling cannot
exceed what its person already holds, and it stops when they are disabled, which
a service account key does not. `docs/openapi.yaml` says both halves.

**`initialize` now carries `instructions`**, the MCP field for "how to use this
server". Nothing to configure. A client that ignores the field is unaffected;
one that reads it hands its model the things worth knowing — that `404` here is
deliberate, that an empty search result is an answer rather than an error, and
that a delegated connection may have been narrowed by the person who approved
it.

**If you build against the SDK**, `Connection` gained `permissions` and
`consent()` gained an optional `permissions`. Both are additive.

### 0.6.0 — an application can act as the person who approved it

**Run the migrator.** Migration 0025 adds one column to `oauth_consents` and to
`oauth_authorizations`, relaxes a `NOT NULL` on each, and creates
`oauth_consent_layers`. Nothing existing changes meaning: `acts_as` defaults to
`service_account`, which is what every connection written before this release
is.

**Nothing else to do**, and nothing you have stops working. Every existing
connection keeps acting as its agent, every issued token keeps verifying, and
every refresh token keeps rotating.

**What is new is that a member can now complete the consent flow.** It used to
offer only a service account, and both listing and minting one are `org_admin`
— so anybody else who followed an MCP client's link reached a screen they could
not use. Approving as yourself is now the default: the application acts as you
and reaches exactly what you reach, recomputed from `grants` on every request. A
person may restrict it to chosen layers at consent.

**One behaviour changes for an operator, and it is worth knowing before you
need it.** `disabled` has meant "cannot sign in" and not "cannot act". On this
path it now means both: disabling a person suspends every delegation they have
approved, with `401`, on the next request. It is a **suspension** and not a
revocation — the grants survive, the refresh tokens are not spent, and
re-enabling them restores every connection without anybody reconnecting.

So disabling a departing colleague now also stops the applications they had
connected, which is almost certainly what you wanted it to do already. Service
accounts are unaffected: an agent belongs to the organization, not to a person.

**If you build against the SDK**, `Connection.serviceAccountId` and
`serviceAccountName` are `string | null` — a delegation names no agent — and
`Connection` gained `actsAs` and `layers`. `consent()`'s `serviceAccountId` is
optional now; omitting it is what makes the approval a delegation.

**If you run a split deployment**, nothing to configure. The MCP transport
verifies delegated tokens through the same code path as the API, from the same
database, and needs no key it did not already have.

### 0.5.8 — a scanned PDF stops reporting success

**Nothing to do**, unless you have documents that were accepted and index
nothing — see below.

**A PDF with no text layer is refused now.** It used to be accepted: the
extractor returned an empty string, the chunker made nothing of it, the worker
wrote no points, and the job reported `indexed`. The document was in the
database, returned by no search, and the only trace was a `chunk_count` of zero
that nothing reads. It now lands in `failed` with a reason that says it is a
scan and that this build does no OCR — because the remedy is not a re-upload.

**Look for the ones already in.** A document that reports `indexed` with
`chunk_count: 0` is either an empty file or one of these:

```sql
SELECT id, external_id, title FROM documents
WHERE deleted_at IS NULL AND chunk_count = 0;
```

Re-ingesting one now gives the refusal instead of the silence. Nothing is
migrated automatically: the rows are not wrong, they are just empty, and
deciding what to do with a scan somebody uploaded six months ago is not a
choice this release should make for you.

**The parser sidecar's one dependency changed**, from `pypdf` to
`pdf-inspector`, and the argument is in `services/parser/requirements.txt`
rather than only in a commit message. It reverses a stated position — that file
had "pure Python, no native parsers" as its first line — so it is worth reading
before the next person is surprised by it. In short: it is a compiled Rust
extension, a memory-safe parser fails by panicking rather than by corrupting a
heap, and it answers the question pypdf structurally cannot. Both were run
against the same inputs first, including the shapes the old pin was about, and
nothing the parser relied on was given up.

**`metadata` on a PDF gains `pdf_type` and `pages_needing_ocr`.** The second is
what makes the partial case visible: a fifty-page document with forty scanned
pages extracts the other ten and would otherwise report success with four fifths
of it missing.

**A parse failure now carries the sidecar's reason** into the job's `error`
column. It carried the status alone — `the parser answered 422` — which is a
refusal nobody can act on. If anything of yours parses job errors, the string is
longer and ends with `(parser answered NNN)`.

### 0.5.7 — one address instead of three

**Compose now serves everything on the `web` port**, `8082` by default: the
console, `/v1`, `/oauth`, `/.well-known` and `/mcp`. The API and MCP ports stay
published and keep working, so nothing breaks — this adds an address that works
rather than removing ones that did.

**What it is for.** 0.5.6 documented three values that have to name a reachable
host, and two of them could not be derived from a request: the OAuth issuer is a
value, and the consent redirect knows the host a browser used but not the port
the console is published on. Each failed at a different step of the same flow
with a different unhelpful message, and one of them sent the *browser* to the
operator's own machine. Behind one origin all three are the same string, so
there is nothing left to get out of step. It is also what the Helm chart's
ingress has always done — the Compose stack was the odd one out.

**For a Compose deployment**, after `docker compose pull && docker compose up -d`:

- Point `NACRE_CANONICAL_URL` at the **web** port rather than the API's:
  `http://your-host:8082`. This is the one value that has to be right.
- **Remove `NACRE_OAUTH_CONSENT_URL`.** It now defaults to `/#/consent` on the
  canonical URL, which is the same origin that serves the console. The stack no
  longer sets it either.
- Leave `NACRE_MCP_CANONICAL_URL` unset, as in 0.5.6.
- An MCP client can move from `http://your-host:8081/mcp` to
  `http://your-host:8082/mcp`. Both work; the second is the one where discovery,
  the token endpoint and the consent screen are all on the origin the client
  already reached.

**For Helm: nothing to do.** The ingress already routed `/mcp` ahead of `/`. The
chart passes `NACRE_MCP_UPSTREAM` to the console pod now so the image behaves the
same everywhere — relevant only to a deployment fronting that Service itself
rather than through this ingress, where the route would otherwise proxy to a
Compose service name.

**If you front the stack with your own proxy**, `/oauth` and `/mcp` join `/v1`
and `/.well-known` as paths that have to reach the right process.
`docker/nginx.conf.template` is the worked example.

### 0.5.6 — one line to remove from `.env`, if you copied the example

**No image changed.** The code is 0.5.5's; this release exists because the fix
is in a file an operator copies rather than in one they pull, so upgrading the
containers does not deliver it.

**Remove `NACRE_MCP_CANONICAL_URL` from your `.env`** unless a proxy rewrites
`Host` and the public name is one the server cannot see. `.env.example` seeded
it as `http://localhost:8081`, and every deployment that started from
`cp .env.example .env` has it.

Pinned, the MCP transport names that value as the `resource` in its RFC 9728
document. RFC 9728 has the client compare the identifier against the URL it
actually connected to, so anybody reaching the stack at `10.8.0.1` or a hostname
is refused — **before** a token is sent, which reads as a broken server rather
than as a misconfiguration. Unset, the document follows the `Host` each client
used, which is what the identifier is for.

`docker-compose.yml` sets no `NACRE_MCP_CANONICAL_URL` on the `mcp` service and
explains at length that the absence is the fix. That was true of the service
block and false of the stack: `env_file: .env` is on the shared anchor, so the
line arrived anyway. `pnpm lint:compose` now renders the stack with
`.env.example` in place as `.env` and fails if the variable reaches the
container, because the previous guarantee was a comment.

While you are in that file, two addresses have to be reachable from somewhere
other than the server, and `localhost` is right for neither once a client is
elsewhere:

- **`NACRE_CANONICAL_URL`** — the OAuth issuer, and so what the discovery
  document names as the authorization server. A client told `localhost` looks on
  its own machine and finds nothing.
- **`NACRE_OAUTH_CONSENT_URL`** — where `/oauth/authorize` redirects the
  *browser* to pick the agent. Compose defaults it to
  `http://localhost:8082/#/consent` and cannot do better: the redirect knows the
  host the browser used but not the port the admin UI is published on. It is the
  one step of the flow that no amount of `Host` derivation fixes, and the
  easiest to miss because a browser follows it rather than a client.

Both are one edit each and both fail the same way — a step of the OAuth flow
that lands on the operator's own machine.

### 0.5.5 — an MCP client can actually connect, and the admin UI is an image you can deploy

**Nothing to do.** No migration, no new variable, no changed default. Everything
below is a defect fixed in place; upgrade the images and the client that could
not connect will.

**The MCP handshake offered a revision no client speaks.** `initialize`
answered with the newest revision this server knows — `2026-07-28` — whenever
the client proposed anything not on its list, and `2025-11-25` was not on that
list. `2025-11-25` is the newest revision the MCP SDK knows, so it is what every
shipping client proposes: each one was handed `2026-07-28`, found it absent from
its own `SUPPORTED_PROTOCOL_VERSIONS`, and failed with
`Server's protocol version is not supported: 2026-07-28`.

Two things were wrong and both are fixed. `2025-11-25` is in the supported list,
so the common case is now an echo rather than a counter-offer. And a
counter-offer is now always a **legacy** revision: anything arriving on
`initialize` is a legacy client by definition, and the specification's own
compatibility matrix says that generation has no fall-forward mechanism — it
speaks what it is told or it fails. Offering it the newest revision was offering
something it could not take.

The STDIO transport had the same defect one step further along: it answered the
newest revision unconditionally, without reading the proposal at all.

**`server/discover` is served, on both transports.** It is a MUST in
`2026-07-28` and the modern era's opening move — a client that sends no
`initialize` learns the version list and the capabilities from it instead. On
stdio it is also the probe a dual-era client uses to tell the two eras apart, so
a server without it reads as legacy.

**A path the MCP transport does not serve now answers HTTP, not JSON-RPC.** A
client with no token reads the protected-resource document; if it finds no
authorization server named there it falls back to treating the MCP origin as
one and posts a registration request to `/register`. That got a JSON-RPC
envelope, which is not an RFC 6749 error, and the client surfaced
`HTTP 404: Invalid OAuth error response: ZodError: …` — a parser complaint in
place of an explanation. Those paths now answer `{ error, error_description }`,
and the description names where the authorization server actually is.

**`/oauth/authorize` sent the browser to a page with no way to approve
anything.** `NACRE_OAUTH_CONSENT_URL` ends in `#/consent` — the admin UI is
hash-routed, so that fragment *is* the route — and the handler assigned the
fragment rather than appending to it. The browser arrived at
`#response_type=code&…`, the router saw no route, and the person got the default
view with the whole authorization request intact in the URL. The consent
screen's own parser reads `#/consent?…`; the two halves were written to
different assumptions and nothing put them side by side until the flow was run
end to end with a real client.

**`serverInfo.version` reported `0.0.0`.** Both transports carried the field,
threaded it through an option, and neither entry point ever passed a value.

**A third image: `ghcr.io/nacre-work/nacre-web`.** `docker/Dockerfile` has had a
`web` stage — nginx serving the built admin bundle and proxying `/v1` to the API
— since the Compose stack grew a front door. Compose built it locally; the
release workflow built the file with no `target`, so it pushed the node runtime
and nothing else, and the image never existed.

That is why the Helm chart did not deploy the console. The reason recorded in
the chart's README was that a deployment might reasonably front it differently —
true of the API too, which the chart does deploy. An omission wearing a
rationale.

**Nothing to do for a Compose deployment**, which builds the stage locally and
always did.

**For Helm**: the chart deploys it now, `web.enabled` defaults to true, and the
ingress routes `/` at the console rather than at the API — the console proxies
`/v1` and `/.well-known` onward, which is what makes the browser's requests
same-origin. With `web.enabled=false` the ingress routes `/` at the API exactly
as before, so a deployment that serves the bundle itself is unaffected.

**The nginx config became a template, and that is the part to know if you had
copied it.** It hardcoded `proxy_pass http://api:8080` — a Compose service name
— and `listen 80`, which a container that does not run as root cannot bind.
Neither survives leaving Compose. It now reads `NACRE_API_UPSTREAM` and
`NGINX_PORT`, both defaulted in the image to the Compose shape, and
`NGINX_ENVSUBST_FILTER` is set so the entrypoint substitutes only those two —
without it, nginx's own `$host`, `$scheme` and `$uri` would render as empty
strings.

### 0.5.4 — a connection you can see, and end

**Migration 0024.** It adds `oauth_consents`, `oauth_refresh_tokens` and a
nullable `consent_id` on `oauth_authorizations`. Nothing is dropped and nothing
is rewritten, so 0.5.3 runs unchanged against the upgraded database.

0.5.3 built the OAuth flow and stopped one step short. It recorded an
authorization *code* — ninety seconds long, consumed on exchange — and nothing
that outlived it. So after an application connected there was no record it had,
nothing could list what was connected, and **the token could not be taken
back**: it is a JWT verified locally against a key, valid until it expires, and
nothing consults a table.

Now a connection is a row, the token endpoint issues a **refresh token** against
it, and ending the connection deletes that token.

**What "ended" means, exactly.** The application cannot renew, immediately. An
access token it already holds keeps working until it expires — at most
`NACRE_ACCESS_TOKEN_TTL`, fifteen minutes by default. The API reports that
number in the response and the admin screen shows it, because a screen that said
"ended" without it would be overstating what happened. To stop an agent *now*,
revoke the agent; that is a different and larger act, and it is on the Service
accounts screen.

The alternative was a denylist of live tokens consulted on every request, which
would undo local verification to reverse something that happens rarely. That
trade is stated here rather than left implicit.

**Clients that connected under 0.5.3 get no refresh token**, because their
authorization rows carry no connection. They keep working until their access
token expires and then have to be approved again — once. Nothing to do about it
and nothing lost.

**`Connections` is a new screen** and is not administrative: approving a
connection is the same permission as issuing the grant that makes the agent
worth anything, so ending one is too. A member sees the ones they approved; an
`org_admin` sees the organization's, because an agent belongs to the
organization and somebody has to be able to end a connection whose approver has
left.

### 0.5.3 — an MCP client can connect, and consent names an agent

**Migration 0023, and it is the first schema change since 0.5.0.** It adds
`service_accounts.created_by`, two tables for the authorization server, and a
unique constraint on `service_accounts (id, org_id)` so a cross-tenant foreign
key can reference it. Nothing is dropped and nothing is rewritten, so 0.5.2 runs
unchanged against the upgraded database and rolling back is safe.

One thing to know before you run it: **`created_by` references `users(id)`, so
whoever creates a service account must be a real user row.** In a deployment
that is always true — the id comes from a token's subject. It is worth stating
because a fixture or a script that fabricates a principal id will now be refused
by the database rather than quietly writing a row nobody owns.

**No standard MCP client had ever connected over Streamable HTTP**, and two
defects on the first POST are why. There was no `initialize` — the dispatcher
knew `tools/list` and `tools/call` and nothing else — and the required-header
check demanded `MCP-Protocol-Version` on a request that cannot carry one,
because that request is what negotiates the version. Both are fixed; see
[mcp-conformance.md](./mcp-conformance.md) for the full reading against the
2026-07-28 binding.

**The mirrored headers are no longer demanded, only compared.** If you have a
client that was sending them, nothing changes. If you have an intermediary that
*strips* them, requests now succeed where they used to fail with `-32020`.

**There is an authorization server.** A client discovers it, registers, and
completes the authorization code flow with PKCE — and the token it gets acts as
whatever the person chose: as **them**, reaching exactly what they reach and
recomputed on every request, or as an **agent** with its own grants.
`/oauth/consent` is the only part inside the authenticated surface, because that
is where a signed-in person makes that choice.

Two consequences for an existing deployment:

- **`authorization_servers` in the RFC 9728 document now names your API**, where
  before it was absent. If you had already set `NACRE_OAUTH_AUTHORIZATION_SERVER`
  to your own identity provider, that still wins and nothing changes for you.
- **`NACRE_OAUTH_CONSENT_URL`** defaults to `/#/consent` on
  `NACRE_CANONICAL_URL`, which is right wherever an ingress serves the admin
  bundle on the API's origin. Set it if your admin UI is somewhere else — the
  Compose stack publishes it on its own port and sets this for you.

**`GET /v1/me`** is new and needs nothing from an operator. The admin UI uses it
to stop offering administrative screens to a member: there was no way to ask who
the caller was, so it drew everything and a member pressing a button got the
`404` invariant 4 requires, which reads as a broken application.

**The copy buttons in the admin UI work on a plain-HTTP origin now.**
`navigator.clipboard` exists only in a secure context, so every one of them was
dead at `http://10.8.0.1:8082` and fine at `localhost`.

### 0.5.2 — arm64, and an endpoint that keeps its path

Fixes and packaging. No schema change, no new required configuration, and 0.5.1
runs unchanged against this database — so rolling back is safe.

**The images are built for linux/arm64 as well as linux/amd64.** Every tag up to
and including 0.5.1 carried one architecture, checked against the registry
rather than inferred: `ghcr.io/nacre-work/nacre:0.5.1` and `-parser:0.5.1` are
`linux/amd64` and nothing else. Anything that *pulls* one on arm64 ran it
emulated — a Helm deployment, whose chart names those tags in its defaults; a
`docker pull`; an arm64 node or CI runner. That is a slow container rather than
an error, so nothing reported it.

**Compose is not affected and never was.** No service in `docker-compose.yml`
has an `image:` key: all six build from the Dockerfiles into locally tagged
images, and a local build is a build for the machine doing it. `docker compose
up` on an Apple Silicon Mac has always produced arm64. Saying otherwise is a
correction to the first version of these notes.

Nothing to do beyond moving the tag, and only where a tag is what you run. A pod
already running 0.5.1 on arm64 keeps the emulated image until it pulls the new
one; `image.tag` (or `:latest`) forward is the whole action, and the improvement
is latency rather than behaviour.

If you pin digests, note that a multi-architecture tag's digest is an index and
not an image — pin the index digest and the node resolves its own architecture
from it.

**A path on a model endpoint is no longer discarded.** The embedder and reranker
calls built their route with `new URL('/embeddings', endpoint)`, which is
origin-relative, so everything after the host was thrown away:
`https://api.openai.com/v1` called `https://api.openai.com/embeddings` and got a
404 that named no cause. The route resolves under the configured path now.

**Check this before upgrading if you worked around it**, because the workaround
becomes the bug. A deployment that stripped the `/v1` to make the old code reach
the right route — configuring `https://api.openai.com` and relying on the append
— now calls `https://api.openai.com/embeddings` for real, and gets the 404 it
was avoiding. Put the path back:

```sql
SELECT id, name, endpoint FROM embedding_providers;
```

An endpoint with no path that worked before still works: `http://embedder:80`
resolves to `/embeddings` exactly as it did, which is why the `full` and
`airgapped` profiles are unaffected and why this went unnoticed.

`NACRE_DEFAULT_EMBEDDING_ENDPOINT` seeds `embedding_providers` at `init` and is
not read again, so for an installation past its first run the row is what
matters and the variable is not.

**[apple-silicon.md](./apple-silicon.md)** is new, with
`docker-compose.apple-silicon.yml` beside it. The one part of the stack that is
still not arm64 is the embedder and reranker image — Text Embeddings Inference
publishes no arm64 build — so `full` and `airgapped` run those two emulated on
that architecture, and the page has the arrangement that avoids it.

### 0.5.1 — what a real client and a real operator ran into

Fixes only. No schema change, no new required configuration, and 0.5.0 runs
unchanged against this database — so rolling back is safe.

**The MCP transport was not reachable by a real client.** Four things, all found
by pointing one at it:

- `Mcp-Name` was required on every request. The specification requires it only
  on `tools/call`, `resources/read` and `prompts/get` — so `tools/list` was
  refused, and no client can list tools any other way.
- A missing or wrong header answered JSON-RPC `-32600` instead of `-32020`
  (`HeaderMismatch`). A client reads that code to decide whether it is talking
  to a modern server; the wrong one sends it into a fallback this transport does
  not speak.
- The mirrored headers were demanded and never compared with the body — which
  is the entire reason they exist, and is a stated security property.
- `GET` and `DELETE` on the endpoint answered `404`; the specification says
  `405`, and `404` is another signal that sends a client to the deprecated
  transport.

**`Origin` is now validated**, which is a MUST and was absent. A present origin
outside `NACRE_MCP_ALLOWED_ORIGINS` is `403`; an absent one is allowed, because
an agent sends none and the attack — DNS rebinding — is by definition a browser.
**The default list is empty**, so a browser that talks to this transport
directly stops working until you name its origin. Nothing that sends no `Origin`
is affected.

**`NACRE_MCP_CANONICAL_URL`**, for a deployment that publishes the API and MCP
on different origins. The discovery document names one resource identifier and
RFC 9728 has the client check it against the URL it reached — so a client
pointed at the MCP port was told the resource was the API's and refused before
sending a request. That was the Compose default, and Compose now sets this. It
moves the discovery document only; `NACRE_JWT_ISSUER` and `NACRE_JWT_AUDIENCE`
decide what a token is checked against and must stay identical on both
processes.

**A grant now names two things that both have to exist.** Issuance checked the
scope and not the principal, so a grant could name any uuid as its principal — a
row that permits nothing and never can. `principal_type` and `principal_id` are
two fields, and choosing `user` while pasting a service account's id inserted
cleanly and did nothing. A revoked service account is refused too; a disabled
user is not, because disabling is reversible.

Nothing to do for either. If a grant in `GET /v1/grants` names a principal you
cannot look up, it was already inert — this stops more being written.

**The API answers `404` on paths it does not serve**, instead of demanding a
credential first. `/register` and the OAuth discovery documents an MCP client
probes for are not routes here; `401` said they were.

### 0.5.0 — onboarding a team, and a readiness probe that means it

**Nothing removed and nothing renamed**, so rolling the code back to 0.4.x is
safe: both migrations here are additive, and 0.4.x runs unchanged against this
schema. No new environment variables.

**`/v1/ready` now reports the schema.** A pod on a database this build's
migrations have not reached answers `503` rather than reporting ready and
failing per request. Nothing to do — but if a readiness probe starts failing
right after an upgrade with every dependency healthy, this is what it is telling
you, and `migrate` is the answer.

Migration `0022` grants the application role `SELECT` on `schema_migrations`,
which is what makes that check possible: the ledger is created by the migrator
and `nacre_app` held no privilege on it at all. Read-only, and it is not tenant
data.

Migration `0021` adds `created_at` to `groups` and `group_members`. It
**rewrites both tables** — `now()` is volatile, so the column is not a
metadata-only add — under an `ACCESS EXCLUSIVE` lock bounded by the 10 s
`lock_timeout`. On a large directory sync that is the one migration so far worth
scheduling rather than running at any moment.

Additive for old code. `/v1/users`, `/v1/groups` and `DELETE /v1/layers/{id}`
are new endpoints; nothing existing changes shape.

The `full` Compose profile gains a `minio-init` one-shot that creates the
bucket. api and worker depend on it with `required: false`, so the other
profiles are unaffected.

### 0.4.0 — binary ingest

- **New parser dependency, and the pin is a security decision.** `pypdf` is
  pinned exactly, at a version chosen for its DoS fixes, because it runs
  attacker-supplied bytes. A deployment building the sidecar itself must take
  the pin rather than a range.
- **A PDF upload requires object storage.** With `NACRE_S3_*` unset the API
  refuses a binary upload on the request, naming the variables — so `s3.enabled`
  stopped being only a question of how much you store. Text-only deployments are
  unaffected and remain the default.
- Migration `0020` adds `documents.content_type` with a default. Additive.
- No new environment variables.

### 0.3.0 — breaking

The one release so far that removes things.

- **The ACL tag cache is gone.** Migration `0016` drops
  `documents.acl_version` and `documents.acl_tagged_at`. Code from 0.2.x reads
  and writes those columns, so **0.2.x cannot run against a 0.3.0 schema** —
  this is the upgrade to take a backup before.
- **Variables removed**: `NACRE_ACL_PROPAGATION_SLA` and
  `NACRE_ACL_TAG_HASH_BYTES`. The `nacre_acl_propagation_lag_seconds` metric and
  its alert are gone with them; the replacement alert watches
  `nacre_tombstones_pending_total`.
- **Variables added**: `NACRE_MODULES`, `NACRE_REINDEX_MIN_RECALL`.
- `NACRE_S3_*` moved to commented-out in `.env.example` — setting
  `NACRE_S3_ENDPOINT` is what turns object storage on.
- Migration `0017` rewrites any `users.role = 'workspace_admin'` to `member` and
  narrows the CHECK. `0018` deletes duplicate `group_members` rows before
  replacing the unique constraint. `0019` adds `RESTRICTIVE` write policies on
  `embedding_providers`. All three refuse writes that the previous version
  allowed.
- **The `BYPASSRLS` requirement shipped here**, with the up-front refusal. This
  is the change most likely to stop an existing upgrade job that had been
  working — see [the role](#the-role-and-why-a-wrong-one-only-bites-at-upgrade-time).
- The `web` front door (nginx serving the admin UI and proxying `/v1`) was added
  to Compose.

### 0.2.0 — object storage wired

- **New variable**: `NACRE_COLLECTION_RETENTION_DAYS` (default 7).
- **`NACRE_S3_*` reaches configuration validation for the first time.** The
  `minio` service had existed in the `full` profile since 0.1.0 and was talking
  to nobody. From here a wrong endpoint or a missing credential is a **startup
  refusal**, and the four values are validated as a group — all four or none. A
  deployment that had them set to something approximate finds out at boot.
- Migration `0014` adds `retired_collections`. Additive.
- Backups gained a second part: with object storage on, Postgres alone no longer
  restores a working deployment.

### 0.1.0

First release.
