import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createMcpServer } from '../server.js'

const KEY = new TextEncoder().encode('k'.repeat(32))
const AGENT = {
  orgId: '11111111-1111-4111-8111-111111111111',
  principal: { type: 'service_account' as const, id: 'a' },
  role: 'member' as const,
}

describe('subscriptions/listen', () => {
  let server: Server
  let url: string

  beforeAll(async () => {
    server = createMcpServer({
      verify: { key: KEY, issuer: 'i', audience: 'a', serviceKeys: { resolve: async () => AGENT } },
      layers: { forCaller: async () => ({ layers: [], nextCursor: null }) },
      tools: { call: async () => ({}) },
    } as never)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`
  })

  afterAll(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('is refused rather than held open', async () => {
    const version = '2026-07-28'
    const res = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(3000),
      headers: {
        authorization: 'Bearer nacre_sk_test',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': version,
        'mcp-method': 'subscriptions/listen',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'subscriptions/listen',
        params: {
          notifications: { toolsListChanged: true },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': version,
            'io.modelcontextprotocol/clientInfo': { name: 't', version: '0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    })
    expect(res.headers.get('content-type')).toContain('application/json')
    expect((await res.json()) as object).toMatchObject({ error: { message: 'Subscription limit reached' } })
  })
})
