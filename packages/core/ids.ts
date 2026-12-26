/**
 * Ids arrive from a URL or a tool argument in whatever case the caller typed.
 *
 * Postgres matches a `uuid` column either way, so the row is found — while a
 * deny list holds the database's lowercase spelling, the vector index matches
 * `doc_id` as a string, and the access log is filtered as text. An id written in
 * capitals read a document its holder is explicitly denied.
 */

const UUID_SHAPE = /^[0-9a-f-]{36}$/i

/** The one spelling of an id. Anything that is not id-shaped is left as sent. */
export function canonicalId(value: string): string {
  return UUID_SHAPE.test(value) ? value.toLowerCase() : value
}

/** Whether a list of ids holds this one, however either was spelled. */
export function includesId(ids: readonly string[], id: string): boolean {
  const wanted = canonicalId(id)
  return ids.some((candidate) => canonicalId(candidate) === wanted)
}
