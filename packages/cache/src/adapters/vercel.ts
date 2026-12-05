import type { Promisable } from '@orpc/shared'
import { safeEncodeURIComponent } from '@orpc/shared'
import type { RuntimeCache } from '@vercel/functions'
import { getCache } from '@vercel/functions'

import type { CacheEntry, CacheGetOrSetOptions, CacheRevalidateOptions } from '../types'
import type { BaseKeyValueCacheStoreOptions, CacheEnvelope } from './base-key-value'
import { BaseKeyValueCacheStore } from './base-key-value'

interface VercelCacheStoreEnvelope extends CacheEnvelope {
  /**
   * The key the entry belongs to. The Runtime Cache hashes keys to 32 bits
   * by default, so a lookup can land on the entry of another key.
   */
  key: string
}

export interface VercelCacheStoreOptions extends BaseKeyValueCacheStoreOptions {
  /**
   * The Vercel Runtime Cache to use.
   *
   * @default getCache()
   */
  cache?: RuntimeCache | undefined
}

/**
 * Cache store adapter for the Vercel Runtime Cache. Tags are expired
 * natively via `expireTag`, hex-encoded. Outside Vercel, the default
 * `getCache()` falls back to an in-memory cache. A revalidation landing
 * while a fill runs is not detected, since the Runtime Cache has no atomic
 * primitive.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#adapters | Cache Helpers - Adapters}
 */
export class VercelCacheStore extends BaseKeyValueCacheStore {
  private readonly cache: RuntimeCache

  constructor(options: VercelCacheStoreOptions = {}) {
    super(options)
    this.cache = options.cache ?? getCache()
  }

  async revalidate({ tags }: CacheRevalidateOptions): Promise<void> {
    await this.cache.expireTag(tags.map(encodeTag))
  }

  protected async read(key: string): Promise<CacheEntry | undefined> {
    const envelope = (await this.cache.get(key)) as VercelCacheStoreEnvelope | null

    return envelope?.key === key ? this.decode(envelope) : undefined
  }

  protected async fill(
    key: string,
    compute: () => Promisable<unknown>,
    options: CacheGetOrSetOptions,
  ): Promise<CacheEntry> {
    const { envelope, entry, retention } = this.encode(await compute(), options)

    await this.cache.set(key, { ...envelope, key } satisfies VercelCacheStoreEnvelope, {
      // The Runtime Cache sends the name, the key by default, in a header a raw key may not fit.
      name: safeEncodeURIComponent(key).slice(0, 256),
      tags: envelope.tags?.map(encodeTag),
      ttl: Math.ceil(retention / 1000),
    })

    return entry
  }
}

/**
 * The Runtime Cache joins tags with commas into headers and URLs as they
 * are, so they are sent as hex.
 */
function encodeTag(tag: string): string {
  return Array.from(new TextEncoder().encode(tag), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
}
