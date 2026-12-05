import { beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test'

import { RedisClient } from 'bun'

import { FakeRedis } from '../../cache/tests/__shared__/fake-redis'
import { describeRedisCacheStoreContract } from '../../cache/tests/__shared__/redis-store-contract'
import { describeCacheStoreContract } from '../../cache/tests/__shared__/store-contract'
import { experimental_BunRedisCacheStore } from './redis-cache'
import { experimental_BunRedisLocker } from './redis-lock'

const REDIS_URL = Bun.env.REDIS_URL

setDefaultTimeout(20_000)

type StoreOptions = ConstructorParameters<typeof experimental_BunRedisCacheStore>[1]

describe('bun redis cache store', () => {
  const redis = new FakeRedis()
  const sent: [command: string, args: string[]][] = []

  /**
   * Bun's client over the in-memory stand-in, so the contracts also run without a server.
   */
  const client = {
    incr: (key: string) => redis.incr(key),
    send: async (command: string, args: string[]) => {
      sent.push([command, args])

      return command === 'MGET'
        ? redis.mget(...args)
        : redis.set(args[0]!, args[1]!, { px: Number(args[3]) })
    },
  } as unknown as RedisClient

  function createTestingStore(options: StoreOptions = {}) {
    const prefix = options.prefix ?? `${crypto.randomUUID()}:`
    return { store: new experimental_BunRedisCacheStore(client, { ...options, prefix }), prefix }
  }

  describeCacheStoreContract(() => createTestingStore().store)
  describeRedisCacheStoreContract(createTestingStore, redis)

  it('reads tag versions with MGET and writes entries with SET PX', async () => {
    const { store, prefix } = createTestingStore()

    await store.getOrSet('k', async () => 'v', { tags: ['t'], ttl: 1000.5 })

    expect(sent).toContainEqual(['MGET', [`${prefix}t:t`]])
    expect(sent).toContainEqual(['SET', [`${prefix}e:k`, expect.any(String), 'PX', '1001']])
  })

  it('uses no prefix unless given one', async () => {
    const key = crypto.randomUUID()

    await new experimental_BunRedisCacheStore(client).getOrSet(key, async () => 'v')

    await expect(redis.exists(`e:${key}`)).resolves.toBe(1)
  })
})

describe.skipIf(!REDIS_URL)('bun redis cache store integration', () => {
  const redis = new RedisClient(REDIS_URL)

  // Closing the client here breaks the next file's client on Bun 1.4; the process exit closes it.
  beforeAll(async () => {
    await redis.connect()
  })

  function createTestingStore(options: StoreOptions = {}) {
    const prefix = options.prefix ?? `orpc-bun-redis-cache-store-${crypto.randomUUID()}:`
    return { store: new experimental_BunRedisCacheStore(redis, { ...options, prefix }), prefix }
  }

  describeCacheStoreContract(() => createTestingStore().store)
  describeRedisCacheStoreContract(createTestingStore, {
    exists: async (key) => Number(await redis.exists(key)),
    pttl: (key) => redis.send('PTTL', [key]),
    type: (key) => redis.send('TYPE', [key]),
    set: (key, value) => redis.set(key, value),
    createLocker: (options) => new experimental_BunRedisLocker(redis, options),
  })
})
