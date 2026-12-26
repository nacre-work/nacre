import { describe, expect, it } from 'vitest'

import { chunk, DEFAULT_CHUNK_CONFIG } from '../chunk.js'

/**
 * The boundary search costs what one chunk costs, not what the document does.
 *
 * Asked by counting what `lastIndexOf` is handed rather than by a clock: a
 * timing assertion is a claim about the runner.
 */
describe('chunking a document with no paragraph breaks', () => {
  it('never searches more than one window for a separator', () => {
    const real = String.prototype.lastIndexOf
    let widest = 0
    String.prototype.lastIndexOf = function (this: string, needle: string, from?: number): number {
      // How far back the search may walk: from where it starts to offset 0.
      widest = Math.max(widest, Math.min(from ?? this.length, this.length))
      return real.call(this, needle, from)
    }
    try {
      chunk('word '.repeat(40_000))
    } finally {
      String.prototype.lastIndexOf = real
    }
    expect(widest).toBeGreaterThan(0)
    expect(widest).toBeLessThanOrEqual(DEFAULT_CHUNK_CONFIG.size)
  })

  it('cuts where it did before', () => {
    const chunks = chunk('a. b '.repeat(10), { size: 12, overlap: 0, strategy: 'recursive' })
    expect(chunks.map((c) => c.text)).toEqual(['a. b a.', 'b a. b a.', 'b a. b a.', 'b a. b a.', 'b a. b a. b'])
  })
})
