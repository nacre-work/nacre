# REST API

Base path `/v1`. The organization comes from the token — never from a request
body, a path, or a header.

## Endpoints

Implemented:

```
POST   /v1/documents                 ingest (json or multipart/form-data; text — see below)
POST   /v1/uploads                   mint an upload ticket (write on the layer)
POST   /v1/uploads/{ticket}          redeem it with the file as the body (no credential; see below)
GET    /v1/documents/{id}
PATCH  /v1/documents/{id}            metadata only; no re-embed
DELETE /v1/documents/{id}            tombstone
POST   /v1/documents/{id}/retry      requeue a failed document, without its bytes
POST   /v1/search
GET    /v1/workspaces    POST /v1/workspaces
GET    /v1/layers        POST /v1/layers        PATCH /v1/layers/{id}
DELETE /v1/layers/{id}            tombstone, and every document in it
GET    /v1/layers/{id}/reindex             POST /v1/layers/{id}/reindex
GET    /v1/layers/{id}/reference-queries   PUT  /v1/layers/{id}/reference-queries
GET    /v1/embedding-providers   POST /v1/embedding-providers
DELETE /v1/embedding-providers/{id}          org_admin; off where the switch is
GET    /v1/grants        POST /v1/grants        DELETE /v1/grants/{id}
GET    /v1/users         POST /v1/users         PATCH /v1/users/{id}
DELETE /v1/users/{id}                             tombstone: disabled, row kept
POST   /v1/users/{id}/password                    a new one, shown once
GET    /v1/groups        POST /v1/groups        DELETE /v1/groups/{id}
PATCH  /v1/groups/{id}                            link to a directory's id
GET    /v1/groups/{id}/members     POST /v1/groups/{id}/members
DELETE /v1/groups/{id}/members/{type}/{memberId}
GET    /v1/service-accounts  POST  /v1/service-accounts  DELETE /v1/service-accounts/{id}
GET    /v1/jobs/{id}
GET    /v1/health        GET /v1/ready           GET /metrics
GET    /.well-known/oauth-protected-resource        RFC 9728, unauthenticated
GET    /.well-known/jwks.json                        RFC 7517; 404 unless signing is asymmetric
POST   /v1/auth/login    /v1/auth/refresh        /v1/auth/logout
```

Everything the contract describes is implemented, with one limit that is a
property of the product rather than of the handler: an uploaded file must be
UTF-8 text or one of the binary formats in the table — PDF, the Office and
OpenDocument formats, EPUB, RTF — and any other binary format is refused at
the edge. The section on multipart below says what a binary upload requires
and why the line
is drawn there.

## Errors — RFC 9457 (`application/problem+json`)

```jsonc
{
  "type":   "https://nacre.work/errors/layer-not-found",
  "title":  "Layer not found",
  "status": 404,
  "detail": "Layer contracts does not exist or is not accessible",
  "instance": "/v1/search",
  "request_id": "01JQ8…"
}
```

- `detail` never reveals the existence of an inaccessible object. **No
  permission and no such object produce the same response**, down to the
  wording. That is invariant 4; a different message is the leak.
- No stack traces, no internal service names.
- `request_id` is always present and matches the field in the audit log.

| Code | When |
|---|---|
| 400 | schema violation |
| 401 | missing or expired token |
| 403 | authenticated, and the operation is explicitly forbidden on a **visible** object |
| 404 | the object is absent **or invisible** |
| 409 | version conflict |
| 413 | document over the size limit |
| 422 | document could not be parsed |
| 429 | rate limited |
| 503 | indexing unavailable; or a password operation shed under load, see below |

The 403/404 split is the whole point: 403 says "this exists and you may not
touch it", so it may only be used where the caller can already see the object.

## Signing in

```
POST /v1/auth/login     {email, password, organization?}  → {access_token, token_type, expires_in, refresh_token}
POST /v1/auth/refresh   {refresh_token}                   → the same shape
POST /v1/auth/logout    {refresh_token}                   → 204
```

Email and password. SSO is a commercial module; this is the one every
self-hoster gets. `init` creates the first administrator and prints a generated
password once.

**`organization` is a lookup key, not a claim.** Invariant 1 governs
authenticated requests, and login is the request that has no token yet — so the
body may name an organization to disambiguate the address, but what goes into
the issued token is the `org_id` on the row that authenticated, never the
string the caller sent. Naming one organization while holding an account in
another is a refusal, not a token for either. It may be omitted on a
single-organization installation; omitted, the address must match exactly one
user, and zero or several are the same refusal.

**Every failure is one `401` with one message**, in the same time: unknown
address, wrong password, wrong organization, disabled account, and an account
with no password set. An early return on "no such user" would make the response
time say which addresses have accounts.

Sign-in is rate limited **twice**, and it has to be. Per email address
(`NACRE_RATE_LOGIN_PER_15MIN`, default 10) — there is no organization yet, and
what that defends is one account's password. And per client
(`NACRE_RATE_LOGIN_SOURCE_PER_15MIN`, default 60), because the address limit
does nothing about the attack that is actually run: one password against ten
thousand addresses never repeats a key and never meets it. See
[config.md](./config.md) for `NACRE_TRUST_PROXY`, which is how the client is
identified and why neither default is safe.

Separately, this endpoint can answer **`503` with `Retry-After`** — not `401`.
The number of passwords being verified at once is bounded inside the process,
because scrypt runs on libuv's thread pool and that pool is shared with DNS and
file I/O; unbounded, a login flood stops the rest of the API on a name lookup.
Past the bound nothing was decided about the credentials presented, and
answering "not valid" to a request that was never checked is a lie the client
will act on. It is not an oracle: it depends on how loaded the process is and
not at all on whether the account exists.

**So can every other operation that hashes**, and the list is short and worth
having: `POST /v1/users`, which generates a password;
`POST /v1/users/{id}/password`; `POST /v1/auth/password-reset/confirm`; and
`POST /v1/me/password`. Each answers `503` with `Retry-After` rather than `500`
— a client reports a `500` as a broken server and an operator investigates it as
a bug, at the moment the process is merely loaded. There is one wording for all
five.

### Changing your own password

```
POST /v1/me/password  {current_password, new_password}  → the token pair
```

The person themselves, having produced the current one.
`POST /v1/users/{id}/password` beside it is the other thing — an administrator
issuing a *generated* password to a colleague who lost theirs — and this needs
no administrator at all, which on a single-administrator installation is the
point. Recovery closed the case where a password is forgotten; this closes the
ordinary one, where it is merely known to somebody else.

**The current password is the only proof this takes.** A session is not enough:
changing the password is the first thing somebody with a stolen session does,
and it is what locks the owner out. A second factor is deliberately *not* asked
for — it bounds sign-in, and demanding a code would mean somebody whose phone is
lost cannot change a password they know is compromised.

**Every other session ends, and this one is replaced.** All refresh tokens for
the account are revoked, including the caller's — an access token does not say
which refresh token issued it — so the new pair comes back in the response and
the client must adopt it. A `204` would sign a person out of the browser they
changed their password in, fifteen minutes later, which reads as the change
having broken something.

A wrong current password is **`403`**, not `401`. On an authenticated route a
`401` means "your session is over" and every client here renews on it and
replays, so a `401` would spend a refresh token and reach the person as two
failures for something retyping fixes. Not `404` either: they are looking
straight at their own account, so there is nothing invisible for invariant 4 to
protect.

`404` for a service account, which has no password and is rotated by minting
another, and for a delegation, which was not approved to change how somebody
signs in.

### A second factor

```
POST   /v1/auth/second-factor          {challenge, code|assertion} → the token pair
POST   /v1/auth/second-factor/webauthn {challenge}                 → assertion options
GET    /v1/me/second-factor                                        → what is enrolled
POST   /v1/me/second-factor            {label?}                    → a TOTP secret, once
POST   /v1/me/second-factor/{id}/confirm       {code}              → recovery codes, once
POST   /v1/me/second-factor/webauthn                               → creation options
POST   /v1/me/second-factor/webauthn/finish    {challenge, …}      → recovery codes, once
POST   /v1/me/second-factor/webauthn/assert                        → assertion options
DELETE /v1/me/second-factor/{id}       {code|assertion}            → 204

# Both enrolment starts take {code|assertion} from a factor already enrolled,
# and require it when there is one.
```

**Two kinds, and which are offered is answered rather than assumed.** `GET
/v1/auth/methods` carries `second_factor_kinds` before anybody has signed in,
and the listing above carries `kinds` for somebody who has. A screen that drew
a control this installation refuses would be the defect this API keeps closing.

**TOTP** — the six digits an authenticator shows — is offered only where the
installation set `NACRE_2FA_KEY`. A shared secret has to be kept, so it has to
be sealed, and there is deliberately no mode that stores one in the clear.

**WebAuthn** needs no key at all: it stores a public key and no secret, so a
database dump hands over nothing that can produce an assertion. Its relying
party is `NACRE_CANONICAL_URL`'s hostname and the origins it accepts are that
URL's origin plus `NACRE_API_ALLOWED_ORIGINS`. It is what an installation with
no `NACRE_2FA_KEY` offers, which is most of them — and it is the kind whose
signature covers the origin, so an assertion produced for a page pretending to
be this one does not verify here.

Each is two calls, because a ceremony is two: the challenge has to exist in the
database before the browser is asked for anything, or the signature would be
over a number the client chose. There is no confirm step on the WebAuthn side —
producing the attestation *is* the proof the credential arrived.

**Removing one takes a current proof of either kind**, because the account
decides what it can produce and not the factor being removed. Sending both a
`code` and an `assertion` is a `400` rather than a precedence.

**A second factor decides whether a session starts. It grants nothing.** The
permitted set is still computed per request from `grants`, and a token minted
after a correct code or a verified assertion reaches exactly what the same token
reaches without one.

Where an account has one, `POST /v1/auth/login` answers `200` with
`{second_factor_required: true, challenge, expires_in}` instead of tokens —
nothing was refused, the caller is being asked for the rest. The challenge is
signed for an audience that is **not** the API's, so it is refused everywhere an
access token is accepted; one that could be presented as a bearer token would be
a way past the factor it exists to demand. The role and the account's state are
re-read when the session is issued rather than trusted from it: five minutes is
long enough to be disabled.

**An account more than one person holds has none of this.** `POST /v1/users`
takes `shared`, and such an account has no `/v1/me` credential surface at all:
no second factor, no password change, no reset link — every one answers `404`,
the same as a service account and a delegation there. There is no "the person"
for a factor to belong to, and the first holder to enrol one would lock out
every other holder permanently, since an administrator deliberately cannot
remove somebody's second factor. An administrator still sets its password
through `POST /v1/users/{id}/password`, which is how a published credential is
rotated. `GET /v1/me` reports it as `holds_own_credentials`, so a screen can
leave the controls off rather than drawing ones that fail, and `GET /v1/users`
carries `shared` on every row — it cannot be changed after creation, so an
administrator who set it has no other way to see it again.

`GET /v1/me` also reports **`administers`**, which is the same predicate every
administrative handler gates on rather than a second copy of it. It is `true`
for an `org_admin` whose token is not a delegation restricted below `admin`, and
**`false` for a `platform_admin`** — that role administers the installation, and
an endpoint scoped to one organization refuses it in both directions. Working it
out from `role` instead is what offered a platform administrator three screens
that all answer `404`.

**A module may require one, and the core answers a third way when it does.**
`registerSignInGate` is the extension point — see
[extensions.md](./extensions.md) — and the open core registers none, so nothing
below happens on a deployment running no commercial module.

Where a gate demands enrolment, every endpoint that mints a session answers
`200` with `{second_factor_enrolment_required: true, challenge, expires_in,
reason}`: `POST /v1/auth/login`, `POST /v1/auth/second-factor`,
`POST /v1/auth/refresh` and `POST /v1/me/password`. That is four endpoints
because a gate runs where a session is minted, and a renewal is gated
deliberately — otherwise a policy turned on while people are signed in does
nothing for any of them for as long as they keep renewing. On the password
change the password **is** changed regardless; the statement commits before the
session is minted.

That challenge is a third kind of token and reaches exactly four routes:
`POST /v1/me/second-factor`, `POST /v1/me/second-factor/webauthn`,
`POST /v1/me/second-factor/webauthn/finish` and
`POST /v1/me/second-factor/{id}/confirm`. Not the listing and not the removal —
taking a factor off under a mandate to add one is what somebody holding a stolen
password would do. Confirming through it answers with the recovery codes **and**
a session, since it is the end of a sign-in as well as of an enrolment.

Where a gate refuses outright the answer is `403` with its reason. Not `401`:
the credential was correct, and every client here renews on a `401` and replays,
so a policy refusal spelled that way would spend a refresh token and arrive as
two failures.

**A challenge is single-use, in both ceremonies**, spent by the statement that
finds it. An assertion captured on the wire is otherwise replayable for as long
as its challenge is, and nothing else in the ceremony stops that. A challenge
issued for an enrolment cannot be spent on a sign-in: the first is asked for by
somebody already signed in, and one pool would let a session mint the input to a
ceremony it is not in.

**A code is single-use.** The step it belonged to is stored, and a code at or
before it is refused however correct it is — otherwise a code is good for the
whole window it was shown in, which is a second use for anybody who reads it
over a shoulder or relays it through a phishing page. The visible consequence is
that somebody who enrols and immediately signs in waits for the next code.

**The brute-force bound is in Postgres, not in Redis.** The rate limiter fails
*open* by design — it is not an authorization control and a cache restart must
not be an outage — and this one is: six digits is a million, and a limiter that
forgets is a limiter an attacker waits out. Five wrong codes lock the factor for
fifteen minutes. `/v1/auth/second-factor` also meets the per-client sign-in
bucket, because otherwise the limit is a limit on passwords rather than on
sessions.

**Recovery codes are minted at enrolment and printed once.** Ten of them, spent
one at a time, and they work while a factor is locked — somebody who has lost
their phone cannot ask for them later, so they are issued at the one moment the
product has their attention. A second enrolment does not reissue them; new codes
would invalidate the set already written down. Removing the last factor deletes
them, because a set of long-lived credentials behind an account with no second
factor is nobody's intention.

**Under `/v1/me` and never `/v1/users/{id}`.** An administrator resets a
password; a second factor is a thing the *person* holds, and one an
administrator could enrol or remove would be a thing the account's administrator
holds instead. Removing one takes a current code in the body for the same
reason: taking the factor off is the first thing somebody with a stolen session
does. A service account and a delegation are refused — a key has nobody to carry
an authenticator, and a third party acting for somebody must not be able to
change how that somebody signs in.

### Recovering a password

```
GET  /v1/auth/methods                        → {password_reset}
POST /v1/auth/password-reset          {email}            → 204
POST /v1/auth/password-reset/confirm  {token, password}  → 204
```

`POST /v1/users/{id}/password` is an **administrator** setting somebody else's.
This is the person who forgot theirs — and on a single-administrator
installation, which the open core mostly is, the administrator who forgot theirs
had no route that did not go through the database.

Offered only where the installation configured `NACRE_SMTP_URL` and
`NACRE_MAIL_FROM`. Without them the two routes are not mounted and
`GET /v1/auth/methods` reports `password_reset: false`, so a sign-in screen
leaves the link off rather than showing a control that answers `404`.

**`204` whatever happened.** An address with no account, an address in two
organizations, a disabled account, a rate limit already met and a relay that
refused all answer the same — anything else makes this the account-enumeration
oracle the sign-in path is careful not to be, and this one needs no credential.

**The token carries its organization**, shaped `<org_id>.<secret>`. Redemption
therefore knows the tenant before it reads anything, so the table is read
through `withOrg` like every other and the one path a stranger can reach
unauthenticated opens no cross-tenant lookup. Migration 0008 says `users` gets
no `authenticating` policy "as a decision rather than an omission"; this keeps
that decision. The organization id is not a secret from the person holding the
link — it is in their own `/v1/me` — and the half beside it is.

A link **works once and expires in an hour**, and asking again invalidates the
previous one: two live links is two things to steal for one account. The spend
is the statement that finds it, so two requests cannot both succeed.

Setting a password **ends every other session**. A reset is what somebody does
when they think their password is known, and leaving the refresh tokens alive
would leave whoever knows it signed in.

**A reset does not touch a second factor.** If it did, an email account would be
a way around one, which is the thing a second factor exists to not be.

A password is at least 12 characters and there is no other rule. A requirement
for a digit and a symbol produces `Password1!` and a person who writes it down;
length is the only one that reliably buys entropy. That refusal is a `400` with
the number in it — the one thing these endpoints explain, because it is about
what the caller sent rather than about what exists.

Two more messages go out where a sender is configured, and both are notices
rather than confirmations: a password changed through a recovery link, and a
second factor added or removed. The person who receives one and did not do it is
the one who needs to know.

Every message is `multipart/alternative` — the same words as plain text and in
the brand's own palette — and both parts are rendered from one description, so
neither can say something the other does not. A message that asks for an action
shows the link **as its own URL** beside the button, so a reader who has been
taught to look at a link before pressing it can. `packages/api/src/messages.ts`
is all of them in one file, which is where to read what this installation says
to somebody without reading the handler around it.

### The access log is readable

`GET /v1/audit`, newest first, cursor-paged, as JSON, JSONL or CSV by content
negotiation. Filters `from`, `to`, `actor_id`, `action` and `result` are all
applied and a malformed one is a `400`.

`org_admin` sees its organization's log in full. `platform_admin` sees
administrative actions and never the record of who read what — rule 2 applied
to the journal, and not a parameter the caller can drop. A `member` gets `404`.
Reading it is recorded as `audit.read`. Full rules in [audit.md](./audit.md).

### Search parameters

`layers`, `filters` and `include_content` were declared in the contract from the
beginning and read by nothing. Now:

| Parameter | |
|---|---|
| `layers` | Layer slugs. **Narrowing only** — a `must` on `layer_id` inside the index traversal, on top of the permission constraint, so it can never reach a layer a grant does not. Naming a layer you cannot read returns nothing from it and is indistinguishable from naming one that does not exist. Empty or absent means every readable layer. At most 64. |
| `include_content` | `false` omits `text` from every hit, leaving ids and scores. Applied after reranking, because a reranker scores the query against the text. |
| `filters` | Document metadata, key to value. Equality; a list means any of those. **Narrowing only** — each entry is a `must` beside the permission constraint inside the traversal, so it can only remove results the caller could already see. Keys live under a reserved payload namespace, so `filters: {"deleted": false}` narrows on a metadata value named `deleted` and cannot reach the tombstone flag. No negation, no ranges, no disjunction across keys. |

A metadata key named `org_id` is refused with `403` on both ends, by the guard
that scans a request for a tenant override at any depth. That guard predates
metadata and fires on `filters.org_id` and `metadata.org_id` alike, which is the
right answer: invariant 1 says the organization comes from the token and never
from a body, and a caller who sends one anywhere should be told so rather than
having it quietly reinterpreted as a tag.

Document metadata is supplied on `POST /v1/documents` under `metadata`, which
was in the contract with no caveat and dropped by the handler until `filters`
needed it. Keys are lower case letters, digits and underscores — a key becomes a
payload field name, and Qdrant reads `.` as nested access. At most 32 keys, and
values are scalars or lists of them; a nested object is refused rather than
flattened, because flattening would invent a path syntax and a path is a way to
reach a field the caller did not name.

**Which path you use to change a tag decides what it costs.**
`POST /v1/documents` re-parses, re-chunks and re-embeds, because that is what
ingest does — the row and the payload would otherwise disagree and the document
would carry a tag it does not answer to. `PATCH /v1/documents/{id}` changes the
tags and nothing else: one `setPayload` over the document's points, the same
call a bulk retagging pass makes, and not a single embedding computed.

`PATCH` needs `write`, and rule 6 means that is not the same set as `read`. It
answers `204` and never the document, for exactly that reason: a caller who may
retag a document and not read it must not learn its title or its layer from a
successful call.

It is a replacement, not a merge. Sending `{"source":"notion"}` after
`{"source":"confluence","team":"legal"}` leaves one tag — merging would leave a
tag the caller removed still matching filters.

Narrowing is still a pre-filter, so invariant 2 is untouched: `top_k` comes back
full from the smaller permitted set rather than being cut down from the larger
one.

### Refresh tokens rotate, and reuse ends the session

Every refresh issues a new token and marks the old one used. A used token
presented again is **not** treated as a client retry: the legitimate holder has
already exchanged it, so a second presentation means two parties hold the same
token and one of them took it. Which one is unknowable, so the whole family
descended from that login is revoked and both sign in again.

A fresh login starts a new family, so signing out on one device leaves the
others alone. Disabling an account ends its sessions rather than only stopping
new ones. `logout` answers `204` whether or not the token was live — saying "no
such token" tells whoever holds a stolen one that it is no longer worth using.

Tokens are stored as a SHA-256 and never in the clear: a refresh token outlives
an access token by a month, so a database dump holding them would be a month of
sessions rather than a list of identifiers.

Passwords are hashed with scrypt at OWASP's minimum parameters, which are
carried in the stored record so the cost can be raised without invalidating
every password. Argon2id would be the first choice and needs a native
dependency, which is a thing every operator of a self-hosted security product
inherits; the encoding leaves room to move.

## Idempotency

- `POST /v1/documents` is idempotent on `(layer, external_id)` plus
  `content_hash`. A repeat with identical content returns `200` and the existing
  `document_id` without creating a version. It does **not** take an
  `Idempotency-Key`: the content hash is the stronger guarantee, because it
  survives a cache expiring.
- **A `url` source is the exception, and re-sending one is a refresh.** The
  request carries a reference rather than the bytes, so "identical content"
  is not knowable at the door: the API hashes the URL string and the worker
  replaces that with the hash of the text it fetched, which never match — so
  every re-send of the same URL re-fetches, re-parses and re-embeds. That is
  the only way to ask for a re-fetch, and the re-embedding is its cost;
  skipping the embedding when the fetched text turns out unchanged needs the
  payload-only metadata write recorded below as not built.
- Every other unsafe method accepts an `Idempotency-Key` header; the result is
  cached for 24 hours and replayed with `Idempotency-Replayed: true`.
- The key is scoped to the organization, **the principal**, the method, the path,
  and a hash of the body. The principal is in that list because two principals in
  one organization see different things — scoped to the tenant alone, either
  could replay the other's response, and a replay is sent before any handler runs.
  Only successful responses are stored: a cached failure makes a transient fault
  permanent for a day and denies the retry this exists to serve. The same key with a different body is `409`, not a replay — a caller who
  changed the payload and kept the key is not asking for the old answer. A
  second attempt while the first is still in flight is `409` for the same
  reason: there is no response to replay yet.
- **`POST /v1/search` is excluded.** It is safe to repeat by definition, so
  idempotency buys it nothing, and its response is made entirely of other
  people's documents — caching it would put chunk text in a store with a
  24-hour TTL and no access control of its own.
- **`POST /v1/service-accounts` is excluded**, and a key sent to it is ignored
  rather than honoured. Its response carries the account key itself, once; the
  key is stored hashed so that it cannot be recovered from the database or from
  a backup, and a copy in the cache would undo that for 24 hours. Retrying it is
  already safe without a cache — a duplicate name answers `409` rather than
  minting a second key.
- The cache is not an authorization control, and it fails **open**: if it is
  unreachable the request is processed normally and uncached.

## Pagination

Cursor-based, never offset. `?limit=50&cursor=…`, response
`{ items, next_cursor }`, `limit` capped at 200. `next_cursor` is `null` on the
last page.

Offset is forbidden: it breaks under concurrent inserts and it invites
enumeration. `?offset=` is **refused with `400`** rather than ignored — ignoring
it hands a client the first page over and over while they believe they are
paging.

The cursor is opaque. It is base64url of a sort key today, which anyone can
decode and which carries nothing that was not already in the response it came
from; it is not signed, because a forged cursor selects a different page of the
caller's own collection. Constructing one rather than passing back `next_cursor`
is a dependency on a format that is allowed to change, and a cursor this API did
not issue is `400`.

**A short page does not mean the end, and neither does an empty one.** Where a
collection is filtered per caller after the database has applied the cursor —
grants are, because who may see one is decided by walking the scope tree —
`next_cursor` is taken from the last row *fetched*, not the last one returned.
It is the only signal that more exist.

### A failed document goes back in the queue

The worker retries a **transient** failure by itself, and this endpoint is not
for those. An embedder that was restarting, a Qdrant that blinked, a parser that
timed out: the document goes back to `pending` with a `retry_after` a short way
out, up to `NACRE_INDEX_MAX_ATTEMPTS` times with the window doubling, and
nobody is asked to do anything. Before that it was recorded as permanently
failed on the first attempt, and a layer went on answering searches out of
whatever had indexed.

What is left is the class that will not come back on its own — a document too
long for the model, one the parser could not read, one refused by a quota, one
that used up its attempts. Each of those has a remedy somebody performs: a
bigger limit, a different model, a repaired sidecar. `POST
/v1/documents/{id}/retry` is how they say the remedy is in place.

```http
POST /v1/documents/8f3c…/retry
→ 204
```

Re-sending the document through `POST /v1/documents` requeues it too, and
always did. The difference is that this needs no bytes: the caller who most
wants to retry is the one whose integration read those bytes from a file that
has since moved, and the row still knows where its content is.

It needs `write` on the layer — the same permission as ingesting into it,
because that is what this is — and answers `204` with no body, because `write`
does not imply `read`. `attempts` is reset to zero: the count measures one run
against one deployment, and the deployment is what just changed.

A document that has **not** failed is `409`, not `404`. The caller may write it
and is looking straight at it, so `404` would send them hunting for something
on their own screen; the refusal is about the document's state and stops
applying the moment it fails. Absent, invisible, or not permitted is `404` in
one wording, as everywhere else.

### Deleting a layer

`DELETE /v1/layers/{id}` needs `admin` on the layer's **workspace** — the same
check `PATCH` makes, and never `write`. Deleting is the more dangerous of the
two, so it does not get the lower bar, and an ingest-only service account is
exactly the principal that holds `write` and must not be able to remove the
layer it writes into.

The answer is `204` once the layer stops resolving and its documents stop
matching a search, which is the same promise `DELETE /v1/documents/{id}` makes
and for the same reason: invariant 5 is about what a query returns, not about
what is still on disk. The index goes first — one `setPayload` over the whole
layer, so the cost does not grow with the number of documents — then the
document rows, then the layer. Reversing that order would leave a window where
the rows say deleted and the index still answers.

The cascade underneath is the collector's, on its own clock: the points, the
chunk rows and any object in the bucket. Nothing a caller sees waits for it,
and there is no undelete.

Grants naming the layer are removed with it. They would resolve to nothing
anyway, so no permission answer changes — what it avoids is `GET /v1/grants`
listing rows that point at a scope no reader can look up.

### Embedding providers

`GET`/`POST /v1/embedding-providers` and `DELETE /v1/embedding-providers/{id}`
are how an `org_admin` adds a second embedding model — a hosted vendor behind
the adapter, or their own embedder — and puts a layer's reindex onto it. The
model string an organization's providers carry is the routing key, so two
organizations can run two vendors with nothing new in the schema; the
installation default is a `NULL`-org row every tenant reads and none may
delete.

`POST` is a real widening and is guarded as one: the text of documents in a
layer on a provider is sent to that provider's `endpoint`, so the server
**refuses** an internal address that is not the installation's own embedder —
a public `https://` host, or an origin the operator already configured, and
nothing else. A refused endpoint comes back as a `400` naming the reason. The
guard lives in the server; a client does not repeat it.

`DELETE` removes one this organization added. The installation default is
invisible to it (`404` — a tenant may read it, not delete it), and a provider a
layer still uses is `409`, not `404`: `layers.provider_id` references it with no
cascade, and the honest answer is to move those layers onto another model — the
reindex on the Layers screen — first. `204` otherwise.

The whole surface answers `404` where `NACRE_EMBED_TENANT_PROVIDERS=false` — the
managed-platform state, where an `org_admin` is a customer and embedding is a
service the platform provides rather than a knob a tenant turns. `GET /v1/me`
reports `manages_embedders` (that switch **and** the role) so a console can
leave the screen off exactly where the route would answer `404`, rather than
drawing one that fails.

### Users and groups

Every path under `/v1/users` and `/v1/groups` needs `org_admin`, and anyone
else gets `404` — the same answer an unknown path gets, because whether this
organization keeps a user directory is not something a member is told.

Not "admin on a scope", which is the check layers and workspaces take. A user
is a principal *in the organization* rather than an object inside a workspace,
so there is nothing to check `admin` against, and someone holding `admin` on
one layer must not be able to mint a principal any more than they can mint a
service account key.

**A password is generated, never accepted.** `POST /v1/users` returns one and
`POST /v1/users/{id}/password` returns another; both are shown once and stored
as a scrypt hash, so neither is recoverable from the database or from a backup.
Accepting one as input would mean the administrator who onboarded somebody
knows their password, and would put it in a shell history on the way.

**`platform_admin` is not issuable here.** It administers the installation and
spans tenants in the multi-tenancy module, so minting one through an endpoint
scoped to a single organization would be an escalation out of it. `role` takes
`member` or `org_admin`, and anything else is a `400` that says so rather than
a silent downgrade.

**A user is disabled; a group is deleted.** `DELETE /v1/users/{id}` sets
`disabled_at` and keeps the row, because the audit log names the id and
`grants.created_by` references `users(id)` with no cascade — a row that
disappeared would turn every past event into an unresolvable reference and
would fail outright for anyone who has ever issued a grant. `PATCH` with
`disabled: false` is the way back, and it is the same call, so the
last-administrator guard covers both spellings: a change that would leave the
organization with no active `org_admin` is a `409`, because every endpoint that
could appoint one is behind the role being given up.

Disabling takes effect on the next request: a user's own token is checked
against the account every time, so sign-in, refresh and access tokens already
issued all stop, and a demotion applies as immediately. It revokes the
account's sessions — enabling it again does not bring them back — and it does
**not** revoke grants or connected applications, which are suspended while the
account is disabled.

A password changed, reset by an administrator or recovered ends every session
and disconnects every application connected to act as that person; connections
acting as a service account stay.

`DELETE /v1/groups/{id}` removes the group and the grants naming it. There is
no foreign key to remove them — `principal_id` addresses three tables, so it is
a bare uuid — and a grant to a principal that does not exist is a row
`GET /v1/grants` lists and nobody can resolve. No permission answer changes:
the resolver walks membership from the caller, and a deleted group has no
members to walk from.

**Membership is direct, and a nested group is one member.** `GET
/v1/groups/{id}/members` returns the rows, not the closure; the transitive
closure is the resolver's and is recomputed per request. Adding a member
answers `204` whether it was already there or not — the request asked for a
state and that state holds either way, and distinguishing them would report a
fact about the group rather than about the request. A cycle is not refused:
`group_members` says cycles are the resolver's problem to terminate on rather
than the schema's to prevent, and T14 in `docs/authz.md` is what pins that.

Removing one takes the type in the path — `/members/{type}/{memberId}` —
because the edge is keyed by which member column it uses, so a bare uuid does
not identify one.

**`external_id` links a principal to somebody else's directory.** On a user it
is the subject an identity provider signs that person in as; on a group it is
the id a directory sync addresses the group by. Both are read by the commercial
SSO module and by nothing in the core, and both are written here — on
`POST /v1/users`, `PATCH /v1/users/{id}` and `POST /v1/groups`, and by
`PATCH /v1/groups/{id}`, which takes nothing else. `null` unlinks. One id names
one user and one group per organization, so a second claim is a `409` rather
than a sync or a sign-in landing on whichever row a lookup found first. A
platform administrator's subject is refused like every other write to that
account (`403`).

### Issuing a grant names two things, and both are checked

`POST /v1/grants` refuses a `principal_id` or a `scope_id` that is not in this
organization — **both ends**, which was not always true. The scope was checked
and the principal was not, so a grant could name any uuid as its principal: a
row that permits nothing, can never begin to, and sits in `GET /v1/grants`
looking like access somebody has, on an id nobody can look up.

That is not a mistake somebody has to reach for. `principal_type` and
`principal_id` are two fields, and choosing `user` while pasting a service
account's id inserts cleanly and does nothing.

A revoked service account is refused with it: its key stopped working and is
never reissued, so a grant to it can never be exercised. A **disabled user** is
accepted, because disabling is reversible and the grant is meant to survive it.

**Malformed is `400`; absent is `404`.** A value that is not a uuid is a fact
about the caller's own request and discloses nothing, so the answer names the
field that is wrong. Once the shape is right, "no such principal", "no such
scope" and "you may not administer that scope" are one `404` — invariant 4, and
a caller who cannot list principals must not be able to use grant issuance to
find out which uuids are ones.

Those two used to be one answer, and the cost was concrete: somebody typed a
service account's *name* into `principal_id` and the only thing the API said was
"no such scope" — about the field that was correct.

### Paths this API does not serve

`404`, and without asking for a credential first. Everything unauthenticated is
routed before the authenticator — `/metrics`, the two `/.well-known` documents,
health, readiness, sign-in — so anything left outside `/v1/` is not part of this
API and says so.

It used to answer `401`, which reads as "the endpoint is there and gated". A
client looking for MCP OAuth discovery probed
`/.well-known/oauth-authorization-server`, `/.well-known/openid-configuration`
and `/register`, got a bearer-token demand from each, and concluded there was a
middleware to lift. There is not: this is a resource server and declines the
authorization-server role — see [mcp.md](./mcp.md).

Unknown paths *under* `/v1/` still answer `401`. That is the line rather than an
oversight: they are inside the authenticated surface, and nothing is concealed
by it — every route this API serves is in [openapi.yaml](./openapi.yaml).

## Asynchrony

Ingest returns `202` with a `job_id`. Status at `GET /v1/jobs/{id}`:
`queued | parsing | embedding | indexed | failed`, with progress and an error
message. There is no completion callback: a client polls `GET /v1/jobs/{id}`
until it reads a terminal state (`indexed` or `failed`). A webhook is not built,
and the contract carries no path for one — adding it is a change to
`docs/openapi.yaml` first.

## Limits

Never per token — a per-token limit is bypassed by issuing another key. The
costly operations are counted per organization; the general limit per
**principal**, so a second key for the same agent shares its budget, and a
second agent is something only an administrator can make.

| Resource | Default | Counted against |
|---|---|---|
| every request | 600/min | the caller — a person, an agent, a delegation as its person |
| every request, together | not counted | the organization — set per organization where a module serves several (`registerRateLimits`) |
| search | 60 requests/min | the organization |
| ingest | 600 documents/hour | the organization |
| client registration | 100/hour | the client address, on `/oauth/register` and metadata document fetches |
| document size | 50 MB | |

There is no core limit on vectors or documents per organization. The
`organizations.quotas` column exists in the schema, but nothing on the ingest
path reads it: the open core stores what it is given, and enforcing a volume
quota is a commercial concern (`docs/licensing.md`). A row that named it as an
enforced default was the one thing this table claimed the code does not do.

A `429` carries `Retry-After` and the `RateLimit-*` headers (RFC 9331). Every
counted response carries `RateLimit-Limit`, `RateLimit-Remaining`,
`RateLimit-Reset` and `RateLimit-Policy` — not only the refusals, so a client can
slow down before it is refused rather than after.

Every request is counted against the caller, and search and ingest against the
organization as well; a request the second refuses is given back to the first,
so a refusal never costs a caller budget. The general limit is there to stop a
loop, not to ration use — ten a second, sustained — and it is per caller so that
one noisy agent cannot take the API away from the people beside it.

The window **slides**: the count is the current window plus the previous one
weighted by how much of it still overlaps. Until 0.41.0 it was fixed, and a
client that spent its budget at the end of one window and the start of the next
could briefly send twice the nominal rate. `Retry-After` on a refusal is the
time until the next request would fit, not the end of the window, and a refused
request is not counted, so knocking while waiting does not push the wait out.

A refusal is recorded in the access log as `rate_limited` once per window, not
once per refusal.

Limiting fails **open**: if the counter is unreachable the request is allowed and
the degradation is logged. This is the opposite of the rule for permissions
(invariant 3) and deliberately so — a rate limit is availability protection, not
an authorization control, and failing closed would turn a Redis restart into an
outage.

## Versioning

Major version in the path. Breaking changes only with `/v1` → `/v2` and at least
12 months of parallel operation, mirroring the MCP deprecation policy.

## Current state

The OpenAPI document at [`openapi.yaml`](./openapi.yaml) is the contract and is
validated in CI. It still runs slightly ahead of the code, but no longer by
much, and this section said "nothing in `packages/api` is implemented" for a
long time after that stopped being true — which is its own kind of wrong, since
a reader who believes it goes looking for a server that is already there.

Implemented and driven by hand against a real PostgreSQL and a real Qdrant:

| | |
|---|---|
| `POST /v1/search` | pre-filtered by the caller's plan, `top_k` uncorrected |
| `POST /v1/documents` | `202` with a job id, `200` for an unchanged repeat |
| `DELETE /v1/documents/{id}` | tombstones the index and the row, in that order |
| `GET /v1/documents/{id}`, `GET /v1/jobs/{id}` | resolved per caller |
| `GET`/`POST /v1/workspaces` | a layer needs a workspace id, and until this existed the only way to have one was the line `init` printed |
| `GET`/`POST /v1/layers`, `PATCH /v1/layers/{id}` | `provider_id` optional on create; PATCH takes name and description and nothing that decides how the vectors were built |
| `DELETE /v1/layers/{id}` | `admin` on the workspace; one `setPayload` over the layer's points, then the rows, then the grants naming it |
| `GET`/`POST /v1/layers/{id}/reindex` | `202` and a path to poll; `copying` then `embedding`, and a `check` once the recall gate has run |
| `GET`/`PUT /v1/layers/{id}/reference-queries` | the query set the gate scores against; `admin`, replaced whole |
| `GET /v1/audit` | newest first, cursor-paged, JSON/JSONL/CSV by content negotiation |
| `GET`/`POST /v1/grants`, `DELETE /v1/grants/{id}` | |
| `GET`/`POST /v1/users`, `PATCH`/`DELETE /v1/users/{id}` | `org_admin`; password generated and shown once; disable keeps the row; `external_id` links an identity provider's subject |
| `POST /v1/users/{id}/password` | a new one, shown once |
| `GET`/`POST /v1/groups`, `DELETE /v1/groups/{id}` | delete takes the grants naming the group with it |
| `PATCH /v1/groups/{id}` | `external_id` only — the directory id a sync addresses the group by |
| `GET`/`POST /v1/groups/{id}/members`, `DELETE .../{type}/{memberId}` | direct membership; a nested group is one member |
| `GET`/`POST /v1/service-accounts`, `DELETE /v1/service-accounts/{id}` | |
| `GET /v1/health`, `GET /v1/ready`, `GET /metrics` | |
| `Idempotency-Key` on unsafe methods | 24 hours, `409` on reuse, service accounts excluded |
| `429` and the `RateLimit-*` headers | every request, counted per caller; search and ingest, per organization as well; sign-in, per address **and** per client; `/oauth/register`, per client |
| Cursor pagination | layers, grants, service accounts |
| `POST /v1/auth/login`, `/refresh`, `/logout` | email and password, rotating refresh tokens |

Nothing on this surface is left unimplemented. **OAuth discovery is served** —
`/.well-known/oauth-protected-resource`, RFC 9728, by this API and by the MCP
transport from one document built once — and so is **the authorization server**
it names: RFC 8414 metadata, `/oauth/authorize`, `/oauth/token`, registration at
`/oauth/register` (RFC 7591), and a `client_id` that is the URL of a metadata
document. This paragraph used to say registration was "not ours to implement"
because Nacre was a resource server; that stopped being true when the API grew
the consent flow, and it went on saying so for months. A deployment naming its
own identity provider in `NACRE_OAUTH_AUTHORIZATION_SERVER` gets registration
from that provider instead. See [mcp.md](./mcp.md).

### Uploading a file

```
POST /v1/documents
Content-Type: multipart/form-data; boundary=…

--…
Content-Disposition: form-data; name="layer"

contracts
--…
Content-Disposition: form-data; name="file"; filename="q3-plan.md"
Content-Type: text/markdown

# Q3
--…--
```

The file part is the one carrying a `filename`, or the one called `file`. Every
other part is a field, and the fields are exactly the members of
`IngestRequest`: `layer`, `external_id`, `title`, `metadata`. `metadata` carries
a JSON object as text, because a multipart field is a string.

Three things about the shape:

- **`external_id` defaults to the filename.** A form that uploaded `q3-plan.md`
  has already said what the document is called, and asking for the same string
  twice is how one document ends up with two names. An explicit `external_id`
  field wins.
- **The filename reaches a database column and nothing else.** Object keys come
  from `documentKey`, which hashes the external id, so a caller does not choose
  the shape of anything in the bucket. There is no path, no extension check, and
  no filename in an error message.
- **A file alongside `content` or `url` is refused**, along with a second file
  and a repeated field. Each is a caller who believes something different from
  what would be stored.

The parser is strict about the envelope for the reason every parser on a request
path should be: nested multipart, `Content-Transfer-Encoding` other than
`binary`, a boundary outside RFC 2046's grammar, more than 16 parts, and a
header block over 8 KiB are all refusals rather than branches. `413` is the
size limit, `400` is everything else, and neither is configurable.

### Uploading by ticket — a file that never passes through a model

```
POST /v1/uploads
{ "layer": "contracts", "external_id": "q3-plan.pdf" }

201
{ "ticket": "…", "url": "https://api.example/v1/uploads/…", "method": "POST",
  "headers": { "content-type": "<the file's media type>" },
  "expires_at": "…", "max_size": 52428800, "accepts": [ … ],
  "curl": "curl --fail --data-binary @FILE -H 'content-type: TYPE' 'https://api.example/v1/uploads/…'" }

POST /v1/uploads/{ticket}?filename=q3-plan.pdf
Content-Type: application/pdf
<the bytes>

202  { "document_id": "…", "job_id": "…", "status": "queued" }
```

An agent that holds a file cannot put it into an ingest call: a tool argument
is a string the model has to emit, which is the file retyped through the
context window — paid for twice, and for anything a model cannot faithfully
reproduce, not the same bytes. So the agent asks for a **ticket** instead,
here or over MCP with `request_upload`, and whoever holds the bytes — a shell
with the `curl` line, an MCP App's file input, a script — sends them to the
ticket's URL. The index sees exactly what was on disk.

The ticket is the capability, and the rules follow from that:

- **Minted on `write`** to the layer, with `404` for a layer the caller may not
  write to and for one that does not exist — the same answer, so the endpoint
  is not a layer-name oracle. The document is queued **as the minter** when the
  bytes arrive and the write is checked again then; a grant revoked in between
  refuses the upload.
- **Single-use.** The store takes the ticket out in the same command that reads
  it, so two uploads racing on one ticket produce one document and one `404`.
  A refused upload spends it too.
- **Five minutes**, the server's number and not a field. Long enough to open a
  terminal; short enough that a ticket in a transcript is worth little.
- **No credential on the redeem**, and the one door on this API that admits
  every origin (`Access-Control-Allow-Origin: *`): an MCP App's file input runs
  in a host's sandboxed iframe whose origin no deployment can list, and
  admitting `*` here adds nothing — there is no cookie and no `Authorization`,
  so a page that holds no ticket gets what a stranger gets. Everything else
  stays on `NACRE_API_ALLOWED_ORIGINS`.
- **Fails closed.** The store is Redis, and a Redis that does not answer is a
  `503` on both ends. Against the grain of the rate limiter beside it, which
  fails open, because this *is* an authorization control.

The bytes get the same admission a multipart file part gets — the section
below — through the same function, and the outcome is the one `POST
/v1/documents` answers with. `external_id`, `title` and `metadata` are fixed at
minting; `external_id` falls back to the `filename` query parameter on the
redeem, then to a generated id. Both operations spend the `ingest` budget: the
mint is the promise and the redeem is the ingest.

The descriptor is shaped after the one the MCP file-transfer proposal
(SEP-2631) has a server mint for an upload — `url`, `method`, `headers`,
`expiresAt`, `maxSize` — so that when the proposal lands, `files/authorizeUpload`
is a second door onto the same store rather than a second implementation.

### Binary upload — the table, and the rules it carries

**A binary file must be in the table, and must carry both signals**: the file
part declares the format's media type **and** the bytes begin with its
family's signature. Either alone is a `400` naming the other — a declared type
the bytes contradict is the disagreement the envelope's strictness exists to
refuse, and sniffing alone would turn the declared type into decoration. The
table is `BINARY_FORMATS` in `packages/core/formats.ts`, read by the edge, the
worker and the parser sidecar alike:

| declared | signature | read as |
|---|---|---|
| `application/pdf` | `%PDF-` | PDF |
| `application/vnd.openxmlformats-officedocument.wordprocessingml.document` | ZIP | `.docx` |
| `application/vnd.openxmlformats-officedocument.presentationml.presentation` | ZIP | `.pptx` |
| `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` | ZIP | `.xlsx` |
| `application/vnd.oasis.opendocument.text` | ZIP | `.odt` |
| `application/vnd.oasis.opendocument.presentation` | ZIP | `.odp` |
| `application/vnd.oasis.opendocument.spreadsheet` | ZIP | `.ods` |
| `application/epub+zip` | ZIP | `.epub` |
| `application/rtf` (or `text/rtf`) | `{\rtf` | RTF |

A signature names a family and not a format — every Office and OpenDocument
file is a ZIP archive — so what the edge holds is "a ZIP-based document,
declared as one". Which one is the declaration's job, and the sidecar names
that format to its extractor rather than letting it sniff: a `.docx`
declaration over an `.odt` archive fails the document on the parts the
extractor then cannot find. Other formats are added by extending the table,
never by falling through to a guess; anything else binary — an image, a plain
archive, a legacy `.doc` — is refused with `400` at the edge, where the caller
learns on the request and nothing is queued. It used not to be: the sidecar
decoded with `errors="replace"`, so a PDF became a string of replacement
characters that was chunked, embedded, stored as the document body, and
reported as `indexed`.

**Binary upload requires `NACRE_S3_*`.** `documents.source_ref` is text and
stays text, so the bytes' only home is the bucket — a binary file on a
deployment without object storage is `400` naming the variables. The bytes go
up with their real `Content-Type`, before the row, in the write order the text
path already uses.

**Idempotency for a binary document is defined on the uploaded bytes**:
`content_hash` is `sha256:` over them, computed the same way by the API and
the worker, so re-sending the same file is a no-op and a changed file
re-indexes — the same semantics text sources get from hashing the text.
`documents.content_type` records what the row is, and the worker dispatches
on it: `text/plain` decodes UTF-8 with `fatal: true`, a type in the table
passes the bytes to the parser sidecar untouched.

The URL ingest path stays text-only: a response's declared type is an
attacker's field, and extending the magic check to fetched bytes is its own
change with its own tests.
