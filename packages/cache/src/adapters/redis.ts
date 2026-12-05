import type { BaseRedisCacheStoreOptions } from './base-redis'
import { BaseRedisCacheStore } from './base-redis'

export interface RedisCacheStoreOptions extends BaseRedisCacheStoreOptions {}

/**
 * The commands the store needs of a `redis` client, so standalone and
 * cluster clients both fit.
 */
export interface RedisCacheStoreClient {
  isOpen: boolean
  connect: () => Promise<unknown>
  get: (key: string) => Promise<unknown>
  set: (
    key: string,
    value: string,
    options: { expiration: { type: 'PX'; value: number } },
  ) => Promise<unknown>
  incr: (key: string) => Promise<unknown>
}

/**
 * Cache store adapter for Redis. Works with both standalone and cluster
 * clients, connecting a closed client on first use, and shares its key and
 * entry format with the other Redis-backed adapters, so any of them can
 * serve the same database.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#adapters | Cache Helpers - Adapters}
 */
export class RedisCacheStore extends BaseRedisCacheStore {
  constructor(
    private readonly redis: RedisCacheStoreClient,
    options: RedisCacheStoreOptions = {},
  ) {
    super(options)
  }

  /**
   * Creates a store with `prefix` appended to this store's prefix, sharing its Redis client and options.
   *
   * @see {@link https://orpc.dev/docs/helpers/cache#adapters | Cache Helpers - Adapters}
   */
  prefix(prefix: string): RedisCacheStore {
    return new RedisCacheStore(this.redis, this.prefixed(prefix))
  }

  protected async getMany(keys: string[]): Promise<unknown[]> {
    const client = await this.client()

    return Promise.all(keys.map((key) => client.get(key)))
  }

  protected async set(key: string, value: string, px: number): Promise<unknown> {
    return (await this.client()).set(key, value, { expiration: { type: 'PX', value: px } })
  }

  protected async increment(key: string): Promise<unknown> {
    return (await this.client()).incr(key)
  }

  private async client(): Promise<RedisCacheStoreClient> {
    if (!this.redis.isOpen) {
      const connecting = this.redis.connect()
      const forget = () => CONNECTING.delete(this.redis)

      CONNECTING.set(this.redis, connecting)
      // Forgotten once settled, so a failed attempt never outlives a client reconnected elsewhere.
      connecting.then(forget, forget)
    }

    await CONNECTING.get(this.redis)

    return this.redis
  }
}

/**
 * The connection each client is opening. A client reads as open once it
 * starts connecting, so every caller waits for this before sending a
 * command, which a cluster client would reject until then.
 */
const CONNECTING = new WeakMap<RedisCacheStoreClient, Promise<unknown>>()
