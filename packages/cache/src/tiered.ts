import type { Promisable } from '@orpc/shared'

import type { CacheEntry, CacheGetOrSetOptions, CacheRevalidateOptions, CacheStore } from './types'

export interface TieredCacheStoreTier {
  store: CacheStore

  /**
   * Caps `ttl` in this tier.
   */
  ttl?: number | undefined

  /**
   * Caps `swr` in this tier.
   */
  swr?: number | undefined
}

/**
 * A tier with another behind it. Its `ttl` cap is required: it bounds how
 * long the tier keeps serving its copy after the entry behind it changed,
 * such as when another instance revalidated it.
 */
export interface TieredCacheStoreFrontTier extends TieredCacheStoreTier {
  ttl: number

  /**
   * Caps `swr` in this tier, which serves nothing stale without it.
   *
   * @default 0
   */
  swr?: number | undefined
}

/**
 * Cache store layering several stores front to back, such as memory in front
 * of Redis. A miss fills from the next tier, and a revalidation reaches every
 * tier. Each tier measures `ttl` from when it stored its copy.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#tiered-store | Cache Helpers - Tiered Store}
 */
export class TieredCacheStore implements CacheStore {
  constructor(
    private readonly tiers: readonly [...TieredCacheStoreFrontTier[], TieredCacheStoreTier],
  ) {}

  encodeKey(key: unknown): string {
    return this.tiers[0]!.store.encodeKey(key)
  }

  getOrSet(
    key: string,
    compute: () => Promisable<unknown>,
    options: CacheGetOrSetOptions = {},
  ): Promise<CacheEntry> {
    return this.getOrSetFrom(0, key, compute, options)
  }

  async revalidate(options: CacheRevalidateOptions): Promise<void> {
    // Back to front, so a front tier never refills from a tier not yet revalidated.
    for (let index = this.tiers.length - 1; index >= 0; index--) {
      await this.tiers[index]!.store.revalidate(options)
    }
  }

  private getOrSetFrom(
    index: number,
    key: string,
    compute: () => Promisable<unknown>,
    options: CacheGetOrSetOptions,
  ): Promise<CacheEntry> {
    const { store, ttl, swr } = this.tiers[index]!
    const isLast = index + 1 === this.tiers.length
    const next = isLast
      ? compute
      : async () => (await this.getOrSetFrom(index + 1, key, compute, options)).output

    return store.getOrSet(key, next, {
      ...options,
      ttl: Math.min(options.ttl ?? Infinity, ttl ?? Infinity),
      swr: Math.min(options.swr ?? 0, swr ?? (isLast ? Infinity : 0)),
    })
  }
}
