import { gzipSync } from 'node:zlib'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { BodyTooLarge, boundedJson, embeddingResponseLimit, endpointReason, MAX_REFUSAL_BYTES } from '../index.js'

/** A body with no end: what a hostile endpoint sends, without sending gigabytes. */
function endless(counter: { bytes: number }, status = 200): Response {
  const chunk = new TextEncoder().encode('x'.repeat(64 * 1024))
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        counter.bytes += chunk.byteLength
        // A ceiling so that an unbounded reader fails the case rather than the machine.
        if (counter.bytes > 32 * 1024 * 1024) controller.close()
        else controller.enqueue(chunk)
      },
    }),
    { status },
  )
}

describe('a reply is read through a byte limit', () => {
  let server: Server
  let base: string
  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
      res.end(gzipSync(Buffer.from(JSON.stringify({ data: 'a'.repeat(4 * 1024 * 1024) }))))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`
  })
  afterAll(() => server.close())

  it('counts what comes out of the decompressor, not what was sent', async () => {
    await expect(boundedJson(await fetch(base), 64 * 1024)).rejects.toBeInstanceOf(BodyTooLarge)
  })

  it('stops reading a refusal and reports no reason', async () => {
    const counter = { bytes: 0 }
    expect(await endpointReason(endless(counter, 500))).toBeUndefined()
    expect(counter.bytes).toBeLessThan(MAX_REFUSAL_BYTES * 4)
  })

  it('leaves room for a full batch of large vectors', async () => {
    const vectors = Array.from({ length: 32 }, () => ({
      embedding: Array.from({ length: 1024 }, (_, i) => -0.012345678912345678 * (i + 1)),
    }))
    const text = JSON.stringify({ data: vectors }, null, 4)
    await expect(boundedJson(new Response(text), embeddingResponseLimit(32, 1024))).resolves.toBeTruthy()
  })
})
