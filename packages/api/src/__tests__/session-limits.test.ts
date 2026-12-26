import * as http from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { SignJWT } from 'jose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { createApi } from '../index.js'
import type { RateLimiter } from '../limits.js'
import type { Login } from '../login.js'
import type { SecondFactors } from '../second-factor.js'

/**
 * What the HTTP layer decides about sign-in limits, password guesses, adding a
 * second factor, and which path is `/metrics`.
 */

const SECRET = new TextEncoder().encode('a'.repeat(32))
const ORG = '11111111-1111-1111-1111-111111111111'
const USER = 'cccccccc-0000-4000-8000-000000000001'

/** Subjects currently over their limit, and what was counted and given back. */
const full = new Set<string>()
const counted: string[] = []
const released: string[] = []
let changes = 0
let enrolled = true
let begun = 0

const limits = {
  check: async (subject: string, resource: string) => {
    counted.push(resource)
    const allowed = !full.has(resource)
    return { allowed, limit: 1, remaining: 0, reset: 60, degraded: false }
  },
  release: async (_subject: string, resource: string) => {
    released.push(resource)
  },
} as unknown as RateLimiter

const login = {
  login: async () => undefined,
  changePassword: async () => {
    changes += 1
    return 'wrong-password'
  },
} as unknown as Login

const factors = {
  available: true,
  kinds: ['totp', 'webauthn'],
  required: async () => enrolled,
  verify: async (_o: string, _u: string, code: string) => code === '111111',
  begin: async () => {
    begun += 1
    return { id: 'f', secret: 's', otpauthUrl: 'otpauth://totp/x', label: 'l' }
  },
  beginWebAuthnRegistration: async () => {
    begun += 1
    return { challenge: 'c', rp: {}, user: {}, algorithms: [], excludeCredentials: [], timeoutMs: 1 }
  },
} as unknown as SecondFactors

let server: Server
let port: number

beforeAll(async () => {
  server = createApi({
    verify: { key: SECRET, issuer: 'https://api.nacre.test', audience: 'nacre' },
    documents: { read: async () => undefined },
    search: { search: async () => [] },
    ingest: { queue: async () => undefined, remove: async () => false },
    audit: { write: async () => {} },
    metrics: { render: async () => 'nacre_documents_total 3\n' },
    login,
    secondFactors: factors,
    limits,
    limitPolicies: {
      login: { limit: 10, windowSeconds: 900 },
      login_source: { limit: 60, windowSeconds: 900 },
    },
  } as unknown as Parameters<typeof createApi>[0])
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

beforeEach(() => {
  full.clear()
  counted.length = 0
  released.length = 0
  changes = 0
  begun = 0
  enrolled = true
})

const post = async (path: string, body: unknown): Promise<number> => {
  const token = await new SignJWT({ org: ORG, principal_type: 'user', role: 'member' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(USER)
    .setIssuer('https://api.nacre.test')
    .setAudience('nacre')
    .setExpirationTime('5m')
    .sign(SECRET)
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return res.status
}

describe('the two sign-in limits', () => {
  const signIn = () => post('/v1/auth/login', { email: 'a@b.test', password: 'a password long enough' })

  it('a client past its own limit spends nothing of the address it names', async () => {
    full.add('login_source')
    expect(await signIn()).toBe(429)
    expect(counted.filter((r) => r.startsWith('login'))).toEqual(['login_source'])
  })

  it('a refusal by the address gives the client’s count back', async () => {
    full.add('login')
    expect(await signIn()).toBe(429)
    expect(released).toContain('login_source')
  })
})

describe('guessing the current password with a session', () => {
  const change = () => post('/v1/me/password', { current_password: 'guess', new_password: 'a long enough one' })

  it('is counted, and refused past the limit before anything is verified', async () => {
    expect(await change()).toBe(403)
    expect(counted).toContain('login')
    expect(released).not.toContain('login')
    full.add('login')
    expect(await change()).toBe(429)
    expect(changes).toBe(1)
  })
})

describe('adding a factor to an account that has one', () => {
  for (const path of ['/v1/me/second-factor', '/v1/me/second-factor/webauthn']) {
    it(`takes a proof on ${path}`, async () => {
      expect(await post(path, {})).toBe(400)
      expect(await post(path, { code: '000000' })).toBe(404)
      expect(begun).toBe(0)
      expect(await post(path, { code: '111111' })).toBe(201)
      expect(begun).toBe(1)
    })
  }

  it('asks nothing of an account with none', async () => {
    enrolled = false
    expect(await post('/v1/me/second-factor', {})).toBe(201)
  })
})

describe('which path is /metrics', () => {
  /** A hand-written request-target, as a proxy forwards it. */
  const raw = (path: string): Promise<number> =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'GET', path }, (res) => {
        res.resume()
        resolve(res.statusCode as number)
      })
      req.on('error', reject)
      req.end()
    })

  it('is the exact path and no other spelling of it', async () => {
    expect(await raw('/metrics')).toBe(200)
    expect(await raw('/metrics?x=1')).toBe(200)
    for (const spelled of ['//v1/metrics', '/v1%2Fa/../metrics', '/v1/../metrics']) {
      expect(await raw(spelled), spelled).not.toBe(200)
    }
  })
})
