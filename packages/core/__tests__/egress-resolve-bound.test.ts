import { describe, expect, it } from 'vitest'

import { admitEmbeddingEndpoint, MAX_RESOLVING, type AddressResolver } from '../egress.js'

describe('resolving a tenant endpoint', () => {
  it('gives up on a slow name, and never holds more than its share of lookups', async () => {
    const release: (() => void)[] = []
    let calls = 0
    const stuck: AddressResolver = () => {
      calls += 1
      return new Promise((resolve) => release.push(() => resolve([{ address: '93.184.216.34' }])))
    }

    const answers = await Promise.all(
      Array.from({ length: 10 }, () => admitEmbeddingEndpoint('https://slow.example', [], stuck, 20)),
    )
    expect(answers.every((a) => a !== 'ok')).toBe(true)
    expect(calls).toBe(MAX_RESOLVING)

    // A deadline passing frees nothing: the threads are still held.
    await admitEmbeddingEndpoint('https://slow.example', [], stuck, 20)
    expect(calls).toBe(MAX_RESOLVING)

    for (const done of release.splice(0)) done()
    await new Promise((resolve) => setImmediate(resolve))
    const after = admitEmbeddingEndpoint('https://slow.example', [], stuck, 1000)
    await new Promise((resolve) => setImmediate(resolve))
    for (const done of release.splice(0)) done()
    expect(await after).toBe('ok')
  })
})
