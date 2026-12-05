import { UpstashLocker } from '@orpc/experimental-lock/upstash'
import { Redis } from '@upstash/redis'

import { FakeRedis } from '../../tests/__shared__/fake-redis'
import { describeRedisCacheStoreContract } from '../../tests/__shared__/redis-store-contract'
import { describeCacheStoreContract } from '../../tests/__shared__/store-contract'
import { UpstashCacheStore } from './upstash'

describe.concurrent('upstash cache store', () => {
  const redis = new FakeRedis(true)

  function createTestingStore(options: ConstructorParameters<typeof UpstashCacheStore>[1] = {}) {
    const prefix = options.prefix ?? `${crypto.randomUUID()}:`
    return { store: new UpstashCacheStore(redis as any, { ...options, prefix }), prefix }
  }

  describeCacheStoreContract(() => createTestingStore().store)
  describeRedisCacheStoreContract(createTestingStore, redis)

  it('reads a hit with tags in one command', async () => {
    const { store, prefix } = createTestingStore()
    await store.getOrSet('k', async () => 'v', { tags: ['t'] })

    const mget = vi.spyOn(redis, 'mget')
    await expect(store.getOrSet('k', async () => 'other', { tags: ['t'] })).resolves.toMatchObject({
      output: 'v',
    })

    // The suite runs concurrently on one client, so other stores' commands are left out.
    expect(mget.mock.calls.filter(([key]) => key!.startsWith(prefix))).toEqual([
      [`${prefix}e:k`, `${prefix}t:t`],
    ])
  })
})

const UPSTASH_REDIS_REST_URL = process.env.UPSTASH_REDIS_REST_URL
const UPSTASH_REDIS_REST_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN

/**
 * These tests depend on a real Upstash redis server — make sure to set the
 * `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` envs.
 */
describe.concurrent(
  'upstash cache store integration',
  {
    // TODO: Upstash is not compatible with Node 26 yet — temporarily disable these tests and revisit in the future.
    skip:
      !UPSTASH_REDIS_REST_URL ||
      !UPSTASH_REDIS_REST_TOKEN ||
      process.versions.node.startsWith('26.'),
    timeout: 20_000,
  },
  () => {
    const redis = new Redis({
      url: UPSTASH_REDIS_REST_URL,
      token: UPSTASH_REDIS_REST_TOKEN,
    })

    function createTestingStore(
      options: ConstructorParameters<typeof UpstashCacheStore>[1] = {},
      client = redis,
    ) {
      const prefix = options.prefix ?? `orpc-upstash-cache-store-${crypto.randomUUID()}:`
      return { store: new UpstashCacheStore(client, { ...options, prefix }), prefix }
    }

    describeCacheStoreContract(() => createTestingStore().store)
    describeRedisCacheStoreContract(createTestingStore, {
      exists: (key) => redis.exists(key),
      pttl: (key) => redis.pttl(key),
      type: (key) => redis.type(key),
      set: (key, value) => redis.set(key, value),
      createLocker: (options) => new UpstashLocker(redis, options),
    })

    it('reads entries when the client does not parse JSON replies', async () => {
      const rawRedis = new Redis({
        url: UPSTASH_REDIS_REST_URL,
        token: UPSTASH_REDIS_REST_TOKEN,
        automaticDeserialization: false,
      })
      const { store } = createTestingStore({}, rawRedis)

      await store.getOrSet('k', async () => ({ a: 1 }), { tags: ['t'], ttl: 60_000 })

      const entry = await store.getOrSet('k', async () => 'other', { tags: ['t'], ttl: 60_000 })
      expect(entry.output).toEqual({ a: 1 })
      expect(entry.tags).toEqual(['t'])
      expect(entry.expiresAt).toBeGreaterThan(Date.now())

      await store.revalidate({ tags: ['t'] })
      await expect(
        store.getOrSet('k', async () => 'refilled', { tags: ['t'] }),
      ).resolves.toMatchObject({ output: 'refilled' })
    })
  },
)
