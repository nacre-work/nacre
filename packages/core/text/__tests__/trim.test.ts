import { describe, expect, it } from 'vitest'

import { trimTrailing } from '../trim.js'

const CASES: readonly [string, string, string][] = [
  ['https://a.example/', '/', 'https://a.example'],
  ['https://a.example///', '/', 'https://a.example'],
  ['https://a.example', '/', 'https://a.example'],
  ['', '/', ''],
  ['///', '/', ''],
  ['a/b/', '/', 'a/b'],
  ['/a', '/', '/a'],
  ['JBSWY3DP====', '=', 'JBSWY3DP'],
  ['#/consent??', '?', '#/consent'],
]

describe('trimTrailing', () => {
  it.each(CASES)('%j without trailing %j is %j', (text, char, expected) => {
    expect(trimTrailing(text, char)).toBe(expected)
  })

  // The regular expression this replaced took seconds here, quadratically; the
  // bound is two orders of magnitude above what a loop needs and far below that.
  it('is linear on a long run that does not end the string', () => {
    const hostile = `${'/'.repeat(100_000)}x`
    const started = performance.now()
    expect(trimTrailing(hostile, '/')).toBe(hostile)
    expect(trimTrailing(`${hostile}${'/'.repeat(100_000)}`, '/')).toBe(hostile)
    expect(performance.now() - started).toBeLessThan(500)
  })
})
