import { RPCJsonSerializer } from '@orpc/client'
import { call, os, type } from '@orpc/server'

import { MemoryCacheStore } from './adapters/memory'
import type { CacheHandlerPluginContext } from './handler-plugin'
import { CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL } from './handler-plugin'
import { cache, revalidate } from './middleware'
import type { CacheContext, CacheEntry, CacheStore } from './types'
import { createCacheEntry, encodeCacheKey } from './utils'

const encode = (key: unknown) => encodeCacheKey(key, new RPCJsonSerializer())

/**
 * A store that serves `entry` when given, and otherwise fills like a miss.
 */
function createStore(entry?: Pick<CacheEntry, 'output'> & Partial<CacheEntry>) {
  return {
    encodeKey: encode,
    getOrSet: vi.fn<CacheStore['getOrSet']>(async (_key, fill, options) =>
      entry
        ? { tags: undefined, expiresAt: undefined, evictAt: undefined, ...entry }
        : createCacheEntry(await fill(), options ?? {}),
    ),
    revalidate: vi.fn<CacheStore['revalidate']>().mockResolvedValue(undefined),
  }
}

/**
 * The context the handler plugin gives the middlewares to record into.
 */
function createPluginContext(): NonNullable<
  CacheHandlerPluginContext[typeof CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL]
> {
  return { lookups: [], revalidatedTags: [] }
}

describe('cache', () => {
  it('fills through the store on miss and returns the output', async () => {
    const store = createStore()
    const handlerFn = vi.fn().mockReturnValue('fresh')
    const procedure = os
      .$context<CacheContext>()
      .use(cache({ key: 'k', tags: ['t1', 't2'], ttl: 60_000, swr: 30_000 }))
      .handler(handlerFn)

    await expect(call(procedure, undefined, { context: { 'cache/store': store } })).resolves.toBe(
      'fresh',
    )

    expect(handlerFn).toHaveBeenCalledTimes(1)
    expect(store.getOrSet).toHaveBeenCalledWith('k', expect.any(Function), {
      tags: ['t1', 't2'],
      ttl: 60_000,
      swr: 30_000,
      waitUntil: undefined,
    })
  })

  describe('key derivation', () => {
    it('derives the key from the procedure path and input by default', async () => {
      const store = createStore()
      const procedure = os
        .$context<CacheContext>()
        .input(type<any>())
        .use(cache())
        .handler(() => 'ok')

      const context = { 'cache/store': store }

      await call(procedure, { id: 1 }, { context, path: ['planet', 'find'] })
      await call(procedure, { id: 1 }, { context, path: ['planet', 'find'] })
      await call(procedure, { id: 2 }, { context, path: ['planet', 'find'] })
      await call(procedure, { id: 1 }, { context, path: ['user', 'find'] })

      const keys = store.getOrSet.mock.calls.map(([key]) => key)
      expect(keys).toEqual([
        encode([['planet', 'find'], { id: 1 }]),
        encode([['planet', 'find'], { id: 1 }]),
        encode([['planet', 'find'], { id: 2 }]),
        encode([['user', 'find'], { id: 1 }]),
      ])
    })

    it('uses a provided key as-is, and the default for undefined', async () => {
      const store = createStore()
      const byId = os
        .$context<CacheContext>()
        .input(type<any>())
        .use(cache({ key: (_, input) => (input.id ? `planet:${input.id}` : undefined) }))
        .handler(() => 'ok')
      const options = { context: { 'cache/store': store }, path: ['planet', 'find'] }

      await call(byId, { id: 1, page: 1 }, options)
      await call(byId, { page: 2 }, options)

      const keys = store.getOrSet.mock.calls.map(([key]) => key)
      // The resolved key is not combined with the path.
      expect(keys).toEqual(['planet:1', encode([['planet', 'find'], { page: 2 }])])
    })

    it('keys a procedure without a path, such as one that is the whole router', async () => {
      const store = createStore()
      const procedure = os
        .$context<CacheContext>()
        .use(cache())
        .handler(() => 'ok')

      await call(procedure, undefined, { context: { 'cache/store': store } })

      expect(store.getOrSet.mock.calls[0]![0]).toBe(encode([[], undefined]))
    })

    it('asks for a key when the input is an event iterator or a stream, which it cannot key by', async () => {
      const store = createStore()
      const procedure = os
        .$context<CacheContext>()
        .input(type<unknown>())
        .use(cache())
        .handler(() => 'ok')
      const options = { context: { 'cache/store': store }, path: ['planet', 'find'] }

      await expect(call(procedure, (async function* () {})(), options)).rejects.toThrow(
        'The default cache key cannot be built from an event iterator or stream input',
      )
      await expect(call(procedure, new ReadableStream(), options)).rejects.toThrow(
        'The default cache key cannot be built from an event iterator or stream input',
      )
      expect(store.getOrSet).not.toHaveBeenCalled()

      await call(
        os
          .$context<CacheContext>()
          .input(type<unknown>())
          .use(cache({ key: 'k' }))
          .handler(() => 'ok'),
        new ReadableStream(),
        options,
      )
      expect(store.getOrSet).toHaveBeenCalledTimes(1)
    })

    it('derives the default key from the full input when input schemas are stacked', async () => {
      const store = createStore()
      const procedure = os
        .$context<CacheContext>()
        .input(type<{ id: number }>((raw) => ({ id: (raw as any).id })))
        .use(cache())
        .input(type<{ page: number }>((raw) => ({ page: (raw as any).page })))
        .handler(() => 'ok')

      const options = { context: { 'cache/store': store }, path: ['planet', 'list'] }
      await call(procedure, { id: 1, page: 1 } as any, options)
      await call(procedure, { id: 1, page: 2 } as any, options)

      // The middleware only validated `id` at its position, but the key still
      // covers the full input, so different pages never share an entry.
      const keys = store.getOrSet.mock.calls.map(([key]) => key)
      expect(keys[0]).not.toEqual(keys[1])
    })
  })

  it.each<[string, Parameters<typeof createStore>[0], unknown]>([
    ['a fresh entry', { output: 'cached', tags: ['t'], expiresAt: Date.now() + 60_000 }, 'cached'],
    ['an entry that never expires', { output: 'cached', tags: [] }, 'cached'],
    ['a cached undefined output', { output: undefined, tags: [] }, undefined],
  ])('serves %s without running the handler', async (_, entry, expected) => {
    const store = createStore(entry)
    const handlerFn = vi.fn().mockReturnValue('fresh')
    const procedure = os
      .$context<CacheContext>()
      .use(cache({ key: 'k' }))
      .handler(handlerFn)

    await expect(call(procedure, undefined, { context: { 'cache/store': store } })).resolves.toBe(
      expected,
    )

    expect(handlerFn).not.toHaveBeenCalled()
  })

  it('key, tags, ttl, swr, enabled can be async functions', async () => {
    const store = createStore()
    const keyFn = vi.fn().mockResolvedValueOnce('k')
    const tagsFn = vi.fn().mockResolvedValueOnce(['t'])
    const ttlFn = vi.fn().mockResolvedValueOnce(60_000)
    const swrFn = vi.fn().mockResolvedValueOnce(30_000)
    const enabledFn = vi.fn().mockResolvedValueOnce(true)
    const mw = cache({ key: keyFn, tags: tagsFn, ttl: ttlFn, swr: swrFn, enabled: enabledFn })
    const procedure = os
      .$context<CacheContext>()
      .input(type<{ id: number }>())
      .use(mw)
      .handler(() => 'fresh')

    await expect(call(procedure, { id: 1 }, { context: { 'cache/store': store } })).resolves.toBe(
      'fresh',
    )

    for (const fn of [keyFn, tagsFn, ttlFn, swrFn, enabledFn]) {
      expect(fn).toHaveBeenCalledTimes(1)
      expect(fn).toHaveBeenCalledWith(expect.objectContaining({ context: expect.any(Object) }), {
        id: 1,
      })
    }
    expect(store.getOrSet).toHaveBeenCalledWith('k', expect.any(Function), {
      tags: ['t'],
      ttl: 60_000,
      swr: 30_000,
      waitUntil: undefined,
    })
  })

  it('rejects a ttl or swr that is not a number', async () => {
    const store = createStore()
    const base = os.$context<CacheContext>()
    const options = { context: { 'cache/store': store } }

    await expect(
      call(
        base.use(cache({ key: 'k', ttl: Number.NaN })).handler(() => 'v'),
        undefined,
        options,
      ),
    ).rejects.toThrow(new TypeError('`ttl` and `swr` must be numbers, but one is NaN.'))
    await expect(
      call(
        base.use(cache({ key: 'k', ttl: 1000, swr: Number.NaN })).handler(() => 'v'),
        undefined,
        options,
      ),
    ).rejects.toThrow(new TypeError('`ttl` and `swr` must be numbers, but one is NaN.'))
    expect(store.getOrSet).not.toHaveBeenCalled()
  })

  it('treats null tags as none', async () => {
    const store = createStore()
    const pluginContext = createPluginContext()
    const context = {
      'cache/store': store,
      [CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL]: pluginContext,
    }
    const base = os.$context<CacheContext & CacheHandlerPluginContext>()

    await call(
      base.use(cache({ key: 'k', tags: () => null })).handler(() => 'v'),
      undefined,
      {
        context,
      },
    )
    await call(
      base.use(cache({ key: 'k', tags: () => null, enabled: false })).handler(() => 'v'),
      undefined,
      { context },
    )

    expect(store.getOrSet.mock.calls[0]![2]).toMatchObject({ tags: undefined })
    expect(pluginContext.lookups.map((lookup) => lookup.tags)).toEqual([undefined, undefined])
  })

  it('sorts and deduplicates tags, so their order never fills an entry again', async () => {
    const store = new MemoryCacheStore()
    const getOrSet = vi.spyOn(store, 'getOrSet')
    const handlerFn = vi.fn(() => 'v')
    const context = { 'cache/store': store }
    const base = os.$context<CacheContext>()

    await call(base.use(cache({ key: 'k', tags: ['b', 'a', 'b'] })).handler(handlerFn), undefined, {
      context,
    })
    await call(base.use(cache({ key: 'k', tags: ['a', 'b'] })).handler(handlerFn), undefined, {
      context,
    })

    expect(handlerFn).toHaveBeenCalledTimes(1)
    expect(getOrSet.mock.calls.map(([, , options]) => options?.tags)).toEqual([
      ['a', 'b'],
      ['a', 'b'],
    ])
  })

  it('rejects event iterator and stream outputs, closing them, whatever the store', async () => {
    const context = { 'cache/store': createStore() }
    const base = os.$context<CacheContext>().use(cache({ key: 'k' }))

    const iterator = (async function* () {})()
    const returned = vi.spyOn(iterator, 'return')
    const stream = new ReadableStream()

    await expect(
      call(
        base.handler(() => iterator),
        undefined,
        { context },
      ),
    ).rejects.toThrow('Event iterator and stream outputs cannot be cached')
    await expect(
      call(
        base.handler(() => stream),
        undefined,
        { context },
      ),
    ).rejects.toThrow('Event iterator and stream outputs cannot be cached')

    expect(returned).toHaveBeenCalledTimes(1)
    expect(stream.locked).toBe(false)
    await expect(stream.getReader().closed).resolves.toBeUndefined() // cancelled
  })

  it('skips the store when enabled resolves to false', async () => {
    const store = createStore({ output: 'cached', tags: [] })
    const handlerFn = vi.fn().mockReturnValue('fresh')
    const procedure = os
      .$context<CacheContext>()
      .use(cache({ key: 'k', enabled: false }))
      .handler(handlerFn)

    await expect(call(procedure, undefined, { context: { 'cache/store': store } })).resolves.toBe(
      'fresh',
    )

    expect(handlerFn).toHaveBeenCalledTimes(1)
    expect(store.getOrSet).not.toHaveBeenCalled()
  })

  it('still records the tags of a lookup that enabled bypassed', async () => {
    const pluginContext = createPluginContext()
    const procedure = os
      .$context<CacheContext & CacheHandlerPluginContext>()
      .use(cache({ tags: ['planets'], enabled: false }))
      .handler(() => 'fresh')

    await call(procedure, undefined, {
      context: {
        'cache/store': createStore(),
        [CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL]: pluginContext,
      },
    })

    expect(pluginContext.lookups).toEqual([
      { procedure, path: [], tags: ['planets'], ttl: 0, swr: 0 },
    ])
  })

  it('runs stacked caches sharing a key as one', async () => {
    const store = new MemoryCacheStore()
    const getOrSet = vi.spyOn(store, 'getOrSet')
    const procedure = os
      .$context<CacheContext>()
      .use(cache())
      .use(cache())
      .handler(() => 'v')

    await expect(
      call(procedure, undefined, { context: { 'cache/store': store }, path: ['planet'] }),
    ).resolves.toBe('v')

    expect(getOrSet).toHaveBeenCalledTimes(1)
  })

  it('runs a cache as one with any outer cache sharing its key, not only the nearest', async () => {
    const store = new MemoryCacheStore()
    const getOrSet = vi.spyOn(store, 'getOrSet')
    const procedure = os
      .$context<CacheContext>()
      .use(cache({ key: 'a' }))
      .use(cache({ key: 'b' }))
      .use(cache({ key: 'a' }))
      .handler(() => 'v')

    await expect(call(procedure, undefined, { context: { 'cache/store': store } })).resolves.toBe(
      'v',
    )

    expect(getOrSet).toHaveBeenCalledTimes(2)
  })

  it('hands cache/waitUntil to the store', async () => {
    const store = createStore()
    const waitUntil = vi.fn()
    const procedure = os
      .$context<CacheContext>()
      .use(cache({ key: 'k' }))
      .handler(() => 'fresh')

    await call(procedure, undefined, {
      context: { 'cache/store': store, 'cache/waitUntil': waitUntil },
    })

    expect(store.getOrSet).toHaveBeenCalledWith(
      'k',
      expect.any(Function),
      expect.objectContaining({ waitUntil }),
    )
  })

  it('records the lookup into the handler plugin context with its tags and the remaining ttl and swr', async () => {
    const now = Date.now()
    const stale = createStore({
      output: 'stale',
      expiresAt: now - 10_000,
      evictAt: now + 20_000,
    })
    const fresh = createStore({
      output: 'fresh',
      expiresAt: now + 60_000,
      evictAt: now + 90_000,
    })
    const pluginContext = createPluginContext()
    const procedure = os
      .$context<CacheContext & CacheHandlerPluginContext>()
      .use(cache({ key: 'k', tags: ['t'], swr: 30_000 }))
      .handler(() => 'filled')
    const context = { [CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL]: pluginContext }

    await call(procedure, undefined, {
      context: { 'cache/store': stale, ...context },
      path: ['__path__'],
    })
    await call(procedure, undefined, {
      context: { 'cache/store': fresh, ...context },
      path: ['__path__'],
    })
    await call(procedure, undefined, {
      context: { 'cache/store': createStore(), ...context },
      path: ['__path__'],
    })
    await call(procedure, undefined, {
      context: {
        'cache/store': createStore({ output: 'fresh', expiresAt: now + 60_000 }),
        ...context,
      },
      path: ['__path__'],
    })

    // Only what is left of each window is reflected, so headers never outlive the entry.
    expect(pluginContext.lookups.map(({ ttl, swr }) => ({ ttl, swr }))).toEqual([
      { ttl: 0, swr: expect.closeTo(20_000, -3) },
      { ttl: expect.closeTo(60_000, -3), swr: 30_000 },
      { ttl: undefined, swr: undefined },
      { ttl: expect.closeTo(60_000, -3), swr: Infinity }, // served stale without an end
    ])
    expect(pluginContext.lookups.map(({ tags }) => tags)).toEqual([['t'], ['t'], ['t'], ['t']])
  })

  it('records stacked caches in lookup order, on misses and hits alike', async () => {
    const store = new MemoryCacheStore()
    const pluginContext = createPluginContext()
    const procedure = os
      .$context<CacheContext & CacheHandlerPluginContext>()
      .use(cache({ key: 'outer', tags: ['outer'] }))
      .use(cache({ key: 'inner', tags: ['inner'] }))
      .handler(() => 'v')
    const context = { 'cache/store': store, [CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL]: pluginContext }

    await call(procedure, undefined, { context })
    expect(pluginContext.lookups.map(({ tags }) => tags)).toEqual([['outer'], ['inner']])

    await call(procedure, undefined, { context })
    expect(pluginContext.lookups.map(({ tags }) => tags)).toEqual([['outer'], ['inner'], ['outer']])
  })

  it('records the outer of stacked caches first on a stale hit refreshed in the background', async () => {
    const pluginContext = createPluginContext()
    const procedure = os
      .$context<CacheContext & CacheHandlerPluginContext>()
      .use(cache({ key: 'outer', tags: ['outer'], ttl: 0, swr: 60_000 })) // stale as soon as it is stored
      .use(cache({ key: 'inner', tags: ['inner'] }))
      .handler(() => 'v')
    const waitUntil = vi.fn()
    const context = {
      'cache/store': new MemoryCacheStore(),
      'cache/waitUntil': waitUntil,
      [CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL]: pluginContext,
    }

    await call(procedure, undefined, { context })
    pluginContext.lookups.length = 0

    await call(procedure, undefined, { context })
    await waitUntil.mock.calls[0]![0]

    expect(pluginContext.lookups.map(({ tags }) => tags)).toEqual([['outer'], ['inner']])
  })

  it('propagates store failures', async () => {
    const store = createStore()
    store.getOrSet.mockRejectedValueOnce(new Error('store down'))
    const pluginContext = createPluginContext()
    const procedure = os
      .$context<CacheContext & CacheHandlerPluginContext>()
      .use(cache({ key: 'k' }))
      .handler(() => 'fresh')

    await expect(
      call(procedure, undefined, {
        context: { 'cache/store': store, [CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL]: pluginContext },
      }),
    ).rejects.toThrow('store down')

    // What the failed lookup leaves behind reads as nothing to reuse.
    expect(pluginContext.lookups).toEqual([{ procedure, path: [], ttl: 0, swr: 0 }])
  })
})

describe('revalidate', () => {
  it('revalidates tags after the handler succeeds', async () => {
    const store = createStore()
    const pluginContext = createPluginContext()
    const order: string[] = []
    store.revalidate.mockImplementation(async () => {
      order.push('revalidate')
    })
    const procedure = os
      .$context<CacheContext & CacheHandlerPluginContext>()
      .use(revalidate({ tags: ['t1', 't2'] }))
      .handler(() => {
        order.push('handler')
        return 'done'
      })

    await expect(
      call(procedure, undefined, {
        context: { 'cache/store': store, [CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL]: pluginContext },
        path: ['__path__'],
      }),
    ).resolves.toBe('done')

    expect(order).toEqual(['handler', 'revalidate'])
    expect(store.revalidate).toHaveBeenCalledWith({ tags: ['t1', 't2'] })
    expect(pluginContext.revalidatedTags).toEqual(['t1', 't2'])
  })

  it('gives the tags function the output', async () => {
    const store = createStore()
    const procedure = os
      .$context<CacheContext>()
      .use(revalidate({ tags: (_, __, output) => [`planet:${(output as { id: number }).id}`] }))
      .handler(() => ({ id: 7 }))

    await call(procedure, undefined, { context: { 'cache/store': store } })

    expect(store.revalidate).toHaveBeenCalledWith({ tags: ['planet:7'] })
  })

  it('tags can be an async function', async () => {
    const store = createStore()
    const tagsFn = vi.fn().mockResolvedValueOnce(['t'])
    const procedure = os
      .$context<CacheContext>()
      .input(type<{ id: number }>())
      .use(revalidate({ tags: tagsFn }))
      .handler(() => 'done')

    await call(procedure, { id: 1 }, { context: { 'cache/store': store } })

    expect(tagsFn).toHaveBeenCalledWith(
      expect.objectContaining({ context: expect.any(Object) }),
      { id: 1 },
      'done',
    )
    expect(store.revalidate).toHaveBeenCalledWith({ tags: ['t'] })
  })

  it('skips the revalidation when the handler throws', async () => {
    const store = createStore()
    const tags = vi.fn(() => ['t'] as const)
    const procedure = os
      .$context<CacheContext>()
      .use(revalidate({ tags }))
      .handler(() => {
        throw new Error('handler down')
      })

    await expect(call(procedure, undefined, { context: { 'cache/store': store } })).rejects.toThrow(
      'handler down',
    )

    expect(tags).not.toHaveBeenCalled()
    expect(store.revalidate).not.toHaveBeenCalled()
  })

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['an empty list', []],
  ])('skips the revalidation when tags resolve to %s', async (_, tags) => {
    const store = createStore()
    const pluginContext = createPluginContext()
    const procedure = os
      .$context<CacheContext & CacheHandlerPluginContext>()
      .use(revalidate({ tags: () => tags }))
      .handler(() => 'done')

    await expect(
      call(procedure, undefined, {
        context: { 'cache/store': store, [CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL]: pluginContext },
      }),
    ).resolves.toBe('done')

    expect(store.revalidate).not.toHaveBeenCalled()
    expect(pluginContext.revalidatedTags).toEqual([])
  })
})
