import { MemoryCacheStore } from '../src/adapters/memory'
import { RedisCacheStore } from '../src/adapters/redis'
import { UpstashCacheStore } from '../src/adapters/upstash'
import { TieredCacheStore } from '../src/tiered'
import type { CacheStore } from '../src/types'
import { FakeRedis } from './__shared__/fake-redis'
import { mulberry32, sleep } from './__shared__/fuzz'

/**
 * The stand-in with latency on both sides of every command, so commands interleave.
 */
class SlowRedis extends FakeRedis {
  constructor(
    private readonly random: () => number,
    parseReplies = false,
  ) {
    super(parseReplies)
  }

  private async slow<T>(fn: () => Promise<T>): Promise<T> {
    await sleep(this.random() * 5)
    const result = await fn()
    await sleep(this.random() * 5)
    return result
  }

  override get(key: string) {
    return this.slow(() => super.get(key))
  }

  override set(key: string, value: string, options?: any) {
    return this.slow(() => super.set(key, value, options))
  }

  override incr(key: string) {
    return this.slow(() => super.incr(key))
  }
}

const TAGS: Record<string, string[]> = { a: ['t1'], b: ['t1', 't2'], c: [] }

/**
 * Fires random lookups and revalidations that overlap, and returns every
 * lookup that started after a revalidation finished yet got an output
 * computed before that revalidation began.
 */
async function round(createStore: (random: () => number) => CacheStore, seed: number) {
  const random = mulberry32(seed)
  const store = createStore(random)
  let clock = 0
  let computeId = 0
  const computes = new Map<number, { start: number; key: string }>()
  const revalidations: { tag: string; start: number; end: number }[] = []
  const violations: string[] = []
  const pending: Promise<unknown>[] = []
  const background: Promise<unknown>[] = []
  const lifetimes = [
    {},
    { ttl: 6 },
    { ttl: 6, swr: 30 },
    { ttl: 1000 },
    { ttl: 2, swr: Infinity },
    { ttl: Infinity },
  ]

  for (let i = 0; i < 40; i++) {
    await sleep(random() * 4)

    if (random() < 0.25) {
      const tags = random() < 0.5 ? ['t1'] : random() < 0.5 ? ['t2'] : ['t1', 't2']
      const records = tags.map((tag) => ({ tag, start: ++clock, end: Infinity }))
      revalidations.push(...records)
      pending.push(
        store.revalidate({ tags: tags as [string, ...string[]] }).then(() => {
          const end = ++clock
          for (const record of records) {
            record.end = end
          }
        }),
      )
      continue
    }

    const key = ['a', 'b', 'c'][Math.floor(random() * 3)]!
    const lifetime = lifetimes[Math.floor(random() * lifetimes.length)]!
    const callStart = ++clock
    const done = revalidations.filter((r) => r.end < callStart)

    pending.push(
      store
        .getOrSet(
          key,
          async () => {
            const id = ++computeId
            computes.set(id, { start: ++clock, key })
            await sleep(random() * 8)
            return id
          },
          {
            ...lifetime,
            tags: TAGS[key],
            waitUntil: (promise) => background.push(promise),
          },
        )
        .then((entry) => {
          const compute = computes.get(entry.output as number)

          if (compute === undefined || compute.key !== key) {
            violations.push(
              `seed ${seed}: call ${callStart} on ${key} got ${JSON.stringify(entry.output)}`,
            )
            return
          }

          for (const r of done) {
            if (TAGS[key]!.includes(r.tag) && compute.start < r.start) {
              violations.push(
                `seed ${seed}: call ${callStart} on ${key} got compute started at ${compute.start}, before revalidation of ${r.tag} at ${r.start}-${r.end}`,
              )
            }
          }
        }),
    )
  }

  await Promise.all(pending)
  await Promise.all(background)

  return violations
}

const stores: Record<string, (random: () => number) => CacheStore> = {
  'memory': () => new MemoryCacheStore(),
  'redis': (random) => new RedisCacheStore(new SlowRedis(random) as any, { prefix: 'p:' }),
  'upstash': (random) =>
    new UpstashCacheStore(new SlowRedis(random, true) as any, { prefix: 'p:' }),
  'tiered memory': () =>
    new TieredCacheStore([
      { store: new MemoryCacheStore(), ttl: 1000, swr: 10 },
      { store: new MemoryCacheStore() },
    ]),
  'tiered memory over redis': (random) =>
    new TieredCacheStore([
      { store: new MemoryCacheStore(), ttl: 1000 },
      { store: new MemoryCacheStore(), ttl: 500, swr: 5 },
      { store: new RedisCacheStore(new SlowRedis(random) as any) },
    ]),
}

describe.each(Object.entries(stores))(
  '%s under random overlapping lookups and revalidations',
  (_, createStore) => {
    it('never serves an output computed before a finished revalidation', async () => {
      const violations = await Promise.all(
        Array.from({ length: 150 }, (_, seed) => round(createStore, seed + 1)),
      )

      expect(violations.flat()).toEqual([])
    })
  },
)
