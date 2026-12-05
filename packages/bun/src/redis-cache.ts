import type { BaseRedisCacheStoreOptions } from '@orpc/experimental-cache/base-redis'
import { BaseRedisCacheStore } from '@orpc/experimental-cache/base-redis'
import type { RedisClient } from 'bun'

export interface experimental_BunRedisCacheStoreOptions extends BaseRedisCacheStoreOptions {}

/**
 * Cache store adapter for Bun's built-in Redis client. Shares its key and
 * entry format with `RedisCacheStore`, so both can serve the same database.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#adapters | Cache Helpers - Adapters}
 */
export class experimental_BunRedisCacheStore extends BaseRedisCacheStore {
  constructor(
    private readonly redis: RedisClient,
    options: experimental_BunRedisCacheStoreOptions = {},
  ) {
    super(options)
  }

  /**
   * Creates a store with `prefix` appended to this store's prefix, sharing its Redis client and options.
   *
   * @see {@link https://orpc.dev/docs/helpers/cache#adapters | Cache Helpers - Adapters}
   */
  prefix(prefix: string): experimental_BunRedisCacheStore {
    return new experimental_BunRedisCacheStore(this.redis, this.prefixed(prefix))
  }

  protected getMany(keys: string[]): Promise<unknown[]> {
    return this.redis.send('MGET', keys) as Promise<unknown[]>
  }

  protected set(key: string, value: string, px: number): Promise<unknown> {
    return this.redis.send('SET', [key, value, 'PX', String(px)])
  }

  protected increment(key: string): Promise<unknown> {
    return this.redis.incr(key)
  }
}
