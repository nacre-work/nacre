/**
 * Reading a remote body without letting its sender choose how much memory that
 * takes.
 *
 * `response.json()` buffers whatever arrives, and the only bound on a model
 * server's reply was the request timeout. A tenant may register their own
 * embedding endpoint, so the sender of that body is somebody who administers
 * one organization while the process reading it serves every one of them.
 *
 * Counted on the stream, which is **after** decompression: a `content-length`
 * of a few kilobytes says nothing about what a gzip body expands to.
 */

/** The body was longer than the caller was prepared to read. */
export class BodyTooLarge extends Error {
  constructor(readonly limit: number) {
    super(`the response body is larger than ${String(limit)} bytes`)
    this.name = 'BodyTooLarge'
  }
}

/** A refusal is one declared field of a small JSON object; see `endpointReason`. */
export const MAX_REFUSAL_BYTES = 64 * 1024

/**
 * The most a reply carrying `vectors` embeddings of `dimensions` numbers may
 * weigh. Forty bytes a number is a double written out in full with a
 * pretty-printer's indentation around it, and the constant covers the envelope.
 */
export function embeddingResponseLimit(vectors: number, dimensions: number): number {
  return 1024 * 1024 + vectors * (1024 + dimensions * 40)
}

/**
 * The same for a reranker: a score per text, with room for a server that echoes
 * the texts back, at JSON's worst-case six bytes a character.
 */
export function rerankResponseLimit(texts: readonly string[]): number {
  return texts.reduce((sum, t) => sum + 256 + t.length * 6, 1024 * 1024)
}

/** The body, or a throw the moment it passes `limit` — never the whole of an oversized one. */
export async function readBounded(response: Response, limit: number): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => undefined)
    throw new BodyTooLarge(limit)
  }
  const reader = response.body?.getReader()
  if (reader === undefined) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => undefined)
      throw new BodyTooLarge(limit)
    }
    chunks.push(value)
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

/** `response.json()` with a limit on what it may buffer. */
export async function boundedJson(response: Response, limit: number): Promise<unknown> {
  return JSON.parse(await readBounded(response, limit)) as unknown
}
