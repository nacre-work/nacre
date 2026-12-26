# Audit events

The audit log is a product feature, not a debug log. "Show me which documents
your agent read last quarter" has to get a precise answer.

## What is recorded

**Always:** every search, with the `doc_id` list it returned; every access to a
document; every grant issued and revoked; every login and token issue; every
change to an organization's configuration; every reindex start; every denial.

**Never:** document contents, chunk text, and — with
`NACRE_AUDIT_QUERY_TEXT=false`, the default — full query text. A query hash is
stored instead: `detail.query_hash`, `sha256:` and hex, the same shape as
`documents.content_hash`. That is enough to investigate an incident — *did this
agent run this query, and how often* is a comparison of hashes — and it does not
put the words in the journal. It is not secrecy: the hash is unkeyed, so
somebody reading the log can test a guess against it, and a short or
predictable query is recovered that way.

With the flag on, `detail.query` carries the text as well. The hash is written
either way and is always of the whole query, so an installation that turns the
flag on can still compare its new records against its old ones. A stored query
is truncated at 1024 characters; the hash is not.

Every string an event records is bounded — a layer name or document id a caller
sent is cut at 2048 characters, a list at 1000 entries, and `target` and
`detail` at 64 KiB each — because a refused request records what it was sent,
into a table nothing but retention can delete from. A cut string ends in `…`.

## Schema

```jsonc
{
  "id": 8123412,
  "occurred_at": "2026-08-01T10:22:31.114Z",
  "org_id": "uuid",
  "actor": { "type": "service_account", "id": "uuid", "label": "svc-support-bot" },
  "surface": "mcp",                       // api | mcp | mcp-admin | admin | system
  "client":  "connection:uuid",           // the connection a delegated call came through
  "action":  "search",
  "target":  { "layers": ["contracts"], "returned_docs": ["uuid","uuid"], "top_k": 10 },
  "result":  "allow",                     // allow | deny | error
  "detail":  { "query_hash": "sha256:…", "latency_ms": 128 },
  "request_id": "01JQ8…"
}
```

## Requirements

- **Written before the response goes out.** A lost event is worse than a slow
  response.
- **Append-only.** `UPDATE` and `DELETE` are revoked from the application role
  at the database level, not merely avoided in code.
- Retention is configurable, 400 days by default. Export as JSONL and CSV
  through `GET /v1/audit`.
- Optional SIEM export: syslog or webhook.
- `org_admin` sees only its own organization. `platform_admin` sees
  administrative operations but **not** records of substantive document access
  in another organization — the same separation as rule 2 in
  [authz.md](./authz.md).

## Denials are events too

`result: "deny"` is the most useful line in the file and the easiest to forget
to write, because the code path that produces it is an early return. Every
denial gets an event, including the ones that come out as `404` on the wire.

## What is written today

Every event carries `surface` (`api`, `mcp` or `mcp-admin`, from the transport
that made the call) and a `target` naming what it was about.

**`client` is the connection, since 0.32.0.** The column was in the schema from
0001, described as the client's self-reported name, and nothing wrote it — so a
delegated read said *who*, the person, and never *through what*. It holds
`connection:<id>` for every request made through a connected application, on
every surface: the id `GET /v1/oauth/consents` and the Connections screen name,
because that is what can be revoked, where a self-reported name is whatever the
application registered. A console session and an agent's own key carry none.
Set once per request after authentication, in a scope every write inside the
request reads, rather than at each of the fifty-nine places an event is built. Search records the document ids
and layers it returned, so the question this document opens with — *which
documents did your agent read last quarter* — has an answer.

Both were literals in the insert statement until recently: `'api'` and an empty
object, which meant every MCP call was logged as REST and the `gin (target)`
index built for this indexed nothing.

**And `target` was true of the document paths only.** Ingest, delete, the layer
operations and `audit.read` filled it; every administrative event —
`create_user`, `disable_user`, `reset_password`, `create_group`,
`add_group_member`, `create_service_account`, `revoke_service_account`,
`issue_grant` and the rest — put the object in `detail` and left `target` empty.
Twenty-three call sites out of thirty-five. So the log recorded *that* an
administrator reset a password and never *whose*, in the field this document
names and the index covers.

Nothing could have failed: each handler is individually correct, the column has
a default, and an empty object is not an error at any layer. It was found by
reading the log through `nacre audit` against a running installation.

The rule is the one sentence above — **`target` is what the call was about,
`detail` is everything else** — and `lint:audit-target` holds every call site to
it, refusing an absent target and an empty one alike.

**A proposed change is four events, since 0.34.0.** A write on the
administrative MCP proposes rather than changes — docs/mcp-admin.md — so the log
says `proposal.created` when the agent asks, with the server's own sentence for
what would happen and when it expires, and then exactly one of
`proposal.applied`, `proposal.cancelled` or `proposal.expired`. `applied` names
where the person pressed the button (`through: panel` or `console`); `expired`
is written by the worker, with actor `system` and the connection the proposal
came through, since nobody was there to do it. The change itself is still
recorded as what it is — `issue_grant`, `create_user` and the rest — with
`surface: "mcp-admin"` and the proposal's id in `detail`, so a filter on the
action finds an applied proposal beside the same change made in the console.
A run of proposals nobody applied is what a prompt injection looks like from
outside, which is why the ones that were never applied are recorded at all —
and so are the attempts that went nowhere: a write whose names matched nothing
is `proposal.created` with `deny` and the sentence the agent was given, and a
press on a proposal that was decided, expired, another connection's, or pressed
from the panel without its key is `proposal.applied` (or `cancelled`) with
`deny`. Revoking a connection cancels its open proposals and records each one,
with whoever revoked as the actor.

A press on the console carries `surface: "api"` and the person as actor, with
`client` naming the connection that *proposed* it — so a filter on a connection
finds the change it led to wherever it was applied.

**A notification is two events, since 0.35.0.** Applying one an agent proposed
is `send_notification`, naming the queued notification and the connection; the
worker then writes `notification.sent` for it **whatever became of it** — `allow`
with the user ids it went to, or `error` with the outcome (`dropped`, `failed`)
and the reason: nobody it named is active any more, a relay that refused three
times, a message nobody could send within a day, one a worker died sending and
did not send again. A message that did not go is the one somebody needs to
find, so it is never left out. A rule's message is `notification.sent` naming
the rule; creating and removing one are `create_alert_rule` and
`remove_alert_rule`. The address is never in the log — the ids are, and the
person behind each is one listing away.

`oauth.consent` carries `surface` since the same release — `admin` for the
administrative MCP, `default` for the other — which is what the
`admin_connection` alert rule reads.

**Retention is enforced**, and the decision that was open is made. The worker
prunes hourly in bounded batches, and `NACRE_AUDIT_RETENTION_DAYS` is what it
prunes against.

`DELETE` on `audit_events` stays revoked from `nacre_app` and from
`nacre_worker` — migration `0002` did that deliberately and `0012` does not
undo it. Pruning goes through a `SECURITY DEFINER` function instead, and the
reason that is compatible with append-only rather than a hole in it is worth
stating, because it is the whole argument:

**Append-only protects against history being rewritten** — a specific
inconvenient event erased, a `deny` flipped to an `allow`. Expiring everything
older than a published horizon is the opposite operation. It is indiscriminate
by construction, it is declared in the configuration, and an auditor can compute
exactly which window survives.

So the function is built so that indiscriminate expiry is the *only* thing it
can do. It takes a number of days and never a predicate, so no caller can name a
row, an actor, an organization or a result. It refuses a retention under 30
days, which the startup check refuses too, so it cannot become "delete this
morning". It deletes at most `max_rows` per call and returns the count.

Those properties hold whoever calls it, which matters: `nacre_app` inherits
`nacre_worker` and can therefore reach the function. The `EXECUTE` grant states
intent and keeps third parties out; it is not what makes this safe. The shape of
the function is.

## Reading it back

`GET /v1/audit` is implemented. Newest first, cursor-paged, and available as
JSON, JSONL or CSV by content negotiation rather than a `format` parameter —
the difference between them is representation, not resource.

Filters: `from`, `to`, `actor_id`, `action`, `result`. All five are applied. A
malformed one is refused with `400` rather than dropped, and a range with `from`
at or after `to` is refused rather than returning nothing: on a compliance query
"no events happened" and "you asked for an impossible range" are opposite
answers, and an audit filter that silently does nothing is worse than a search
filter that does, because the person running it will believe the result.

JSON carries `next_cursor` in the body. JSONL and CSV carry it in a
`Link: rel="next"` header, because an export streaming to a file has nowhere to
put a footer and no consumer should have to know to strip one.

**The two roles see two different logs.** `org_admin` administers the tenant and
sees its log in full, including which documents were read — the question this
document opens with. `platform_admin` administers the *installation* and is
shown administrative actions only, never the record of who read what. That is
rule 2 in [authz.md](./authz.md) applied to the journal: a platform
administrator able to read every tenant's document-access log has exactly the
access the permission model spends its whole effort denying, obtained through
the record that exists to prove they did not have it.

A request that failed with an error is recorded under its path rather than an
action name, and the paths under `/v1/documents`, `/v1/search`, `/v1/jobs` and
`/v1/uploads` are withheld from the administrative view with the rest.

It is not a request parameter. A caller cannot widen their own view by omitting
one, which is the shape the bug would take if it were.

On a single-organization community install the two roles sit in the same
organization and the distinction reads as odd. It is there for the
multi-tenancy module, which inherits this endpoint and where a platform
administrator spans tenants.

The set of actions treated as document access is a **deny-list**, in
`PostgresAuditReader.DOCUMENT_ACCESS` — derived from the `documentAccess` flag
in `packages/core/audit-actions.ts` rather than written out, since the list
that stood there named three actions nothing records and missed `get_document`. That is the uncomfortable direction — a
new action defaults to visible to a platform administrator rather than hidden —
and it is chosen because the alternative fails worse. An allow-list of
administrative actions means a new administrative action is invisible to the
operator who administers the installation until someone remembers to add it: a
silent gap in an operational tool. This way a new *access* action is visible
until someone adds it, which is a disclosure to an already highly-privileged
role within one installation. Both are bugs; only one of them is quiet. Adding
an action means adding it to that catalogue, which the `audit-event` checklist says.

Reading the log is itself recorded, as `audit.read`. It is the one action where
leaving that out would be self-serving.

A member gets `404`, not `403` — invariant 4 reserves `403` for an operation
forbidden on an object the caller can already see, and whether an organization
keeps an audit log is not something a member is told. A method other than `GET`
answers the same way: the append-only guarantee is not something to advertise a
method for and then refuse.

## On the screen

The community console has an **Access log** view, at `#/audit`. Until it landed
this endpoint had been readable since the journal existed and nothing in the
product showed it — the only way to start the investigation this document opens
with was `curl` with an `Accept` header, or `psql`. That is the shape the core
keeps closing: the model offers something and the product gives no route to it.

It is the core's screen rather than a commercial one. Reading your own
organization's access log is what a single developer needs the day something
looks wrong; forwarding it to a SIEM is what a security team buys, and that is
the `audit` module.

![The access log](./assets/admin/audit.png)

`action`, `result`, `from` and `to` are on the screen as controls. The Action
box offers every action the core records, from the catalogue in
`packages/core/audit-actions.ts` — the same list the platform administrator's
deny-list is derived from, held against every writer by `lint:audit-actions` —
and still takes free text, because a failed request is recorded under its path
and a commercial module records names of its own. `actor_id` is **not a
field**, because nobody knows a uuid and a wrong one comes back as an empty log
— which reads as "nothing happened" rather than as "you typed it wrong", and on
this screen those are opposite answers. The list is the picker: pressing an
actor narrows the log to that actor, and a chip beside the filters clears it.
The **User** field is the other way in: it takes an address or a service
account's name, offers the accounts the console can resolve, and turns the
choice into `actor_id` — refusing, rather than sending, a name that matches
nobody or several.

![The log narrowed by typing a name](./assets/admin/audit-user.png)

![The log narrowed to one actor](./assets/admin/audit-actor.png)

The two roles get two different screens, and the screen *says which*, because a
log with no document reads in it looks exactly like an organization where nobody
read anything. The console decides what to offer from the server's own answers —
`administers` out of `GET /v1/me`, and the role for `administersTenants` — which
is the only endpoint in the console admitting both.

![The administrative log a platform administrator sees](./assets/admin/audit-platform-admin.png)

There is no export button. The endpoint serves JSONL and CSV by content
negotiation and a browser cannot set `Accept` on a link, so the alternative
would be fetching an entire organization's journal into a tab's memory in order
to hand it back as a file. The screen names the header instead, and `nacre
audit` is the other route.
