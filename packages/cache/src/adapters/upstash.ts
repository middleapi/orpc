import type { Redis } from '@upstash/redis'

import type { BaseRedisCacheStoreOptions } from './base-redis'
import { BaseRedisCacheStore } from './base-redis'

export interface UpstashCacheStoreOptions extends BaseRedisCacheStoreOptions {}

/**
 * Cache store adapter for Upstash Redis. Shares its key and entry format with
 * `RedisCacheStore`, so both can serve the same database.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#adapters | Cache Helpers - Adapters}
 */
export class UpstashCacheStore extends BaseRedisCacheStore {
  constructor(
    private readonly redis: Redis,
    options: UpstashCacheStoreOptions = {},
  ) {
    super(options)
  }

  /**
   * Creates a store with `prefix` appended to this store's prefix, sharing its Redis client and options.
   *
   * @see {@link https://orpc.dev/docs/helpers/cache#adapters | Cache Helpers - Adapters}
   */
  prefix(prefix: string): UpstashCacheStore {
    return new UpstashCacheStore(this.redis, this.prefixed(prefix))
  }

  protected getMany(keys: string[]): Promise<unknown[]> {
    return this.redis.mget(...keys)
  }

  protected set(key: string, value: string, px: number): Promise<unknown> {
    return this.redis.set(key, value, { px })
  }

  protected increment(key: string): Promise<unknown> {
    return this.redis.incr(key)
  }
}
