import type { Promisable } from '@orpc/shared'
import { isDeepEqual, stringifyJSON, tryOrUndefined } from '@orpc/shared'

import type { CacheEntry, CacheGetOrSetOptions, CacheRevalidateOptions } from '../types'
import type { BaseKeyValueCacheStoreOptions, CacheEnvelope } from './base-key-value'
import { BaseKeyValueCacheStore } from './base-key-value'

interface BaseRedisCacheStoreEnvelope extends CacheEnvelope {
  /**
   * The version each tag had when the fill started, index-aligned with `tags`.
   */
  tagVersions: readonly number[]
}

/**
 * Options shared by every Redis-backed cache store adapter.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#adapters | Cache Helpers - Adapters}
 */
export interface BaseRedisCacheStoreOptions extends BaseKeyValueCacheStoreOptions {
  /**
   * The prefix to use for Redis keys.
   *
   * @default ''
   */
  prefix?: string | undefined
}

/**
 * Base class for Redis-backed cache store adapters, which share one layout:
 * entries under `e:` and tag counters under `t:` after the prefix, and lock
 * keys under `l:` handed to the locker. Each tag is a counter that revalidation increments; an entry
 * records its tags' counters when its fill starts and is dropped once one
 * moved. Tag counters never expire, since expiring one would resurrect stale
 * entries.
 *
 * Extend it and implement the abstract methods to support another Redis client.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#adapters | Cache Helpers - Adapters}
 */
export abstract class BaseRedisCacheStore extends BaseKeyValueCacheStore {
  protected readonly keyPrefix: string
  private readonly entryPrefix: string
  private readonly tagPrefix: string

  constructor(options: BaseRedisCacheStoreOptions = {}) {
    super(options)
    this.keyPrefix = options.prefix ?? ''
    this.lockPrefix = `${this.keyPrefix}l:`
    this.entryPrefix = `${this.keyPrefix}e:`
    this.tagPrefix = `${this.keyPrefix}t:`
  }

  /**
   * The options of a store under a longer prefix that shares this store's serializer, locker, and retention.
   */
  protected prefixed(prefix: string): BaseRedisCacheStoreOptions {
    return {
      serializer: this.serializer,
      locker: this.locker,
      defaultRetention: this.defaultRetention,
      prefix: `${this.keyPrefix}${prefix}`,
    }
  }

  /**
   * Reads string keys, `null` for each missing one (`MGET key [key ...]`).
   * Where a cluster forbids that, one `GET` per key sent together works too.
   * A client that parses JSON replies may resolve with the parsed values.
   */
  protected abstract getMany(keys: string[]): Promise<unknown[]>

  /**
   * Writes a string key expiring after `px` milliseconds (`SET key value PX px`).
   */
  protected abstract set(key: string, value: string, px: number): Promise<unknown>

  /**
   * Increments a counter key (`INCR key`).
   */
  protected abstract increment(key: string): Promise<unknown>

  async revalidate({ tags }: CacheRevalidateOptions): Promise<void> {
    await Promise.all(tags.map((tag) => this.increment(this.tagPrefix + tag)))
  }

  protected async read(
    key: string,
    options: CacheGetOrSetOptions,
  ): Promise<CacheEntry | undefined> {
    const [raw, ...versions] = await this.getMany([
      this.entryPrefix + key,
      ...(options.tags ?? []).map((tag) => this.tagPrefix + tag),
    ])
    const envelope = parseEnvelope(raw)

    return envelope !== undefined && isDeepEqual(versions.map(toVersion), envelope.tagVersions)
      ? this.decode(envelope)
      : undefined
  }

  protected async fill(
    key: string,
    compute: () => Promisable<unknown>,
    options: CacheGetOrSetOptions,
  ): Promise<CacheEntry> {
    const tags = options.tags ?? []
    // `MGET` rejects an empty list of keys.
    const tagVersions = tags.length
      ? (await this.getMany(tags.map((tag) => this.tagPrefix + tag))).map(toVersion)
      : []
    const { envelope, entry, retention } = this.encode(await compute(), options)

    await this.set(
      this.entryPrefix + key,
      stringifyJSON({ ...envelope, tagVersions } satisfies BaseRedisCacheStoreEnvelope),
      retention,
    )

    return entry
  }
}

/**
 * The version a tag counter reply holds, zero for a tag never revalidated.
 */
function toVersion(raw: unknown): number {
  return Number(raw ?? 0)
}

/**
 * The envelope a reply holds, `undefined` when the key is missing or holds
 * something else, so the entry is filled again.
 */
function parseEnvelope(raw: unknown): BaseRedisCacheStoreEnvelope | undefined {
  return tryOrUndefined(() => (typeof raw === 'string' ? JSON.parse(raw) : raw)) ?? undefined
}
