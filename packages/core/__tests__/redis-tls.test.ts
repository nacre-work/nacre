import { createServer, type AddressInfo } from 'node:net'

import { describe, expect, it } from 'vitest'

import { Redis } from '../redis.js'

/**
 * `rediss://` is TLS. Asked of a server that speaks none: what reaches it is
 * what anybody on the path would read.
 */
describe('a rediss URL', () => {
  it('never writes the password in the clear', async () => {
    const heard: Buffer[] = []
    const server = createServer((socket) => {
      socket.on('error', () => {})
      socket.on('data', (chunk: Buffer) => {
        heard.push(chunk)
        // What a plaintext client would take as success.
        socket.end('+OK\r\n+PONG\r\n')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const redis = new Redis({
      url: `rediss://:hunter2-secret@127.0.0.1:${(server.address() as AddressInfo).port}`,
      timeoutMs: 1000,
    })

    try {
      expect(await redis.ping()).toBe(false)
      const sent = Buffer.concat(heard)
      // A TLS handshake record, and nothing of the credential.
      expect(sent[0]).toBe(0x16)
      expect(sent.includes('hunter2-secret')).toBe(false)
    } finally {
      redis.close()
      server.close()
    }
  })

  it('refuses a scheme that would be spoken in plaintext by accident', () => {
    for (const url of ['redis-tls://cache:6380', 'https://cache:6380', 'cache:6379']) {
      expect(() => new Redis({ url }), url).toThrow(/redis/)
    }
  })
})
