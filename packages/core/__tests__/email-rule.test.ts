import { describe, expect, it } from 'vitest'

import { looksLikeEmail } from '../provision.js'

// The rule as it was written before it was spelled out, kept here as the
// specification the loop must agree with on every case below.
const AS_WRITTEN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const CASES = [
  'dana@example.test',
  'dana+tag@sub.example.co.uk',
  'a@b.c',
  'a@.b.c',
  'a@b..c',
  'a@b.',
  'a@.b',
  'a@b',
  '@b.c',
  'a@@b.c',
  'a@b@c.d',
  'two words@example.test',
  'dana@example.test ',
  '\tdana@example.test',
  'dana@exa\nmple.test',
  'dana@localhost',
  'Dana',
  '99999999-9999-4999-8999-999999999901',
  '',
  '@',
  '.@.',
  'a@..',
  'a@...',
  'a.b@c.d',
]

describe('looksLikeEmail', () => {
  it.each(CASES)('agrees with the expression it replaced on %j', (value) => {
    expect(looksLikeEmail(value)).toBe(AS_WRITTEN.test(value))
  })

  // The expression's two groups after the `@` could each take a dot, so a run
  // of dots ending in a space tried every split: five seconds at 50,000.
  it('is linear on the input that made the expression quadratic', () => {
    const started = performance.now()
    expect(looksLikeEmail(`a@${'.'.repeat(100_000)} `)).toBe(false)
    expect(looksLikeEmail(`a@${'a.'.repeat(50_000)}@`)).toBe(false)
    expect(performance.now() - started).toBeLessThan(500)
  })
})
