import type { RPCJsonSerialization } from '@orpc/client'
import { RPCJsonSerializer } from '@orpc/client'
import type { Locker, LockOptions } from '@orpc/experimental-lock'
import { LockTimeoutError } from '@orpc/experimental-lock'
import { MemoryLocker } from '@orpc/experimental-lock/memory'
import type { Promisable, Public } from '@orpc/shared'
import { isDeepEqual, tryOrUndefined } from '@orpc/shared'

import type { CacheEntry, CacheGetOrSetOptions, CacheRevalidateOptions, CacheStore } from '../types'
import { createCacheEntry, encodeCacheKey, isCacheEntryEvicted, isCacheEntryStale } from '../utils'

/**
 * What a backend stores for an entry: the output serialized for JSON, the
 * tags, and the lifetime.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#adapters | Cache Helpers - Adapters}
 */
export interface CacheEnvelope extends Omit<CacheEntry, 'output'> {
  output: RPCJsonSerialization
}

export interface BaseKeyValueCacheStoreOptions {
  /**
   * Serializer for keys and cached outputs.
   *
   * @default RPCJsonSerializer
   */
  serializer?: Public<RPCJsonSerializer> | undefined

  /**
   * Coalesces concurrent fills of one key. The default locks within the
   * process; a shared locker such as `RedisLocker` coalesces across processes.
   *
   * @default new MemoryLocker({ ttl: 60_000 })
   */
  locker?: Locker | undefined

  /**
   * In milliseconds. Entries without a finite lifetime are dropped after
   * this long, and a stale window without an end lasts this long, so
   * entries nothing reads again do not stay in the backend forever. Must
   * be finite.
   *
   * @default 30 days
   */
  defaultRetention?: number | undefined
}

/**
 * Cache store over a key-value backend, coalescing concurrent fills of one
 * key through a locker. Subclasses read and fill entries by their key,
 * storing outputs as envelopes.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#adapters | Cache Helpers - Adapters}
 */
export abstract class BaseKeyValueCacheStore implements CacheStore {
  protected readonly serializer: Public<RPCJsonSerializer>
  protected readonly locker: Locker
  protected readonly defaultRetention: number

  /**
   * Prepended to lock keys, so stores sharing a locker keep their locks apart.
   */
  protected lockPrefix = ''

  constructor(options: BaseKeyValueCacheStoreOptions = {}) {
    this.serializer = options.serializer ?? new RPCJsonSerializer()
    this.locker = options.locker ?? new MemoryLocker({ ttl: 60_000 })
    this.defaultRetention = options.defaultRetention ?? 30 * 24 * 60 * 60 * 1000

    if (!Number.isFinite(this.defaultRetention)) {
      throw new TypeError('`defaultRetention` must be a finite number of milliseconds.')
    }
  }

  encodeKey(key: unknown): string {
    return encodeCacheKey(key, this.serializer)
  }

  async getOrSet(
    key: string,
    compute: () => Promisable<unknown>,
    options: CacheGetOrSetOptions = {},
  ): Promise<CacheEntry> {
    // Backends reject writes that keep nothing, so such a lifetime skips the store. So does `NaN`.
    if (!(this.retention(options) > 0)) {
      return createCacheEntry(await compute(), options)
    }

    const fill = () => this.fill(key, compute, options)
    const read = async () => {
      const entry = await this.read(key, options)

      return entry === undefined ||
        isCacheEntryEvicted(entry) ||
        !isDeepEqual(entry.tags ?? [], options.tags ?? [])
        ? undefined
        : entry
    }

    const entry = await read()

    if (entry === undefined) {
      return this.lock(key, async () => (await read()) ?? fill(), fill)
    }

    if (isCacheEntryStale(entry)) {
      // A held lock means a refresh is already running, so this one is skipped.
      const refresh = this.lock(
        key,
        async () => {
          const current = await read()

          return current === undefined || isCacheEntryStale(current) ? fill() : current
        },
        () => undefined,
        { timeout: 0 },
      )

      if (!options.waitUntil) {
        // Nothing keeps a background refresh alive, so it is awaited, and the stale entry stands in when it fails.
        return (await refresh.catch(() => undefined)) ?? entry
      }

      options.waitUntil(refresh)
    }

    return entry
  }

  abstract revalidate(options: CacheRevalidateOptions): Promise<void>

  /**
   * Reads the entry under `key`, dropping it when it was revalidated.
   * `options` are those of the lookup, so a backend can fetch what it needs
   * to validate the entry alongside it. An entry stored under other tags
   * than the lookup's is never served, so it may be returned or dropped.
   */
  protected abstract read(
    key: string,
    options: CacheGetOrSetOptions,
  ): Promisable<CacheEntry | undefined>

  /**
   * Runs `compute` and stores its output. A store that tracks tag versions
   * captures them before it runs, so a revalidation that lands during it
   * still invalidates the entry. Only called for lifetimes that retain the entry.
   */
  protected abstract fill(
    key: string,
    compute: () => Promisable<unknown>,
    options: CacheGetOrSetOptions,
  ): Promise<CacheEntry>

  /**
   * Restores the entry a backend stored as an envelope, `undefined` when it
   * cannot be read, so the entry is filled again.
   */
  protected decode(envelope: CacheEnvelope): CacheEntry | undefined {
    return tryOrUndefined(() => ({
      output: this.serializer.deserializeJson(envelope.output),
      tags: envelope.tags,
      expiresAt: envelope.expiresAt,
      evictAt: envelope.evictAt,
    }))
  }

  /**
   * Builds the envelope storing `output`, with the entry to return and its
   * `retention`. An entry without a finite lifetime is kept for the default
   * retention. Throws on blobs, which a hit could not give back.
   */
  protected encode(
    output: unknown,
    options: CacheGetOrSetOptions,
  ): { envelope: CacheEnvelope; entry: CacheEntry; retention: number } {
    const retention = this.retention(options)
    const created = createCacheEntry(output, options)
    const entry = { ...created, evictAt: created.evictAt ?? Date.now() + retention }
    const { json, meta, blobs } = this.serializer.serializeJson(output)

    if (blobs?.length) {
      throw new TypeError('Cached outputs cannot contain Blob or File values.')
    }

    return { envelope: { ...entry, output: { json, meta } }, entry, retention }
  }

  /**
   * How long the backend keeps an entry, in whole milliseconds. The default
   * retention stands in for a window without an end.
   */
  private retention({ ttl = Infinity, swr = 0 }: CacheGetOrSetOptions): number {
    if (ttl === Infinity) {
      return Math.ceil(this.defaultRetention)
    }

    return Math.ceil(ttl + (swr === Infinity ? this.defaultRetention : swr))
  }

  /**
   * Runs `fn` under the key's lock, or `onTimeout` when the lock is not acquired in time.
   */
  private async lock<T, U>(
    key: string,
    fn: () => Promise<T>,
    onTimeout: () => Promisable<U>,
    options?: LockOptions,
  ): Promise<T | U> {
    let acquired = false

    try {
      return await this.locker.lock(
        this.lockPrefix + key,
        () => {
          acquired = true
          return fn()
        },
        options,
      )
    } catch (error) {
      // Once acquired, a lock timeout comes from inside `fn`, not from this lock.
      if (error instanceof LockTimeoutError && !acquired) {
        return onTimeout()
      }

      throw error
    }
  }
}
