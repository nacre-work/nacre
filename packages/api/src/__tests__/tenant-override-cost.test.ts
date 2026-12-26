import { describe, expect, it } from 'vitest'

import { findTenantOverride } from '../auth.js'

const nest = (levels: number, leaf: unknown): unknown => {
  let value = leaf
  for (let i = 0; i < levels; i += 1) value = { a: value }
  return value
}

describe('the tenant-override scan', () => {
  it('walks a body nested past the call stack', () => {
    expect(findTenantOverride(nest(200_000, 1))).toBeUndefined()
    expect(findTenantOverride(nest(200_000, { org_id: 'x' }))?.endsWith('a.a.org_id')).toBe(true)
  })

  it('does not build a path for an entry it does not refuse', () => {
    // Depth times breadth is 2e9 element copies for the version that did.
    const body = nest(2_000, new Array<number>(1_000_000).fill(0))
    expect(findTenantOverride(body)).toBeUndefined()
  }, 5_000)

  it('still names where the field is', () => {
    expect(findTenantOverride({ metadata: [{ ok: 1 }, { tenant: 1 }] })).toBe('metadata.1.tenant')
    expect(findTenantOverride({ a: null, b: 'org_id' })).toBeUndefined()
  })
})
