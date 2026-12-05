import { describeCacheStoreContract } from '../tests/__shared__/store-contract'
import { MemoryCacheStore } from './adapters/memory'
import { TieredCacheStore } from './tiered'

describe('tieredCacheStore', () => {
  describeCacheStoreContract(
    () =>
      new TieredCacheStore([
        { store: new MemoryCacheStore(), ttl: 60_000 },
        { store: new MemoryCacheStore() },
      ]),
  )

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(0)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('encodes keys as its first tier does', () => {
    const front = new MemoryCacheStore()
    const encodeKey = vi.spyOn(front, 'encodeKey').mockReturnValue('encoded')
    const store = new TieredCacheStore([
      { store: front, ttl: 1000 },
      { store: new MemoryCacheStore() },
    ])

    expect(store.encodeKey({ id: 1 })).toBe('encoded')
    expect(encodeKey).toHaveBeenCalledWith({ id: 1 })
  })

  it('fills front tiers from the next one, and only the last tier from the fill', async () => {
    const front = new MemoryCacheStore()
    const back = new MemoryCacheStore()
    const frontGetOrSet = vi.spyOn(front, 'getOrSet')
    const backGetOrSet = vi.spyOn(back, 'getOrSet')
    const store = new TieredCacheStore([{ store: front, ttl: 60_000 }, { store: back }])
    const fill = vi.fn(async () => 'v')

    await back.getOrSet('k', async () => 'from back', { tags: ['t'], ttl: 60_000 })

    await expect(store.getOrSet('k', fill, { tags: ['t'], ttl: 60_000 })).resolves.toMatchObject({
      output: 'from back',
      tags: ['t'],
      expiresAt: 60_000,
    })
    expect(fill).not.toHaveBeenCalled()
    expect(backGetOrSet).toHaveBeenCalledTimes(2)

    await expect(store.getOrSet('k', fill, { tags: ['t'], ttl: 60_000 })).resolves.toMatchObject({
      output: 'from back',
    })
    expect(backGetOrSet).toHaveBeenCalledTimes(2)
    expect(frontGetOrSet).toHaveBeenCalledTimes(2)

    await expect(store.getOrSet('miss', fill, { ttl: 60_000 })).resolves.toMatchObject({
      output: 'v',
    })
    expect(fill).toHaveBeenCalledTimes(1)
    await expect(back.getOrSet('miss', async () => 'other')).resolves.toMatchObject({ output: 'v' })
    await expect(front.getOrSet('miss', async () => 'other')).resolves.toMatchObject({
      output: 'v',
    })
  })

  it('fills again rather than copy an entry the tier behind stored under other tags', async () => {
    const front = new MemoryCacheStore()
    const back = new MemoryCacheStore()
    const store = new TieredCacheStore([{ store: front, ttl: 60_000 }, { store: back }])

    await back.getOrSet('k', async () => 'under a', { tags: ['a'] })

    await expect(
      store.getOrSet('k', async () => 'under b', { tags: ['b'] }),
    ).resolves.toMatchObject({ output: 'under b', tags: ['b'] })

    await store.revalidate({ tags: ['b'] })
    await expect(store.getOrSet('k', async () => 'fresh', { tags: ['b'] })).resolves.toMatchObject({
      output: 'fresh',
    })
  })

  it('caps ttl and swr per tier, refilling a front tier from the next one when its cap passes', async () => {
    const front = new MemoryCacheStore()
    const back = new MemoryCacheStore()
    // The front tier sets no `swr`, so it serves nothing stale.
    const store = new TieredCacheStore([
      { store: front, ttl: 5000 },
      { store: back, ttl: 100_000 },
    ])
    const fill = vi.fn(async () => 'v')

    await expect(store.getOrSet('k', fill, { ttl: 60_000, swr: 30_000 })).resolves.toMatchObject({
      expiresAt: 5000,
      evictAt: 5000,
    })
    await expect(back.getOrSet('k', fill, { ttl: 60_000, swr: 30_000 })).resolves.toMatchObject({
      expiresAt: 60_000,
      evictAt: 90_000,
    })

    vi.setSystemTime(6000)
    await expect(store.getOrSet('k', fill, { ttl: 60_000, swr: 30_000 })).resolves.toMatchObject({
      output: 'v',
      expiresAt: 11_000,
    })
    expect(fill).toHaveBeenCalledTimes(1)

    await expect(store.getOrSet('unbounded', fill)).resolves.toMatchObject({
      expiresAt: 11_000,
      evictAt: 11_000,
    })
    await expect(back.getOrSet('unbounded', fill)).resolves.toMatchObject({
      expiresAt: 106_000,
      evictAt: 106_000,
    })
  })

  it('bounds how long a front tier outlives a change behind it, even without a ttl', async () => {
    const front = new MemoryCacheStore()
    const back = new MemoryCacheStore()
    const store = new TieredCacheStore([{ store: front, ttl: 5000 }, { store: back }])

    await expect(store.getOrSet('k', async () => 'v', { tags: ['t'] })).resolves.toMatchObject({
      expiresAt: 5000,
      evictAt: 5000,
    })

    await back.revalidate({ tags: ['t'] }) // as another instance would

    vi.setSystemTime(4999)
    await expect(store.getOrSet('k', async () => 'fresh', { tags: ['t'] })).resolves.toMatchObject({
      output: 'v',
    })

    vi.setSystemTime(5000)
    await expect(store.getOrSet('k', async () => 'fresh', { tags: ['t'] })).resolves.toMatchObject({
      output: 'fresh',
    })
  })

  it('grants no stale window to a lookup that asked for none', async () => {
    const store = new TieredCacheStore([{ store: new MemoryCacheStore(), swr: 60_000 }])

    await expect(store.getOrSet('k', async () => 'v', { ttl: 1000 })).resolves.toMatchObject({
      expiresAt: 1000,
      evictAt: 1000,
    })
  })

  it('revalidates back to front, one tier at a time', async () => {
    const front = new MemoryCacheStore()
    const back = new MemoryCacheStore()
    const order: string[] = []
    vi.spyOn(front, 'revalidate').mockImplementation(async () => {
      order.push('front')
    })
    vi.spyOn(back, 'revalidate').mockImplementation(async () => {
      await Promise.resolve()
      order.push('back')
    })

    await new TieredCacheStore([{ store: front, ttl: 60_000 }, { store: back }]).revalidate({
      tags: ['t'],
    })

    expect(order).toEqual(['back', 'front'])
  })

  it('passes waitUntil through to every tier', async () => {
    const front = new MemoryCacheStore()
    const back = new MemoryCacheStore()
    const store = new TieredCacheStore([
      { store: front, ttl: 60_000, swr: 60_000 },
      { store: back },
    ])

    await store.getOrSet('k', async () => 'v', { tags: ['t'], ttl: 1000, swr: 10_000 })

    vi.setSystemTime(2000)
    const waitUntil = vi.fn()
    await expect(
      store.getOrSet('k', async () => 'fresh', { tags: ['t'], ttl: 1000, swr: 10_000, waitUntil }),
    ).resolves.toMatchObject({ output: 'v' })
    await Promise.all(waitUntil.mock.calls.map(([refresh]) => refresh))
    expect(waitUntil).toHaveBeenCalledTimes(2)
    await expect(
      back.getOrSet('k', async () => 'other', { tags: ['t'], ttl: 1000, swr: 10_000 }),
    ).resolves.toMatchObject({ output: 'fresh' })

    vi.setSystemTime(4000) // the front copy refreshed from a stale back is stale again, and now refills from the fresh one
    await store.getOrSet('k', async () => 'other', {
      tags: ['t'],
      ttl: 1000,
      swr: 10_000,
      waitUntil,
    })
    await Promise.all(waitUntil.mock.calls.map(([refresh]) => refresh))
    await expect(
      store.getOrSet('k', async () => 'other', { tags: ['t'], ttl: 1000, swr: 10_000 }),
    ).resolves.toMatchObject({ output: 'fresh' })
  })
})
