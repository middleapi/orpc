import type { Promisable } from '@orpc/shared'

export interface CacheEntry {
  output: unknown

  /**
   * The tags recorded when the entry was stored, `undefined` when it has none.
   */
  tags: readonly string[] | undefined

  /**
   * The time (unix timestamp in milliseconds) when the entry stops being fresh.
   * `undefined` means the entry never becomes stale.
   */
  expiresAt: number | undefined

  /**
   * The time (unix timestamp in milliseconds) after which the entry is no
   * longer served. `undefined` means it is served indefinitely.
   */
  evictAt: number | undefined
}

export interface CacheGetOrSetOptions {
  /**
   * Tags associated with the entry. Revalidating any of them invalidates the entry.
   *
   * @default []
   */
  tags?: readonly string[] | undefined

  /**
   * Fresh lifetime in milliseconds. `undefined` or `Infinity` means the entry never becomes stale.
   */
  ttl?: number | undefined

  /**
   * Extra stale-while-revalidate window in milliseconds after `ttl`.
   * During this window the store still returns the entry with a past `expiresAt`.
   * Ignored when the entry never becomes stale.
   *
   * @default 0
   */
  swr?: number | undefined

  /**
   * Takes ownership of the refresh of a stale entry, like `ctx.waitUntil` on
   * Cloudflare Workers, so the stale entry is returned at once. The promise
   * rejects when the refresh fails. Without it, a stale hit waits for the
   * refresh, and returns the stale entry when it fails.
   */
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined
}

export interface CacheRevalidateOptions {
  tags: readonly [string, ...string[]]
}

/**
 * Storage contract used by the cache middleware. Implementations own expiry,
 * tag tracking, and how concurrent callers of one key are coalesced.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#basic-usage | Cache Helpers - Basic Usage}
 */
export interface CacheStore {
  /**
   * Encodes any value into a key for `getOrSet`, so equal values share an entry.
   */
  encodeKey(key: unknown): string

  /**
   * Resolves the entry under `key`, filling it with the output of `compute` on
   * a miss. Implementations may coalesce concurrent callers of one key into
   * one fill. A stale entry within `swr` is refreshed, in the background when
   * `waitUntil` is given. An entry stored under other tags than the lookup's,
   * or the same in another order, counts as a miss. A lifetime of zero stores
   * nothing.
   */
  getOrSet(
    key: string,
    compute: () => Promisable<unknown>,
    options?: CacheGetOrSetOptions,
  ): Promise<CacheEntry>

  /**
   * Invalidates every entry associated with any of the given tags.
   */
  revalidate(options: CacheRevalidateOptions): Promise<void>
}

/**
 * The context required by the cache and revalidate middlewares.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#basic-usage | Cache Helpers - Basic Usage}
 */
export interface CacheContext {
  /**
   * The cache store shared by every cached procedure behind one handler.
   */
  'cache/store': CacheStore

  /**
   * Takes ownership of background work such as stale-while-revalidate
   * refreshes, passed to the store as {@link CacheGetOrSetOptions.waitUntil}.
   */
  'cache/waitUntil'?: ((promise: Promise<unknown>) => void) | undefined
}
