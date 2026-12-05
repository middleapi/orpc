import { RPCJsonSerializer } from '@orpc/client'
import type { RuntimeCache } from '@vercel/functions'
import { getCache } from '@vercel/functions'

import { describeCacheStoreContract } from '../../tests/__shared__/store-contract'
import { VercelCacheStore } from './vercel'

describe('vercelCacheStore', () => {
  describe('against the in-memory getCache fallback', () => {
    function createTestingStore() {
      return new VercelCacheStore({
        cache: getCache({ namespace: crypto.randomUUID() }),
      })
    }

    describeCacheStoreContract(createTestingStore)

    it('defaults to getCache when no cache is given', async () => {
      const store = new VercelCacheStore()
      const key = crypto.randomUUID()

      await store.getOrSet(key, async () => 'v')

      await expect(store.getOrSet(key, async () => 'other')).resolves.toMatchObject({ output: 'v' })
    })
  })

  describe('against a mocked runtime cache', () => {
    function createMockedCache() {
      const values = new Map<string, unknown>()

      const cache = {
        get: vi.fn(async (key: string) => values.get(key) ?? null),
        set: vi.fn(async (key: string, value: unknown) => {
          values.set(key, value)
        }),
        delete: vi.fn(async (key: string) => {
          values.delete(key)
        }),
        expireTag: vi.fn(async () => {}),
      } satisfies RuntimeCache

      return cache
    }

    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(0)
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('maps ttl + swr to the retention it passes on', async () => {
      const cache = createMockedCache()
      const store = new VercelCacheStore({ cache })

      await store.getOrSet('k', async () => 'v', { tags: ['t'], ttl: 1000, swr: 1000 })

      expect(cache.set).toHaveBeenCalledWith(
        'k',
        expect.objectContaining({ tags: ['t'], expiresAt: 1000, evictAt: 2000 }),
        { name: 'k', tags: ['74'], ttl: 2 },
      )
    })

    it('sends tags as hex, which the Runtime Cache carries intact', async () => {
      const cache = createMockedCache()
      const store = new VercelCacheStore({ cache })

      await store.getOrSet('k', async () => 'v', { tags: ['a,b', 'Đà'] })
      await store.revalidate({ tags: ['a,b'] })

      expect(cache.set).toHaveBeenCalledWith('k', expect.anything(), {
        name: 'k',
        tags: ['612c62', 'c490c3a0'],
        ttl: expect.any(Number),
      })
      expect(cache.expireTag).toHaveBeenCalledWith(['612c62'])
    })

    it('never serves the entry of another key that hashed alike', async () => {
      const cache = createMockedCache()
      const store = new VercelCacheStore({ cache })

      await store.getOrSet('other', async () => 'private')
      cache.get.mockImplementation(async () => cache.set.mock.calls[0]![1] ?? null)

      await expect(store.getOrSet('k', async () => 'v')).resolves.toMatchObject({ output: 'v' })
    })

    it('rounds the retention up to whole seconds', async () => {
      const cache = createMockedCache()
      const store = new VercelCacheStore({ cache })

      await store.getOrSet('k', async () => 'v', { ttl: 1500 })

      expect(cache.set).toHaveBeenCalledWith(
        'k',
        expect.objectContaining({ expiresAt: 1500, evictAt: 1500 }),
        { name: 'k', ttl: 2 },
      )
    })

    it('keeps entries without a ttl for the default retention, and omits unset tags', async () => {
      const cache = createMockedCache()

      await new VercelCacheStore({ cache }).getOrSet('k', async () => 'v')
      expect(cache.set).toHaveBeenCalledWith('k', expect.objectContaining({ tags: undefined }), {
        name: 'k',
        ttl: 30 * 24 * 60 * 60,
      })
    })

    it('names entries so that any key fits in a header, cut to 256 characters', async () => {
      const cache = createMockedCache()
      const store = new VercelCacheStore({ cache })

      await store.getOrSet('東京', async () => 'v')
      await store.getOrSet('k'.repeat(300), async () => 'v')

      expect(cache.set).toHaveBeenCalledWith('東京', expect.anything(), {
        name: '%E6%9D%B1%E4%BA%AC',
        ttl: expect.any(Number),
      })
      expect(cache.set).toHaveBeenCalledWith('k'.repeat(300), expect.anything(), {
        name: 'k'.repeat(256),
        ttl: expect.any(Number),
      })
    })

    it('supports a custom serializer', async () => {
      const cache = createMockedCache()
      const serializer = new RPCJsonSerializer()
      const serializeSpy = vi.spyOn(serializer, 'serializeJson')
      const deserializeSpy = vi.spyOn(serializer, 'deserializeJson')
      const store = new VercelCacheStore({ cache, serializer })

      await store.getOrSet('k', async () => ({ a: 1 }))

      await expect(store.getOrSet('k', async () => 'other')).resolves.toMatchObject({
        output: { a: 1 },
      })
      expect(serializeSpy).toHaveBeenCalled()
      expect(deserializeSpy).toHaveBeenCalled()
    })
  })
})
