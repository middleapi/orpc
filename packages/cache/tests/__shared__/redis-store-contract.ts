import type { Locker } from '@orpc/experimental-lock'
import { promiseWithResolvers, sleep, stringifyJSON } from '@orpc/shared'
import { expect, it, vi } from 'vitest'

import type { CacheStore } from '../../src'
import type { BaseRedisCacheStoreOptions } from '../../src/adapters/base-redis'
import { itDropsOutputRevalidatedDuringFill } from './store-contract'

export interface RedisCacheStoreContractClient {
  exists: (key: string) => Promise<number>
  pttl: (key: string) => Promise<number>
  type: (key: string) => Promise<string>
  set: (key: string, value: string) => Promise<unknown>
  /**
   * A locker sharing locks under `prefix` across stores, as `RedisLocker` does.
   */
  createLocker: (options: { prefix: string; ttl: number; timeout: number }) => Locker
}

/**
 * The behavior every Redis-backed store shares, run against one adapter and
 * a client that can inspect the keys it writes. `createStore` applies the
 * given options over a fresh prefix, or the given one.
 */
export function describeRedisCacheStoreContract(
  createStore: (options?: BaseRedisCacheStoreOptions) => {
    store: CacheStore & { prefix: (prefix: string) => CacheStore }
    prefix: string
  },
  redis: RedisCacheStoreContractClient,
): void {
  itDropsOutputRevalidatedDuringFill(() => createStore().store)

  it('creates stores under a longer prefix, sharing the client and options', async () => {
    const { store, prefix } = createStore({ defaultRetention: 60_000 })

    await store.prefix('tenant:').getOrSet('k', async () => 'v')

    await expect(redis.exists(`${prefix}tenant:e:k`)).resolves.toBe(1)
    await expect(redis.pttl(`${prefix}tenant:e:k`)).resolves.toBeLessThanOrEqual(60_000)
    await expect(store.getOrSet('k', async () => 'other')).resolves.toMatchObject({
      output: 'other',
    })
  })

  it('coalesces fills across stores created by prefix', async () => {
    const { store } = createStore()
    const started = promiseWithResolvers<void>()
    const output = promiseWithResolvers<string>()
    const compute = vi.fn(() => {
      started.resolve()
      return output.promise
    })

    const first = store.prefix('tenant:').getOrSet('k', compute)
    await started.promise
    const second = store.prefix('tenant:').getOrSet('k', compute)
    await sleep(50)
    output.resolve('v')

    await expect(first).resolves.toMatchObject({ output: 'v' })
    await expect(second).resolves.toMatchObject({ output: 'v' })
    expect(compute).toHaveBeenCalledTimes(1)
  })

  it('locks under its own key family, apart from entries and tags', async () => {
    const locker = { lock: vi.fn((_key: string, fn: (options: any) => unknown) => fn({})) }
    const { store, prefix } = createStore({ locker: locker as any })

    await store.getOrSet('k', async () => 'v')

    expect(locker.lock).toHaveBeenCalledWith(`${prefix}l:k`, expect.any(Function), undefined)
  })

  it('never makes stores under different prefixes wait on each other for a shared locker', async () => {
    const locker = redis.createLocker({
      prefix: `${crypto.randomUUID()}:`,
      ttl: 5000,
      timeout: 5000,
    })
    const { store: first } = createStore({ locker })
    const { store: second } = createStore({ locker })
    const started = promiseWithResolvers<void>()
    const held = promiseWithResolvers<string>()

    const holder = first.getOrSet('k', () => {
      started.resolve()
      return held.promise
    })
    await started.promise

    await expect(second.getOrSet('k', async () => 'second')).resolves.toMatchObject({
      output: 'second',
    })
    held.resolve('first')
    await expect(holder).resolves.toMatchObject({ output: 'first' })
  })

  it('expires entries without a ttl after the default retention', async () => {
    const { store, prefix } = createStore({ defaultRetention: 60_000 })

    await store.getOrSet('k', async () => 'v')
    await store.getOrSet('infinite-ttl', async () => 'v', { ttl: Infinity })
    // A ttl long enough that round trips to a remote server cannot use it up before `pttl` runs.
    await store.getOrSet('infinite-swr', async () => 'v', { ttl: 10_000, swr: Infinity })

    for (const key of ['k', 'infinite-ttl']) {
      const pttl = await redis.pttl(`${prefix}e:${key}`)
      expect(pttl).toBeGreaterThan(0)
      expect(pttl).toBeLessThanOrEqual(60_000)
    }

    // Stale without an end: the default retention follows the ttl.
    const pttl = await redis.pttl(`${prefix}e:infinite-swr`)
    expect(pttl).toBeGreaterThan(60_000)
    expect(pttl).toBeLessThanOrEqual(70_000)

    await expect(
      store.getOrSet('infinite-ttl', async () => 'other', { ttl: Infinity }),
    ).resolves.toMatchObject({ output: 'v', expiresAt: undefined })
  })

  it('fills again at ttl without swr, and serves stale within the swr window while refreshing', async () => {
    const { store } = createStore()

    await store.getOrSet('no-swr', async () => 'v', { ttl: 100 })
    await store.getOrSet('swr', async () => 'v', { ttl: 100, swr: 10_000 })

    await sleep(150)

    await expect(
      store.getOrSet('no-swr', async () => 'refilled', { ttl: 100 }),
    ).resolves.toMatchObject({ output: 'refilled' })

    // The refreshed entry gets a ttl no round trip to a remote server can use up.
    const waitUntil = vi.fn()
    const stale = await store.getOrSet('swr', async () => 'fresh', {
      ttl: 60_000,
      swr: 10_000,
      waitUntil,
    })
    expect(stale.output).toBe('v')
    expect(stale.expiresAt).toBeLessThanOrEqual(Date.now())

    expect(waitUntil).toHaveBeenCalledTimes(1)
    await waitUntil.mock.calls[0]![0]

    const fresh = await store.getOrSet('swr', async () => 'other', { ttl: 60_000, swr: 10_000 })
    expect(fresh.output).toBe('fresh')
    expect(fresh.expiresAt).toBeGreaterThan(stale.expiresAt!)
  })

  it('stores entries with a fractional lifetime, and nothing for an empty one', async () => {
    const { store, prefix } = createStore()

    await store.getOrSet('fraction', async () => 'v', { ttl: 1000.5, swr: 0.25 })
    await expect(
      store.getOrSet('fraction', async () => 'other', { ttl: 1000.5, swr: 0.25 }),
    ).resolves.toMatchObject({ output: 'v' })

    await expect(store.getOrSet('empty', async () => 'v', { ttl: 0 })).resolves.toMatchObject({
      output: 'v',
    })
    expect(await redis.exists(`${prefix}e:empty`)).toBe(0)
  })

  it('stores entries as strings and tag counters under the prefixed key families', async () => {
    const { store, prefix } = createStore()

    await store.getOrSet('k', async () => 'v', { tags: ['t'] })
    await expect(redis.type(`${prefix}e:k`)).resolves.toBe('string')
    await expect(redis.exists(`${prefix}t:t`)).resolves.toBe(0)

    await store.revalidate({ tags: ['t'] })
    await expect(redis.type(`${prefix}t:t`)).resolves.toBe('string')
  })

  it('evicts entries past evictAt that the server still holds', async () => {
    const { store, prefix } = createStore()

    await redis.set(
      `${prefix}e:k`,
      stringifyJSON({ output: { json: 'v' }, expiresAt: 1, evictAt: 1, tagVersions: [] })!,
    )

    await expect(store.getOrSet('k', async () => 'refilled')).resolves.toMatchObject({
      output: 'refilled',
      expiresAt: undefined,
    })
  })

  it('fills again over entries it cannot read', async () => {
    const { store, prefix } = createStore()

    await redis.set(`${prefix}e:broken`, 'not json')

    await redis.set(`${prefix}e:shapeless`, stringifyJSON({ tagVersions: [] })!)

    await expect(store.getOrSet('broken', async () => 'v')).resolves.toMatchObject({ output: 'v' })
    await expect(store.getOrSet('shapeless', async () => 'v')).resolves.toMatchObject({
      output: 'v',
    })
  })

  it('lets a waiter on a shared locker fill once its wait times out', async () => {
    const lockPrefix = `${crypto.randomUUID()}:`
    const { store: first, prefix } = createStore({
      locker: redis.createLocker({ prefix: lockPrefix, ttl: 5000, timeout: 5000 }),
    })
    const { store: second } = createStore({
      prefix,
      locker: redis.createLocker({ prefix: lockPrefix, ttl: 5000, timeout: 300 }),
    })
    const started = promiseWithResolvers<void>()
    const held = promiseWithResolvers<string>()

    const holder = first.getOrSet('k', () => {
      started.resolve()
      return held.promise
    })
    await started.promise
    let settled = false
    const waiter = second
      .getOrSet('k', async () => 'waiter')
      .finally(() => {
        settled = true
      })
    await sleep(100)
    expect(settled).toBe(false)
    await expect(waiter).resolves.toMatchObject({ output: 'waiter' })

    held.resolve('held')
    await expect(holder).resolves.toMatchObject({ output: 'held' })
  })

  it('serves a shared-locker waiter the entry the holder stored', async () => {
    const lockPrefix = `${crypto.randomUUID()}:`
    const { store: first, prefix } = createStore({
      locker: redis.createLocker({ prefix: lockPrefix, ttl: 5000, timeout: 5000 }),
    })
    const { store: second } = createStore({
      prefix,
      locker: redis.createLocker({ prefix: lockPrefix, ttl: 5000, timeout: 5000 }),
    })
    const started = promiseWithResolvers<void>()
    const held = promiseWithResolvers<string>()

    const holder = first.getOrSet('k', () => {
      started.resolve()
      return held.promise
    })
    await started.promise
    const waiterFill = vi.fn(async () => 'waiter')
    const waiter = second.getOrSet('k', waiterFill)
    await sleep(100)

    held.resolve('held')
    await expect(holder).resolves.toMatchObject({ output: 'held' })
    await expect(waiter).resolves.toMatchObject({ output: 'held' })
    expect(waiterFill).not.toHaveBeenCalled()
  })
}
