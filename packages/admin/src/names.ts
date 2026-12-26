import type { Group, Layer, ServiceAccount, User, Workspace } from '@nacre.work/sdk'

import { client } from './api.js'
import { h, shortId } from './dom.js'
import type { Named } from './listing.js'

/**
 * What each id is called, so a table reads as sentences rather than as hex.
 *
 * Every row here used to be `USER 22b7d5…679f` on `LAYER 5daa62…4bc3`, which is
 * a screen you cannot check your own work on: the one question it exists to
 * answer — who may reach what — needs both halves named, and a truncated uuid
 * names nothing. Reported from a running console, where three grants differed
 * only in the middle of a hash.
 *
 * ## It degrades rather than fails
 *
 * Listing users and groups is `org_admin`, and `admin` on a scope is not — the
 * Grants screen's picker carries that argument too. So a caller who may legitimately
 * issue and revoke grants may be refused every one of these lists, and a
 * resolver that treated the refusal as an error would take the whole screen
 * away over decoration. Each list is asked separately, a refusal leaves that
 * kind unresolved, and an unresolved id renders exactly as it did before.
 *
 * ## Documents keep their id, and that is not laziness
 *
 * There is no list of documents to load — and by rule 6 a caller may hold
 * `admin` on a layer, be entitled to grant on a document inside it, and not be
 * permitted to read that document. Asking for its title one row at a time would
 * be a screen that answers `404` for reasons a visitor would read as a bug.
 *
 * ## Two views ask it now, so it lives here
 *
 * The access log needs the same answer for the same reason, and a second copy
 * of a resolver is two chances to disagree about what a disabled account is
 * called — the shape this repository closes with a check when it cannot close
 * it with a module. This is a module, so it is one.
 */
export type Names = ReadonlyMap<string, string>

/**
 * Everything `names()` resolves, plus the accounts that can be an actor.
 *
 * The access log's "search by user" field needs the second half: the people
 * and service accounts a typed email or name could mean, by the label a person
 * would type — the address without the "(disabled)" the table adds, because
 * somebody investigating a disabled account types its address. Built from the
 * same two listings rather than a second request for them.
 */
export interface Directory {
  readonly names: Names
  readonly actors: readonly Named[]
}

export async function directory(): Promise<Directory> {
  const found = new Map<string, string>()
  const actors: Named[] = []
  // Separately, so one refusal costs one kind rather than all five. `allSettled`
  // and not `all` for the same reason.
  await Promise.allSettled([
    client().users.list().then((rows: readonly User[]) => {
      for (const u of rows) {
        found.set(u.id, u.disabledAt === null ? u.email : `${u.email} (disabled)`)
        actors.push({ id: u.id, label: u.email })
      }
    }),
    client().groups.list().then((rows: readonly Group[]) => {
      for (const g of rows) found.set(g.id, g.name)
    }),
    client().serviceAccounts.list().then((rows: readonly ServiceAccount[]) => {
      for (const a of rows) {
        found.set(a.id, a.name)
        actors.push({ id: a.id, label: a.name })
      }
    }),
    client().layers.list().then((rows: readonly Layer[]) => {
      for (const l of rows) found.set(l.id, l.slug)
    }),
    // Connections, so a delegated row in the access log can say which
    // application it came through rather than a uuid. An administrator lists
    // the organization's; anybody else is refused, and that kind is simply
    // left unnamed.
    client().connections.list().then(({ items }) => {
      for (const c of items) found.set(c.id, c.surface === 'admin' ? `${applicationName(c)} (administrative)` : applicationName(c))
    }),
    client().workspaces.list().then((rows: readonly Workspace[]) => {
      for (const w of rows) found.set(w.id, w.slug)
    }),
  ])
  return { names: found, actors }
}

export async function names(): Promise<Names> {
  return (await directory()).names
}

/**
 * The host that serves a metadata-document client's description, which is the
 * one thing about it the client did not merely say. A registered client's id is
 * a random string and has none.
 */
export function clientHost(clientId: string): string | undefined {
  if (!clientId.startsWith('https://')) return undefined
  try {
    return new URL(clientId).host
  } catch {
    return undefined
  }
}

/** A connected application as these screens name it. */
export function applicationName(c: { readonly clientId: string; readonly clientName: string }): string {
  const host = clientHost(c.clientId)
  return host === undefined ? c.clientName : `${c.clientName} (${host})`
}

/**
 * The name where there is one, the short id where there is not.
 *
 * The id stays reachable either way: it is the `title`, which is what the rest
 * of these screens do, and it is what another screen asks for when somebody
 * carries a grant somewhere else.
 */
export function named(names: Names, id: string): HTMLElement {
  const label = names.get(id)
  return label === undefined ? shortId(id) : h('span', { class: 'named', title: id }, label)
}

