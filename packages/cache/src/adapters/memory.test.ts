import { RPCJsonSerializer } from '@orpc/client'
import { LockTimeoutError } from '@orpc/experimental-lock'
import { MemoryLocker } from '@orpc/experimental-lock/memory'
import { promiseWithResolvers } from '@orpc/shared'

import {
  describeCacheStoreContract,
  itDropsOutputRevalidatedDuringFill,
} from '../../tests/__shared__/store-contract'
import { MemoryCacheStore } from './memory'

describe('memoryCacheStore', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(0)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describeCacheStoreContract(() => new MemoryCacheStore())
  itDropsOutputRevalidatedDuringFill(() => new MemoryCacheStore())

  it('hands every hit its own copy of the output', async () => {
    const store = new MemoryCacheStore()

    await store.getOrSet('k', async () => ({ planets: ['Earth'] }))

    const hit = await store.getOrSet('k', async () => 'other')
    ;(hit.output as { planets: string[] }).planets.push('Mars')

    await expect(store.getOrSet('k', async () => 'other')).resolves.toMatchObject({
      output: { planets: ['Earth'] },
    })
  })

  it('keeps entries without a ttl for the default retention', async () => {
    const day = 24 * 60 * 60 * 1000
    const store = new MemoryCacheStore()
    const short = new MemoryCacheStore({ defaultRetention: 1000 })

    const now = Date.now()
    await expect(store.getOrSet('k', async () => 'v')).resolves.toMatchObject({
      expiresAt: undefined,
      evictAt: now + 30 * day,
    })
    await short.getOrSet('k', async () => 'v')

    vi.setSystemTime(now + 999)
    await expect(short.getOrSet('k', async () => 'refilled')).resolves.toMatchObject({
      output: 'v',
    })

    vi.setSystemTime(now + 1000)
    await expect(short.getOrSet('k', async () => 'refilled')).resolves.toMatchObject({
      output: 'refilled',
    })
  })

  it('keeps an entry stale without an end for the default retention after its ttl', async () => {
    const store = new MemoryCacheStore({ defaultRetention: 1000 })

    await expect(
      store.getOrSet('k', async () => 'v', { ttl: 10_000, swr: Infinity }),
    ).resolves.toMatchObject({ expiresAt: 10_000, evictAt: 11_000 })
  })

  it('requires a finite default retention', () => {
    expect(() => new MemoryCacheStore({ defaultRetention: Infinity })).toThrow(
      '`defaultRetention` must be a finite number',
    )
  })

  it('throws on outputs holding blobs, which a hit could not give back', async () => {
    const store = new MemoryCacheStore()

    await expect(store.getOrSet('k', async () => ({ file: new Blob(['a']) }))).rejects.toThrow(
      'Cached outputs cannot contain Blob or File values',
    )
  })

  it('supports a custom serializer', async () => {
    const serializer = new RPCJsonSerializer()
    const serializeSpy = vi.spyOn(serializer, 'serializeJson')
    const deserializeSpy = vi.spyOn(serializer, 'deserializeJson')
    const store = new MemoryCacheStore({ serializer })

    await store.getOrSet('k', async () => 'v')

    await expect(store.getOrSet('k', async () => 'other')).resolves.toMatchObject({
      output: 'v',
    })
    expect(serializeSpy).toHaveBeenCalledWith('v')
    expect(deserializeSpy).toHaveBeenCalled()
  })

  it('encodes keys with its serializer, so structurally equal keys share an entry', () => {
    const serializer = new RPCJsonSerializer()
    const serializeSpy = vi.spyOn(serializer, 'serializeJson')
    const store = new MemoryCacheStore({ serializer })

    expect(store.encodeKey('k')).toBe('k')
    expect(store.encodeKey({ id: 1, at: new Date(1) })).toBe(
      store.encodeKey({ at: new Date(1), id: 1 }),
    )
    expect(store.encodeKey({ id: 1, at: new Date(1) })).not.toBe(
      store.encodeKey({ id: 1, at: new Date(2) }),
    )
    expect(serializeSpy).toHaveBeenCalledWith({ id: 1, at: new Date(1) })
  })

  it('throws on keys holding blobs', () => {
    const store = new MemoryCacheStore()

    expect(() => store.encodeKey({ file: new Blob(['a']) })).toThrow(
      'Cache keys cannot contain Blob or File values',
    )
  })

  it('returns fresh entries with a future expiresAt, then fills again at ttl without swr', async () => {
    const store = new MemoryCacheStore()

    await expect(store.getOrSet('k', async () => 'v', { ttl: 1000 })).resolves.toEqual({
      output: 'v',
      tags: undefined,
      expiresAt: 1000,
      evictAt: 1000,
    })

    vi.setSystemTime(999)
    await expect(store.getOrSet('k', async () => 'other', { ttl: 1000 })).resolves.toMatchObject({
      output: 'v',
    })

    vi.setSystemTime(1000)
    await expect(store.getOrSet('k', async () => 'other', { ttl: 1000 })).resolves.toEqual({
      output: 'other',
      tags: undefined,
      expiresAt: 2000,
      evictAt: 2000,
    })
  })

  it('serves stale entries within swr while one caller refreshes them in the background', async () => {
    const store = new MemoryCacheStore()
    await store.getOrSet('k', async () => 'v', { ttl: 1000, swr: 1000 })

    vi.setSystemTime(1000) // at ttl, within swr
    const refreshed = promiseWithResolvers<string>()
    const fill = vi.fn(() => refreshed.promise)
    const waitUntil = vi.fn()

    await expect(store.getOrSet('k', fill, { ttl: 1000, swr: 1000, waitUntil })).resolves.toEqual({
      output: 'v',
      tags: undefined,
      expiresAt: 1000,
      evictAt: 2000,
    })
    await expect(store.getOrSet('k', fill, { ttl: 1000, swr: 1000, waitUntil })).resolves.toEqual({
      output: 'v',
      tags: undefined,
      expiresAt: 1000,
      evictAt: 2000,
    })
    expect(waitUntil).toHaveBeenCalledTimes(2)

    // the second stale hit leaves the refresh to the first instead of waiting for it
    await expect(waitUntil.mock.calls[1]![0]).resolves.toBeUndefined()

    refreshed.resolve('fresh')
    await waitUntil.mock.calls[0]![0]
    expect(fill).toHaveBeenCalledTimes(1)

    await expect(store.getOrSet('k', fill, { ttl: 1000, swr: 1000 })).resolves.toEqual({
      output: 'fresh',
      tags: undefined,
      expiresAt: 2000,
      evictAt: 3000,
    })
  })

  it('leaves a failed refresh to waitUntil and keeps serving the stale entry', async () => {
    const store = new MemoryCacheStore()
    await store.getOrSet('k', async () => 'v', { ttl: 1000, swr: 1000 })

    vi.setSystemTime(1200)
    const waitUntil = vi.fn()
    const fill = vi.fn(async () => {
      throw new Error('handler down')
    })

    await expect(
      store.getOrSet('k', fill, { ttl: 1000, swr: 1000, waitUntil }),
    ).resolves.toMatchObject({ output: 'v' })
    await expect(waitUntil.mock.calls[0]![0]).rejects.toThrow('handler down')

    await expect(
      store.getOrSet('k', fill, { ttl: 1000, swr: 1000, waitUntil }),
    ).resolves.toMatchObject({ output: 'v' })
    await expect(waitUntil.mock.calls[1]![0]).rejects.toThrow('handler down')
    expect(fill).toHaveBeenCalledTimes(2)
  })

  it('skips a refresh another caller finished between the stale read and the lock', async () => {
    const store = new MemoryCacheStore()
    await store.getOrSet('k', async () => 'stale', { ttl: 0, swr: 60_000 })
    const stale = Reflect.get(store, 'read').call(store, 'k')
    const refreshes: Promise<unknown>[] = []
    await store.getOrSet('k', async () => 'fresh', {
      ttl: 60_000,
      swr: 60_000,
      waitUntil: (promise) => void refreshes.push(promise),
    })
    await Promise.all(refreshes) // the other caller's refresh has finished and released the lock

    // This caller's first read still saw the stale entry.
    vi.spyOn(store as any, 'read').mockReturnValueOnce(stale)
    const compute = vi.fn(async () => 'again')

    await expect(
      store.getOrSet('k', compute, {
        ttl: 60_000,
        swr: 60_000,
        waitUntil: (promise) => void refreshes.push(promise),
      }),
    ).resolves.toMatchObject({ output: 'stale' })
    await Promise.all(refreshes)

    expect(compute).not.toHaveBeenCalled()
  })

  it('waits for the refresh without waitUntil, serving the stale entry when it fails', async () => {
    const store = new MemoryCacheStore()
    const options = { ttl: 0, swr: 60_000 }
    await store.getOrSet('k', async () => 'stale', options)

    await expect(
      store.getOrSet(
        'k',
        async () => {
          throw new Error('fill down')
        },
        options,
      ),
    ).resolves.toMatchObject({ output: 'stale' })

    const refreshed = promiseWithResolvers<string>()
    const refreshing = store.getOrSet('k', () => refreshed.promise, { ttl: 60_000 })

    // Another caller is already refreshing, so this one does not wait.
    await expect(store.getOrSet('k', async () => 'other', options)).resolves.toMatchObject({
      output: 'stale',
    })

    refreshed.resolve('fresh')
    await expect(refreshing).resolves.toMatchObject({ output: 'fresh' })
  })

  it('runs the fill without storing when the lifetime leaves nothing to keep', async () => {
    const locker = new MemoryLocker({ ttl: 10_000 })
    const lock = vi.spyOn(locker, 'lock')
    const store = new MemoryCacheStore({ locker })
    const fill = vi.fn(async () => 'v')

    await expect(store.getOrSet('k', fill, { tags: ['t'], ttl: 0 })).resolves.toEqual({
      output: 'v',
      tags: ['t'],
      expiresAt: 0,
      evictAt: 0,
    })
    await expect(store.getOrSet('k', fill, { ttl: 0, swr: 0 })).resolves.toEqual({
      output: 'v',
      tags: undefined,
      expiresAt: 0,
      evictAt: 0,
    })
    await store.getOrSet('k', fill, { ttl: Number.NaN })
    expect(fill).toHaveBeenCalledTimes(3)
    expect(Reflect.get(store, 'entries').size).toBe(0)
    expect(lock).not.toHaveBeenCalled()

    // and never refreshes a stale entry stored with a longer lifetime
    await store.getOrSet('stale', async () => 'v', { ttl: 1000, swr: 1000 })
    vi.setSystemTime(1200)
    lock.mockClear()
    const waitUntil = vi.fn()

    await expect(store.getOrSet('stale', fill, { ttl: 0, waitUntil })).resolves.toMatchObject({
      output: 'v',
    })
    expect(waitUntil).not.toHaveBeenCalled()
    expect(lock).not.toHaveBeenCalled()
  })

  it('refreshes without waiting for the lock', async () => {
    const locker = new MemoryLocker({ ttl: 10_000 })
    const lock = vi.spyOn(locker, 'lock')
    const store = new MemoryCacheStore({ locker })
    await store.getOrSet('k', async () => 'v', { ttl: 1000, swr: 1000 })

    vi.setSystemTime(1200)
    lock.mockClear()
    const waitUntil = vi.fn()
    await store.getOrSet('k', async () => 'fresh', { ttl: 1000, swr: 1000, waitUntil })
    await waitUntil.mock.calls[0]![0]

    expect(lock).toHaveBeenCalledTimes(1)
    expect(lock).toHaveBeenCalledWith('k', expect.any(Function), { timeout: 0 })
  })

  it('drops a refresh computed before a revalidation that landed during it', async () => {
    const store = new MemoryCacheStore()
    await store.getOrSet('k', async () => 'v', { tags: ['t'], ttl: 1000, swr: 10_000 })

    vi.setSystemTime(1500)
    const refreshed = promiseWithResolvers<string>()
    const compute = vi.fn(() => refreshed.promise)
    const waitUntil = vi.fn()

    await store.getOrSet('k', compute, {
      tags: ['t'],
      ttl: 1000,
      swr: 10_000,
      waitUntil,
    })
    await vi.waitFor(() => expect(compute).toHaveBeenCalled()) // the refresh is computing
    await store.revalidate({ tags: ['t'] })
    refreshed.resolve('outdated')
    await waitUntil.mock.calls[0]![0]

    await expect(store.getOrSet('k', async () => 'fresh', { tags: ['t'] })).resolves.toMatchObject({
      output: 'fresh',
    })
  })

  it('lets a waiter fill on its own once waiting for the lock times out', async () => {
    const store = new MemoryCacheStore({ locker: new MemoryLocker({ ttl: 10_000, timeout: 50 }) })
    const held = promiseWithResolvers<string>()

    const holder = store.getOrSet('k', () => held.promise)
    await expect(store.getOrSet('k', async () => 'waiter')).resolves.toMatchObject({
      output: 'waiter',
    })
    held.resolve('held')
    await expect(holder).resolves.toMatchObject({ output: 'held' })
  })

  it('takes a lock timeout from inside the fill for a failure of the fill', async () => {
    const store = new MemoryCacheStore()
    const fill = vi.fn(async () => {
      throw new LockTimeoutError('another lock')
    })

    await expect(store.getOrSet('k', fill)).rejects.toThrow(LockTimeoutError)
    expect(fill).toHaveBeenCalledTimes(1)
  })

  it('rethrows other lock errors', async () => {
    const locker = {
      lock: vi.fn(async () => {
        throw new Error('locker down')
      }),
    }
    const store = new MemoryCacheStore({ locker })

    await expect(store.getOrSet('k', async () => 'v')).rejects.toThrow('locker down')
  })

  it('sweeps expired and revalidated entries on a later write, without reading them', async () => {
    const store = new MemoryCacheStore()
    const entries = Reflect.get(store, 'entries') as Map<string, unknown>

    await store.getOrSet('expiring', async () => 'v', { ttl: 10_000 })
    await store.getOrSet('tagged', async () => 'v', { tags: ['t'] })
    await store.getOrSet('kept', async () => 'v', { ttl: 100_000 })

    vi.setSystemTime(5000)
    await store.getOrSet('before', async () => 'v')
    expect([...entries.keys()]).toEqual(['expiring', 'tagged', 'kept', 'before'])

    vi.setSystemTime(10_000)
    await store.getOrSet('at', async () => 'v')
    expect([...entries.keys()]).toEqual(['tagged', 'kept', 'before', 'at'])

    await store.revalidate({ tags: ['t'] })
    vi.setSystemTime(11_000)
    await store.getOrSet('after', async () => 'v')
    expect([...entries.keys()]).toEqual(['kept', 'before', 'at', 'after'])
  })

  it('sweeps at most once a second', async () => {
    const store = new MemoryCacheStore()
    const entries = Reflect.get(store, 'entries') as Map<string, unknown>

    await store.getOrSet('first', async () => 'v', { ttl: 1000 })
    await store.getOrSet('second', async () => 'v', { ttl: 1500 })

    vi.setSystemTime(1000)
    await store.getOrSet('a', async () => 'v')
    expect([...entries.keys()]).toEqual(['second', 'a'])

    vi.setSystemTime(1600)
    await store.getOrSet('b', async () => 'v')
    expect([...entries.keys()]).toEqual(['second', 'a', 'b'])

    vi.setSystemTime(2000)
    await store.getOrSet('c', async () => 'v')
    expect([...entries.keys()]).toEqual(['a', 'b', 'c'])
  })

  it('evicts past ttl + swr, and revalidation drops stale entries too', async () => {
    const store = new MemoryCacheStore()

    await store.getOrSet('evicted', async () => 'v', { ttl: 1000, swr: 1000 })
    await store.getOrSet('stale', async () => 'v', { tags: ['a'], ttl: 1000, swr: 1000 })
    await store.getOrSet('k', async () => 'old', { tags: ['old'], ttl: 1000 })

    vi.setSystemTime(1000) // 'k' expired without swr, so it is filled again with new tags
    await expect(store.getOrSet('k', async () => 'new', { tags: ['new'] })).resolves.toEqual({
      output: 'new',
      tags: ['new'],
      expiresAt: undefined,
      evictAt: expect.any(Number),
    })

    vi.setSystemTime(1200) // 'stale' and 'evicted' are stale
    await store.revalidate({ tags: ['a', 'old'] })
    await expect(
      store.getOrSet('stale', async () => 'refilled', { tags: ['a'] }),
    ).resolves.toMatchObject({ output: 'refilled' })
    await expect(
      store.getOrSet('k', async () => 'refilled', { tags: ['new'] }),
    ).resolves.toMatchObject({ output: 'new' })

    vi.setSystemTime(2000) // past ttl + swr
    await expect(store.getOrSet('evicted', async () => 'refilled')).resolves.toMatchObject({
      output: 'refilled',
    })
  })
})
