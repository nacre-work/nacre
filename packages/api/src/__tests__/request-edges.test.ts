import { request, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { SignJWT } from 'jose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApi, type AuditEvent } from '../index.js'
import type { Login } from '../login.js'
import type { RateLimiter } from '../limits.js'

/** Refusals that have to come before the work, or before anything is written. */

const SECRET = new TextEncoder().encode('a'.repeat(32))
const ORG = '11111111-1111-4111-8111-111111111111'
const USER = 'cccccccc-0000-4000-8000-000000000001'
const OTHER = 'cccccccc-0000-4000-8000-000000000002'

const audited: AuditEvent[] = []
const reached: string[] = []
let refusing: string | undefined
let hasFactor = false

const limits = {
  check: async (_subject: string, resource: string) => ({
    allowed: resource !== refusing,
    limit: 1,
    remaining: 0,
    reset: 60,
    degraded: false,
    firstRefusal: false,
  }),
} as unknown as RateLimiter

let server: Server
let port: number

const bearer = async (claims: Record<string, unknown>) =>
  `Bearer ${await new SignJWT({ org: ORG, principal_type: 'user', role: 'org_admin', ...claims })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(USER)
    .setIssuer('i')
    .setAudience('a')
    .setExpirationTime('5m')
    .sign(SECRET)}`

/** `fetch` normalises a path; this sends it as written. */
const send = (method: string, path: string, authorization?: string, body?: unknown) =>
  new Promise<number>((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode ?? 0))
      },
    )
    req.on('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })

describe('request edges', () => {
  beforeAll(async () => {
    server = createApi({
      verify: {
        key: SECRET,
        issuer: 'i',
        audience: 'a',
        delegations: { resolve: async () => ({ userId: USER, role: 'org_admin' }) },
      },
      documents: { read: async () => undefined },
      search: { search: async () => [] },
      ingest: { queue: async () => undefined, remove: async () => false },
      audit: { write: async (event) => void audited.push(event) },
      users: {
        resetPassword: async (_auth: unknown, id: string) => {
          reached.push(`reset ${id}`)
          return { password: 'p' }
        },
        isShared: async () => false,
      } as never,
      login: {
        readEnrolmentChallenge: async (token: string) =>
          token === 'enrol-me' ? { orgId: ORG, userId: USER } : undefined,
        changePassword: async () => {
          reached.push('change')
          return 'wrong-password'
        },
      } as unknown as Login,
      secondFactors: {
        available: true,
        required: async () => hasFactor,
        startTotp: async () => {
          reached.push('enrol')
          return undefined
        },
      } as never,
      limits,
      limitPolicies: Object.fromEntries(
        ['login', 'login_source', 'search', 'ingest', 'requests', 'org_requests'].map((r) => [
          r,
          { limit: 1, windowSeconds: 60 },
        ]),
      ) as never,
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  beforeEach(() => {
    audited.length = 0
    reached.length = 0
    refusing = undefined
    hasFactor = false
  })

  it('refuses a path beginning with two slashes, which an edge and URL read differently', async () => {
    expect(await send('GET', '//v1/metrics')).toBe(400)
  })

  it('counts a request before journalling that it named a tenant', async () => {
    refusing = 'requests'
    expect(await send('GET', `/v1/documents?org_id=${OTHER}`, await bearer({}))).toBe(429)
    expect(audited.map((e) => e.action)).not.toContain('tenant_override_attempt')
  })

  it('bounds guesses at the current password', async () => {
    refusing = 'login'
    const body = { current_password: 'x', new_password: 'a password long enough' }
    expect(await send('POST', '/v1/me/password', await bearer({}), body)).toBe(429)
    expect(reached).toEqual([])
  })

  it('will not reset the password of the person a delegation acts for', async () => {
    const delegated = await bearer({ del: 'dddddddd-0000-4000-8000-000000000001' })
    expect(await send('POST', `/v1/users/${USER.toUpperCase()}/password`, delegated)).toBe(403)
    expect(reached).toEqual([])
    expect(await send('POST', `/v1/users/${OTHER}/password`, delegated)).toBe(200)
    expect(await send('POST', `/v1/users/${USER}/password`, await bearer({}))).toBe(200)
  })

  it('opens the enrolment door only to an account with no factor', async () => {
    hasFactor = true
    expect(await send('POST', '/v1/me/second-factor', 'Bearer enrol-me', {})).toBe(401)
    expect(reached).toEqual([])
    hasFactor = false
    expect(await send('POST', '/v1/me/second-factor', 'Bearer enrol-me', {})).not.toBe(401)
  })
})
