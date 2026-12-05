import type { RPCJsonSerializer } from '@orpc/client'
import type { Public } from '@orpc/shared'
import { deepSortKeys, stringifyJSON } from '@orpc/shared'

import type { CacheEntry, CacheGetOrSetOptions } from './types'

/**
 * Encodes a cache key into a stable string, for a store's `encodeKey`.
 * Strings are used as they are, unless shaped
 * like an encoded key; other values are serialized and canonicalized, so
 * structurally equal keys encode identically. Throws on blobs, which cannot
 * be encoded.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#adapters | Cache Helpers - Adapters}
 */
export function encodeCacheKey(key: unknown, serializer: Public<RPCJsonSerializer>): string {
  if (typeof key === 'string' && (!key.startsWith('{') || !key.endsWith('}'))) {
    return key
  }

  const { json, meta, blobs } = serializer.serializeJson(key)

  if (blobs?.length) {
    throw new TypeError('Cache keys cannot contain Blob or File values. Set a `key` without them.')
  }

  // Sorted by path only, and stably: types stacked on one path keep their order.
  const sortedMeta = meta?.map(([type, ...path]) => [stringifyJSON(path), type] as const)
  // oxlint-disable-next-line unicorn/no-array-sort
  sortedMeta?.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

  return stringifyJSON({ j: deepSortKeys(json), m: sortedMeta })
}

/**
 * Whether the entry is past its fresh lifetime.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#adapters | Cache Helpers - Adapters}
 */
export function isCacheEntryStale(entry: CacheEntry): boolean {
  return entry.expiresAt !== undefined && Date.now() >= entry.expiresAt
}

/**
 * Whether the entry is past the window it may still be served in.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#adapters | Cache Helpers - Adapters}
 */
export function isCacheEntryEvicted(entry: CacheEntry): boolean {
  return entry.evictAt !== undefined && Date.now() >= entry.evictAt
}

/**
 * Builds the entry holding `output` under the given options. A time that
 * never comes is `undefined`, which survives JSON.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#adapters | Cache Helpers - Adapters}
 */
export function createCacheEntry(
  output: unknown,
  { tags, ttl = Infinity, swr = 0 }: CacheGetOrSetOptions,
): CacheEntry {
  const now = Date.now()

  return {
    output,
    tags: tags?.length ? [...tags] : undefined,
    expiresAt: ttl === Infinity ? undefined : now + ttl,
    evictAt: ttl + swr === Infinity ? undefined : now + ttl + swr,
  }
}
