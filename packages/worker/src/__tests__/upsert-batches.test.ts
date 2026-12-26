import type { QdrantClient } from '@qdrant/js-client-rest'
import { describe, expect, it } from 'vitest'

import { QdrantVectorWriter, UPSERT_BATCH } from '../adapters.js'

const document = (n: number) => ({
  orgId: 'o',
  collection: 'c',
  layerId: 'l',
  documentId: 'd',
  vectorName: 'v',
  metadata: {},
  points: Array.from({ length: n }, (_, i) => ({
    pointId: `p${String(i)}`,
    ordinal: i,
    vector: [1],
    sparse: { indices: [], values: [] },
    docId: 'd',
  })),
})

describe('a large document in the index', () => {
  it('is written in batches, and a refused batch takes the earlier ones back', async () => {
    const sizes: number[] = []
    const removed: unknown[] = []
    let refuseAfter = Infinity
    const client = {
      upsert: async (_c: string, args: { points: unknown[] }) => {
        if (sizes.length >= refuseAfter) throw new Error('too large')
        sizes.push(args.points.length)
      },
      delete: async (_c: string, args: { points?: unknown[] }) => void (args.points && removed.push(...args.points)),
    } as unknown as QdrantClient
    // Only the write itself is under test.
    const writer = new QdrantVectorWriter(client) as unknown as {
      upsertPoints(input: ReturnType<typeof document>): Promise<void>
    }

    await writer.upsertPoints(document(UPSERT_BATCH * 2 + 1))
    expect(sizes).toEqual([UPSERT_BATCH, UPSERT_BATCH, 1])

    sizes.length = 0
    refuseAfter = 1
    await expect(writer.upsertPoints(document(UPSERT_BATCH + 1))).rejects.toThrow('too large')
    expect(removed).toHaveLength(UPSERT_BATCH)
  })
})
