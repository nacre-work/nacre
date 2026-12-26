import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { BodyTooLarge } from '@nacre.work/core'

import { HttpEmbedder } from '../adapters.js'
import { HttpReranker } from '../rerank.js'

describe('a model server does not choose how much this process buffers', () => {
  let server: Server
  let base: string
  beforeAll(async () => {
    // Valid JSON of the right shape, three megabytes of it: over every bound
    // for one text, and small enough that an unbounded reader would succeed.
    server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      const pad = 'p'.repeat(3 * 1024 * 1024)
      res.end(
        req.url === '/rerank'
          ? JSON.stringify([{ index: 0, score: 1, text: pad }])
          : JSON.stringify({ data: [{ embedding: [1, 2] }], pad }),
      )
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  })
  afterAll(() => server.close())

  it('refuses an oversized embedding reply', async () => {
    await expect(new HttpEmbedder(base, 'm', 2).embed(['q'])).rejects.toBeInstanceOf(BodyTooLarge)
  })

  it('refuses an oversized rerank reply', async () => {
    await expect(new HttpReranker(base).rank('q', ['one'])).rejects.toBeInstanceOf(BodyTooLarge)
  })
})
