import { RedisLocker } from '@orpc/experimental-lock/redis'
import { createClient } from 'redis'

import { FakeRedis } from '../../tests/__shared__/fake-redis'
import { describeRedisCacheStoreContract } from '../../tests/__shared__/redis-store-contract'
import { describeCacheStoreContract } from '../../tests/__shared__/store-contract'
import { RedisCacheStore } from './redis'

const REDIS_URL = process.env.REDIS_URL

describe.concurrent('redis cache store', () => {
  const redis = new FakeRedis()

  function createTestingStore(options: ConstructorParameters<typeof RedisCacheStore>[1] = {}) {
    const prefix = options.prefix ?? `${crypto.randomUUID()}:`
    return { store: new RedisCacheStore(redis as any, { ...options, prefix }), prefix }
  }

  describeCacheStoreContract(() => createTestingStore().store)
  describeRedisCacheStoreContract(createTestingStore, redis)

  it('connects a closed client before its first command', async () => {
    const closed = new FakeRedis()

    // A lookup with tags sends two commands at once, and both wait for the connection.
    await new RedisCacheStore(closed as any).getOrSet('k', async () => 'v', { tags: ['t'] })

    expect(closed.isOpen).toBe(true)
  })

  it('forgets a failed connection attempt, so a client reconnected elsewhere works again', async () => {
    const closed = new FakeRedis()
    const store = new RedisCacheStore(closed as any)
    vi.spyOn(closed, 'connect').mockRejectedValueOnce(new Error('down'))

    await expect(store.getOrSet('k', async () => 'v')).rejects.toThrow('down')

    await closed.connect()
    await expect(store.getOrSet('k', async () => 'v')).resolves.toMatchObject({ output: 'v' })
  })

  it('uses no prefix unless given one', async () => {
    const key = crypto.randomUUID()

    await new RedisCacheStore(redis as any).getOrSet(key, async () => 'v')

    await expect(redis.exists(`e:${key}`)).resolves.toBe(1)
  })
})

describe.concurrent(
  'redis cache store integration',
  {
    skip: !REDIS_URL,
    timeout: 20_000,
  },
  async () => {
    const redis = createClient({
      url: REDIS_URL,
    })

    beforeAll(async () => {
      await redis.connect()
    })

    function createTestingStore(options: ConstructorParameters<typeof RedisCacheStore>[1] = {}) {
      const prefix = options.prefix ?? `orpc-redis-cache-store-${crypto.randomUUID()}:`
      return { store: new RedisCacheStore(redis, { ...options, prefix }), prefix }
    }

    describeCacheStoreContract(() => createTestingStore().store)
    describeRedisCacheStoreContract(createTestingStore, {
      exists: (key) => redis.exists(key),
      pttl: (key) => redis.pTTL(key),
      type: (key) => redis.type(key),
      set: (key, value) => redis.set(key, value),
      createLocker: (options) => new RedisLocker(redis, options),
    })

    it('lazily connects a closed client', async () => {
      const lazyRedis = createClient({ url: REDIS_URL })
      const store = new RedisCacheStore(lazyRedis)

      expect(lazyRedis.isOpen).toBe(false)
      await expect(store.getOrSet(crypto.randomUUID(), async () => 'v')).resolves.toMatchObject({
        output: 'v',
      })
      expect(lazyRedis.isOpen).toBe(true)

      await lazyRedis.destroy()
    })
  },
)
