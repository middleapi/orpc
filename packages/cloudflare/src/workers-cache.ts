import { RPCJsonSerializer } from '@orpc/client'
import type {
  CacheEntry,
  CacheGetOrSetOptions,
  CacheRevalidateOptions,
  CacheStore,
} from '@orpc/experimental-cache'
import { createCacheEntry, encodeCacheKey } from '@orpc/experimental-cache'
import type { Promisable, Public } from '@orpc/shared'
import { encodeCacheTag } from '@orpc/shared'
import * as workers from 'cloudflare:workers'

export interface experimental_WorkersCacheStoreOptions {
  /**
   * The Workers Caching purge surface, such as `ctx.cache`.
   *
   * @default cache from `cloudflare:workers`
   */
  cache?: Pick<typeof workers.cache, 'purge'> | undefined

  /**
   * Serializer for keys. Nothing is stored under them; they only identify a lookup.
   *
   * @default RPCJsonSerializer
   */
  serializer?: Public<RPCJsonSerializer> | undefined
}

/**
 * Purge-only cache store for Cloudflare Workers Caching. Responses are cached
 * in front of the Worker through `Cache-Control` and `Cache-Tag` headers (see
 * the `CacheHandlerPlugin` `headers` option), so `getOrSet` always fills and
 * stores nothing; `revalidate` purges the tags through Workers Caching.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#adapters | Cache Helpers - Adapters}
 */
export class experimental_WorkersCacheStore implements CacheStore {
  private readonly cache: Pick<typeof workers.cache, 'purge'>
  private readonly serializer: Public<RPCJsonSerializer>

  constructor(options: experimental_WorkersCacheStoreOptions = {}) {
    this.cache = options.cache ?? workers.cache
    this.serializer = options.serializer ?? new RPCJsonSerializer()
  }

  encodeKey(key: unknown): string {
    return encodeCacheKey(key, this.serializer)
  }

  async getOrSet(
    _key: string,
    compute: () => Promisable<unknown>,
    options: CacheGetOrSetOptions = {},
  ): Promise<CacheEntry> {
    return createCacheEntry(await compute(), options)
  }

  async revalidate({ tags }: CacheRevalidateOptions): Promise<void> {
    if (typeof this.cache.purge !== 'function') {
      throw new TypeError(
        'experimental_WorkersCacheStore cannot purge tags: Workers Caching is not enabled. Set `"cache": { "enabled": true }` in your wrangler configuration.',
      )
    }

    const result = await this.cache.purge({
      tags: tags.map(encodeCacheTag),
    })

    if (!result.success) {
      const messages = result.errors.map((error) => error.message).join('; ')

      throw new Error(`experimental_WorkersCacheStore failed to purge tags: ${messages}`)
    }
  }
}
