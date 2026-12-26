/**
 * How long a caller's own strings may be.
 *
 * None of these had a bound below the request body's, which is 50 MiB by
 * default: a title went into a Redis every organization shares, a query was
 * tokenized on the event loop and sent to the embedder whole.
 */

export const MAX_TITLE_LENGTH = 2048
/** Also under what a unique index can hold, past which the insert was a `500`. */
export const MAX_EXTERNAL_ID_LENGTH = 2048
export const MAX_QUERY_LENGTH = 8192

/**
 * What is wrong with the names a document is stored under, or `undefined`.
 *
 * `U+0000` is refused because Postgres stores it in no text column: the insert
 * failed after the object had already been written over the old bytes.
 */
export function documentNameProblem(externalId: string | undefined, title: string | undefined): string | undefined {
  for (const [field, value, max] of [
    ['external_id', externalId, MAX_EXTERNAL_ID_LENGTH],
    ['title', title, MAX_TITLE_LENGTH],
  ] as const) {
    if (value === undefined) continue
    if (value.length > max) return `'${field}' must be at most ${String(max)} characters.`
    if (value.includes('\u0000')) return `'${field}' must not contain the character U+0000.`
  }
  return undefined
}
