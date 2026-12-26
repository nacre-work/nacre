import type { QdrantClient } from '@qdrant/js-client-rest'
import { describe, expect, it } from 'vitest'

import { MetadataIndexer } from '../vector/search.js'

describe('the metadata index limit', () => {
  it('holds when many writers arrive at once', async () => {
    const built: string[] = []
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5))
    const client = {
      getCollection: async () => {
        await tick()
        return { payload_schema: {} }
      },
      createPayloadIndex: async (_c: string, args: { field_name: string }) => {
        await tick()
        built.push(args.field_name)
      },
    } as unknown as QdrantClient

    const indexer = new MetadataIndexer(client, 3)
    await Promise.all(Array.from({ length: 20 }, (_, i) => indexer.ensure('c', [`k${String(i)}`])))
    expect(built).toHaveLength(3)
  })
})
