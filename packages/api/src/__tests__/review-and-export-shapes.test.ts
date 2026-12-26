import type { IncomingMessage } from 'node:http'

import { describe, expect, it } from 'vitest'

import { skillReview } from '../admin-writes.js'
import { toCsv } from '../audit-export.js'
import { clientSource } from '../source.js'

describe('a skill proposal shows what it would write', () => {
  it('writes out characters a screen does not draw', () => {
    const [detail] = skillReview({ 'SKILL.md': 'read\u202Eme\u{E0041}' }) ?? []
    expect(detail?.value).toBe('read⟨U+202E⟩me⟨U+E0041⟩')
  })
})

describe('a CSV export', () => {
  it('guards a formula after a separator a spreadsheet may split on', () => {
    const csv = toCsv([{ actor: 'x;=1+1;', action: 'y\t@z' } as never])
    expect(csv).not.toMatch(/[;\t][=@]/)
  })
})

describe('the client behind a proxy', () => {
  const from = (xff: string) =>
    clientSource({ headers: { 'x-forwarded-for': xff }, socket: {} } as unknown as IncomingMessage, { trustProxy: 1 })

  it('is the address without its port', () => {
    expect(from('203.0.113.7:5678')).toBe('203.0.113.7')
    expect(from('[2001:db8::1]:443')).toBe(from('2001:db8::2'))
  })

  it('is a bounded key when it is not an address', () => {
    expect((from(`${'a'.repeat(5000)}::`) as string).length).toBeLessThan(48)
  })
})
