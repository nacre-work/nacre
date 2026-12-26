import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createMcpServer } from '../server.js'

/** What the transport refuses before any tool runs is journalled, as on REST. */

const AGENT = {
  orgId: '11111111-1111-4111-8111-111111111111',
  principal: { type: 'service_account' as const, id: 'a' },
  role: 'member' as const,
}

describe('refusals made by the MCP transport', () => {
  const audited: { action: string }[] = []
  let allowed = true
  let first = true
  let server: Server
  let url: string

  beforeAll(async () => {
    server = createMcpServer({
      verify: { key: new Uint8Array(32), issuer: 'i', audience: 'a', serviceKeys: { resolve: async () => AGENT } },
      layers: { forCaller: async () => ({ layers: [], nextCursor: null }) },
      tools: { call: async () => ({}) },
      audit: { write: async (event: { action: string }) => void audited.push(event) },
      limits: {
        check: async () => {
          const decision = { allowed, limit: 1, remaining: 0, reset: 60, degraded: false, firstRefusal: first && !allowed }
          if (!allowed) first = false
          return decision
        },
      },
      limitPolicies: { requests: { limit: 1, windowSeconds: 60 }, org_requests: { limit: 1, windowSeconds: 60 } },
    } as never)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  const call = (params: Record<string, unknown>) =>
    fetch(url, {
      method: 'POST',
      headers: { authorization: 'Bearer nacre_sk_test', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params }),
    }).then((res) => res.status)

  it('journals a named tenant, and a limit once per window', async () => {
    expect(await call({ org_id: 'somebody-else' })).toBe(403)
    expect(audited.map((e) => e.action)).toEqual(['tenant_override_attempt'])

    audited.length = 0
    allowed = false
    expect(await call({ org_id: 'somebody-else' })).toBe(429)
    expect(await call({})).toBe(429)
    expect(audited.map((e) => e.action)).toEqual(['rate_limited'])
  })
})
