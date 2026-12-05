import { afterAll, describe, expect, it } from 'bun:test'

import type { CacheStore } from '@orpc/experimental-cache'
import { RedisCacheStore } from '@orpc/experimental-cache/redis'
import { RedisLocker } from '@orpc/experimental-lock/redis'
import { promiseWithResolvers, sleep } from '@orpc/shared'
import { RedisClient } from 'bun'
import { createClient } from 'redis'

import { experimental_BunRedisCacheStore } from '../src/redis-cache'
import { experimental_BunRedisLocker } from '../src/redis-lock'

const REDIS_URL = Bun.env.REDIS_URL

/**
 * These tests require a real Redis server. Set `REDIS_URL` before running them.
 *
 * When adding new tests, always use unique keys to avoid conflicts with other cases.
 *
 * All adapters must connect to the same server.
 */
const stores: Array<{ name: string; store: CacheStore }> = []
const prefix = `redis-adapters:${crypto.randomUUID()}:`
const lockPrefix = `${prefix}lock:`

if (REDIS_URL) {
  const redis = createClient({ url: REDIS_URL })
  const bunRedis = new RedisClient(REDIS_URL)

  afterAll(() => {
    void redis.close()
    bunRedis.close()
  })

  stores.push({
    name: 'redis',
    store: new RedisCacheStore(redis, {
      prefix,
      locker: new RedisLocker(redis, { prefix: lockPrefix, ttl: 10_000 }),
    }),
  })
  stores.push({
    name: 'bun redis',
    store: new experimental_BunRedisCacheStore(bunRedis, {
      prefix,
      locker: new experimental_BunRedisLocker(bunRedis, { prefix: lockPrefix, ttl: 10_000 }),
    }),
  })
}

describe('cache redis adapters compatibility', () => {
  describe.skipIf(stores.length < 2)('cross-adapter compatibility', () => {
    for (const source of stores) {
      for (const target of stores) {
        if (source === target) {
          continue
        }

        it(
          `shares entries and revalidations: ${source.name} → ${target.name}`,
          async () => {
            const id = crypto.randomUUID()
            const tag = `tag:${crypto.randomUUID()}`
            const output = { date: new Date('2026-01-02T03:04:05.678Z'), big: 123n }

            await source.store.getOrSet(`planet:${id}`, async () => output, {
              tags: [tag],
              ttl: 60_000,
            })

            const entry = await target.store.getOrSet(`planet:${id}`, async () => 'refilled', {
              tags: [tag],
              ttl: 60_000,
            })
            expect(entry.output).toEqual(output)
            expect(entry.tags).toEqual([tag])
            expect(entry.expiresAt).toBeGreaterThan(Date.now())

            await target.store.revalidate({ tags: [tag] })

            await expect(
              source.store.getOrSet(`planet:${id}`, async () => 'refilled', {
                tags: [tag],
              }),
            ).resolves.toMatchObject({ output: 'refilled' })
          },
          { timeout: 20_000 },
        )

        it(
          `shares tag counters: ${source.name} → ${target.name}`,
          async () => {
            const key = `counter:${crypto.randomUUID()}`
            const tag = `tag:${crypto.randomUUID()}`

            await source.store.getOrSet(key, async () => 'v1', { tags: [tag] })
            await target.store.revalidate({ tags: [tag] })

            await expect(
              target.store.getOrSet(key, async () => 'v2', { tags: [tag] }),
            ).resolves.toMatchObject({ output: 'v2' })
            await expect(
              source.store.getOrSet(key, async () => 'v3', { tags: [tag] }),
            ).resolves.toMatchObject({ output: 'v2' })

            await source.store.revalidate({ tags: [tag] })
            await expect(
              target.store.getOrSet(key, async () => 'v4', { tags: [tag] }),
            ).resolves.toMatchObject({ output: 'v4' })
          },
          { timeout: 20_000 },
        )

        it(
          `shares retention: ${source.name} → ${target.name}`,
          async () => {
            const noSwr = `no-swr:${crypto.randomUUID()}`
            const swr = `swr:${crypto.randomUUID()}`

            await source.store.getOrSet(noSwr, async () => 'v', { ttl: 1000 })
            await source.store.getOrSet(swr, async () => 'v', { ttl: 1000, swr: 10_000 })

            await sleep(1500)

            await expect(
              target.store.getOrSet(noSwr, async () => 'refilled', { ttl: 1000 }),
            ).resolves.toMatchObject({ output: 'refilled' })

            const refreshes: Promise<unknown>[] = []
            const waitUntil = (promise: Promise<unknown>) => {
              refreshes.push(promise)
            }
            const stale = await target.store.getOrSet(swr, async () => 'refilled', {
              ttl: 1000,
              swr: 10_000,
              waitUntil,
            })
            expect(stale.output).toBe('v')
            expect(stale.expiresAt).toBeLessThanOrEqual(Date.now())

            // The refresh finishes before the clients close.
            await Promise.all(refreshes)
          },
          { timeout: 20_000 },
        )

        it(
          `shares locks: ${source.name} → ${target.name}`,
          async () => {
            const key = `lock:${crypto.randomUUID()}`
            const held = promiseWithResolvers<void>()
            const holding = promiseWithResolvers<void>()

            const holder = source.store.getOrSet(key, async () => {
              holding.resolve()
              await held.promise
              return 'held'
            })
            await holding.promise

            let settled = false
            const waiter = target.store
              .getOrSet(key, async () => 'refilled')
              .then((entry) => {
                settled = true
                return entry
              })

            await sleep(300)
            expect(settled).toBe(false)

            held.resolve()
            await holder
            await expect(waiter).resolves.toMatchObject({ output: 'held' })
          },
          { timeout: 20_000 },
        )
      }
    }
  })
})
