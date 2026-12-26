import { describe, expect, it, vi } from 'vitest'

import type { Pool } from 'pg'

import { MAX_AUDIT_STRING, withAuditSinks, type AuditEvent } from '@nacre.work/core'

import { PostgresAudit } from '../adapters.js'

const org = '11111111-1111-1111-1111-111111111111'

/** What the writer hands the database. */
async function stored(event: Partial<AuditEvent>): Promise<unknown[]> {
  const query = vi.fn<(text: string, values?: unknown[]) => Promise<{ rows: never[]; rowCount: number }>>(async () => ({ rows: [], rowCount: 0 }))
  const pool = { connect: async () => ({ query, release: () => {} }) } as unknown as Pool
  await withAuditSinks(new PostgresAudit(pool)).write({
    orgId: org,
    actor: 'user:22222222-2222-2222-2222-222222222222',
    action: 'ingest',
    result: 'deny',
    detail: {},
    requestId: 'r',
    ...event,
  })
  return query.mock.calls.find(([text]) => text.includes('INSERT INTO audit_events'))?.[1] as unknown[]
}

describe('a caller string in the access log is bounded', () => {
  const huge = 'x'.repeat(5_000_000)

  it('cuts it in the target and the detail', async () => {
    const values = await stored({ target: { layer: huge }, detail: { layer: huge } })
    for (const json of [values[6], values[8]]) {
      expect((json as string).length).toBeLessThan(MAX_AUDIT_STRING + 100)
    }
  })

  it('bounds many short strings as it does one long one', async () => {
    const layers = new Array<string>(200_000).fill('a'.repeat(100))
    const values = await stored({ target: { layers } })
    expect((values[6] as string).length).toBeLessThanOrEqual(64 * 1024)
  })

  it('records an event whose text jsonb would refuse', async () => {
    const values = await stored({ target: { layer: 'a\u0000b\ud800' }, action: `/v1/documents/${huge}` })
    expect(values[6]).toBe(JSON.stringify({ layer: 'a\ufffdb\ufffd' }))
    expect((values[4] as string).length).toBeLessThan(300)
  })

  it('leaves an ordinary event as it was', async () => {
    const target = { returned_docs: [org], top_k: 10 }
    expect((await stored({ target }))[6]).toBe(JSON.stringify(target))
  })
})
