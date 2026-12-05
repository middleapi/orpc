import type { Client } from '@orpc/client'
import { createORPCClient } from '@orpc/client'
import { StandardLink } from '@orpc/client/standard'
import { encodeCacheTagHeader, promiseWithResolvers } from '@orpc/shared'
import type { RouterUtilsOptions } from '@orpc/tanstack-query'
import { createRouterUtils } from '@orpc/tanstack-query'
import type { StandardLazyResponse } from '@standard-server/core'
import {
  dehydrate,
  hydrate,
  InfiniteQueryObserver,
  MutationObserver,
  QueryClient,
  QueryObserver,
} from '@tanstack/query-core'

import { CACHE_LINK_PLUGIN_CONTEXT_SYMBOL, CacheLinkPlugin } from './link-plugin'
import { CacheRevalidationUtilsPlugin } from './tanstack-query'

type TestClient = {
  planet: {
    find: Client<object, { id: number }, string, Error>
    list: Client<object, { cursor: number }, string[], Error>
    update: Client<object, { id: number }, string, Error>
  }
  user: {
    me: Client<object, undefined, string, Error>
  }
}

interface Reply {
  output: unknown
  tags?: string[]
  revalidatedTags?: string[]
}

let version: number
const handlers = {
  'planet.find': vi.fn(async ({ id }: { id: number }): Promise<Reply> => ({
    output: `planet ${id} v${version}`,
    tags: [`planet:${id}`],
  })),
  'planet.list': vi.fn(async ({ cursor }: { cursor: number }): Promise<Reply> => ({
    output: [`page ${cursor} v${version}`],
    tags: [`page:${cursor}`],
  })),
  'planet.update': vi.fn(async ({ id }: { id: number }): Promise<Reply> => {
    version++
    return { output: `updated ${id}`, revalidatedTags: [`planet:${id}`] }
  }),
  'user.me': vi.fn(async (): Promise<Reply> => ({ output: 'me' })),
}

function createUtils(
  options: Pick<RouterUtilsOptions<TestClient>, 'prefix' | 'queryInterceptors' | 'plugins'> & {
    linkPlugin?: boolean
  } = {},
) {
  const link = new StandardLink<object>(
    {
      encodeInput: async (input, path, { signal }) => ({
        method: 'POST',
        url: `/${path.join('/')}`,
        headers: {},
        body: input,
        signal,
      }),
      decodeResponse: async (response) => ({
        kind: 'output',
        output: await response.resolveBody(),
      }),
    },
    {
      send: async (request, path): Promise<StandardLazyResponse> => {
        const reply = await handlers[path.join('.') as keyof typeof handlers](request.body as any)

        return {
          status: 200,
          headers: {
            ...(reply.tags && { 'orpc-cache-tag': encodeCacheTagHeader(reply.tags) }),
            ...(reply.revalidatedTags && {
              'orpc-cache-tag-invalidation': encodeCacheTagHeader(reply.revalidatedTags),
            }),
          },
          resolveBody: async () => reply.output,
        }
      },
    },
    { plugins: options.linkPlugin === false ? [] : [new CacheLinkPlugin()] },
  )

  return createRouterUtils(createORPCClient<TestClient>(link), {
    prefix: options.prefix,
    queryInterceptors: options.queryInterceptors,
    plugins: options.plugins ?? [new CacheRevalidationUtilsPlugin()],
  })
}

function createListOptions(utils: ReturnType<typeof createUtils>) {
  return utils.planet.list.infiniteOptions({
    input: (cursor) => ({ cursor }),
    initialPageParam: 0,
    getNextPageParam: (_, pages) => pages.length,
  })
}

function createQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
}

/**
 * `vi.waitFor` polling every millisecond instead of every 50, which nearly every test here would pay.
 */
function waitFor(assertion: () => void) {
  return vi.waitFor(assertion, { interval: 1 })
}

async function observe(queryClient: QueryClient, options: any) {
  const observer = new QueryObserver(queryClient, options)
  observer.subscribe(() => {})
  await waitFor(() => expect(observer.getCurrentResult().status).toBe('success'))
  return observer
}

/**
 * Observes an infinite query until its first page loads, then fetches up to `pages` pages.
 */
async function observeList(queryClient: QueryClient, options: any, pages: 1 | 2 = 1) {
  const observer = new InfiniteQueryObserver(queryClient, options)
  observer.subscribe(() => {})
  await waitFor(() => expect(observer.getCurrentResult().status).toBe('success'))

  if (pages === 2) {
    await observer.fetchNextPage()
  }

  return observer
}

/**
 * Runs the update mutation, whose response revalidates `planet:${id}`.
 */
function update(utils: ReturnType<typeof createUtils>, queryClient: QueryClient, id = 1) {
  return new MutationObserver(queryClient, utils.planet.update.mutationOptions()).mutate({ id })
}

/**
 * Runs a mutation whose response revalidates the given tags.
 */
async function revalidate(
  utils: ReturnType<typeof createUtils>,
  queryClient: QueryClient,
  ...revalidatedTags: string[]
) {
  const mutation = new MutationObserver(queryClient, utils.planet.update.mutationOptions())
  handlers['planet.update'].mockResolvedValueOnce({ output: 'updated', revalidatedTags })
  await mutation.mutate({ id: 1 })
}

beforeEach(() => {
  version = 0
  vi.resetAllMocks()
})

describe('cacheRevalidationUtilsPlugin', () => {
  it('refetches the active queries tagged with the revalidated tags before the mutation succeeds', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()

    const planet1 = await observe(queryClient, utils.planet.find.queryOptions({ input: { id: 1 } }))
    const planet2 = await observe(queryClient, utils.planet.find.queryOptions({ input: { id: 2 } }))
    const me = await observe(queryClient, utils.user.me.queryOptions())

    const refetch = promiseWithResolvers<void>()
    handlers['planet.find'].mockImplementationOnce(async ({ id }) => {
      await refetch.promise
      return { output: `planet ${id} v${version}`, tags: [`planet:${id}`] }
    })

    const onSuccess = vi.fn(() =>
      queryClient.getQueryData(utils.planet.find.queryKey({ input: { id: 1 } })),
    )
    const mutation = new MutationObserver(
      queryClient,
      utils.planet.update.mutationOptions({ onSuccess }),
    )
    const mutate = mutation.mutate({ id: 1 })

    await waitFor(() => expect(handlers['planet.find']).toHaveBeenCalledTimes(3))
    expect(mutation.getCurrentResult().status).toBe('pending')
    expect(onSuccess).not.toHaveBeenCalled()

    refetch.resolve()
    await expect(mutate).resolves.toBe('updated 1')
    expect(onSuccess).toHaveReturnedWith('planet 1 v1')

    expect(planet1.getCurrentResult().data).toBe('planet 1 v1')
    expect(planet2.getCurrentResult().data).toBe('planet 2 v0')
    expect(planet2.getCurrentResult().isStale).toBe(false)
    expect(me.getCurrentResult().isStale).toBe(false)
    expect(handlers['user.me']).toHaveBeenCalledTimes(1)
  })

  it('revalidates a first load in flight once it lands, without holding the mutation back', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()

    const load = promiseWithResolvers<void>()
    handlers['planet.find'].mockImplementationOnce(async ({ id }) => {
      const output = `planet ${id} v${version}`
      await load.promise
      return { output, tags: [`planet:${id}`] }
    })

    const planet1 = new QueryObserver(
      queryClient,
      utils.planet.find.queryOptions({ input: { id: 1 } }),
    )
    planet1.subscribe(() => {})

    await expect(update(utils, queryClient)).resolves.toBe('updated 1')

    load.resolve()
    await waitFor(() => expect(planet1.getCurrentResult().data).toBe('planet 1 v1'))
  })

  it('checks only the landed fetch again, not every query', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()

    const load = promiseWithResolvers<void>()
    let held = false
    handlers['planet.find'].mockImplementation(async ({ id }) => {
      if (id === 1 && !held) {
        held = true
        await load.promise
      }

      return { output: `planet ${id}`, tags: ['planets'] }
    })

    await observe(queryClient, utils.planet.find.queryOptions({ input: { id: 2 } }))
    const planet1 = new QueryObserver(
      queryClient,
      utils.planet.find.queryOptions({ input: { id: 1 } }),
    )
    planet1.subscribe(() => {})

    await revalidate(utils, queryClient, 'planets')
    expect(handlers['planet.find']).toHaveBeenCalledTimes(3)

    load.resolve()
    await waitFor(() => expect(handlers['planet.find']).toHaveBeenCalledTimes(4))
    await waitFor(() => expect(queryClient.isFetching()).toBe(0))
    await new Promise((resolve) => setTimeout(resolve))

    expect(handlers['planet.find']).toHaveBeenCalledTimes(4)
  })

  it('leaves a first load in flight that fails alone', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()

    const load = promiseWithResolvers<void>()
    handlers['planet.find'].mockImplementationOnce(async () => {
      await load.promise
      throw new Error('load failed')
    })

    const planet1 = new QueryObserver(
      queryClient,
      utils.planet.find.queryOptions({ input: { id: 1 } }),
    )
    planet1.subscribe(() => {})

    await update(utils, queryClient)

    load.resolve()
    await waitFor(() => expect(planet1.getCurrentResult().status).toBe('error'))
    await new Promise((resolve) => setTimeout(resolve))

    expect(handlers['planet.find']).toHaveBeenCalledTimes(1)
  })

  it('invalidates unobserved fetches in flight once they land', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()
    const loaded = utils.planet.find.queryOptions({ input: { id: 1 } })
    const loading = utils.planet.find.queryOptions({ input: { id: 2 } })
    handlers['planet.find'].mockResolvedValueOnce({ output: 'planet 1', tags: ['planets'] })
    await queryClient.fetchQuery(loaded)

    const load = promiseWithResolvers<void>()
    handlers['planet.find'].mockImplementation(async ({ id }) => {
      await load.promise
      return { output: `planet ${id}`, tags: ['planets'] }
    })
    const refetch = queryClient.refetchQueries({ queryKey: loaded.queryKey })
    const prefetch = queryClient.prefetchQuery(loading)

    await revalidate(utils, queryClient, 'planets')

    load.resolve()
    await Promise.all([refetch, prefetch])

    await waitFor(() => {
      expect(queryClient.getQueryState(loaded.queryKey)?.isInvalidated).toBe(true)
      expect(queryClient.getQueryState(loading.queryKey)?.isInvalidated).toBe(true)
    })
  })

  it('refetches a fetch in flight once when two mutations settle over it', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()

    const load = promiseWithResolvers<void>()
    handlers['planet.find'].mockImplementationOnce(async ({ id }) => {
      await load.promise
      return { output: `planet ${id} v0`, tags: [`planet:${id}`] }
    })
    const planet1 = new QueryObserver(
      queryClient,
      utils.planet.find.queryOptions({ input: { id: 1 } }),
    )
    planet1.subscribe(() => {})

    await update(utils, queryClient)
    await update(utils, queryClient)
    load.resolve()
    await waitFor(() => expect(planet1.getCurrentResult().data).toBe('planet 1 v2'))
    await waitFor(() => expect(queryClient.isFetching()).toBe(0))

    expect(handlers['planet.find']).toHaveBeenCalledTimes(2)
  })

  it('holds the mutation until affected data is fresh, even when its refetch was already running', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()
    const planet1 = await observe(queryClient, utils.planet.find.queryOptions({ input: { id: 1 } }))

    // The first update's refetch is still running when the second update answers.
    const load = promiseWithResolvers<void>()
    handlers['planet.find'].mockImplementationOnce(async ({ id }) => {
      const reply = { output: `planet ${id} v${version}`, tags: [`planet:${id}`] }
      await load.promise
      return reply
    })
    const first = update(utils, queryClient)
    await waitFor(() => expect(handlers['planet.find']).toHaveBeenCalledTimes(2))
    const second = update(utils, queryClient).then(() => planet1.getCurrentResult().data)
    await waitFor(() => expect(handlers['planet.update']).toHaveBeenCalledTimes(2))
    load.resolve()

    await expect(second).resolves.toBe('planet 1 v2')
    await first
    expect(handlers['planet.find']).toHaveBeenCalledTimes(3)
  })

  it('lets a tagged fetch in flight from other utils land as well', async () => {
    const utils = createUtils({ prefix: 'api' })
    const other = createUtils({ prefix: 'other' })
    const queryClient = createQueryClient()
    const planet1 = await observe(queryClient, other.planet.find.queryOptions({ input: { id: 1 } }))

    const load = promiseWithResolvers<void>()
    handlers['planet.find'].mockImplementationOnce(async () => {
      await load.promise
      return { output: 'read before the update', tags: ['planet:1'] }
    })
    void planet1.refetch()
    await waitFor(() => expect(handlers['planet.find']).toHaveBeenCalledTimes(2))

    const updated = update(utils, queryClient)
    await waitFor(() => expect(handlers['planet.update']).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve))
    expect(handlers['planet.find']).toHaveBeenCalledTimes(2) // not restarted
    load.resolve()
    await updated

    expect(planet1.getCurrentResult().data).toBe('planet 1 v1')
  })

  it('waits only on fetches it could ever affect', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()
    const elsewhere = promiseWithResolvers<string>()
    void queryClient.prefetchQuery({ queryKey: ['elsewhere'], queryFn: () => elsewhere.promise })
    const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries')

    await update(utils, queryClient)
    elsewhere.resolve('done')
    await new Promise((resolve) => setTimeout(resolve))

    expect(invalidateQueries).toHaveBeenCalledTimes(1)
  })

  it('lets an observed affected fetch in flight land, then refetches it once before the mutation succeeds', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()
    const planet1 = await observe(queryClient, utils.planet.find.queryOptions({ input: { id: 1 } }))

    const load = promiseWithResolvers<void>()
    handlers['planet.find'].mockImplementationOnce(async () => {
      await load.promise
      return { output: 'read before the update', tags: ['planet:1'] }
    })
    void planet1.refetch()
    await waitFor(() => expect(handlers['planet.find']).toHaveBeenCalledTimes(2))

    const updated = update(utils, queryClient)
    await waitFor(() => expect(handlers['planet.update']).toHaveBeenCalledTimes(1))
    load.resolve()
    await updated

    expect(planet1.getCurrentResult().data).toBe('planet 1 v1')
    expect(handlers['planet.find']).toHaveBeenCalledTimes(3)
  })

  it('shares the response tags with every reader of a call', async () => {
    const seen: string[][] = []
    const utils = createUtils({
      queryInterceptors: [
        async ({ next, ...options }) => {
          const pluginContext = { tags: [], revalidatedTags: [] }
          const context = { ...options.context, [CACHE_LINK_PLUGIN_CONTEXT_SYMBOL]: pluginContext }
          const output = await next({ ...options, context })
          seen.push(pluginContext.tags)
          return output
        },
      ],
      plugins: [new CacheRevalidationUtilsPlugin(), new CacheRevalidationUtilsPlugin()],
    })
    const queryClient = createQueryClient()

    const planet1 = await observe(queryClient, utils.planet.find.queryOptions({ input: { id: 1 } }))
    expect(seen).toEqual([['planet:1']])

    await update(utils, queryClient)

    expect(planet1.getCurrentResult().data).toBe('planet 1 v1')
  })

  it('marks inactive affected queries stale without waiting for them', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()

    await queryClient.fetchQuery(utils.planet.find.queryOptions({ input: { id: 1 } }))

    await update(utils, queryClient)

    expect(
      queryClient.getQueryState(utils.planet.find.queryKey({ input: { id: 1 } }))?.isInvalidated,
    ).toBe(true)
    expect(handlers['planet.find']).toHaveBeenCalledTimes(1)
  })

  it('succeeds the mutation even if a refetch fails', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()

    const planet1 = await observe(queryClient, utils.planet.find.queryOptions({ input: { id: 1 } }))
    handlers['planet.find'].mockRejectedValueOnce(new Error('refetch failed'))

    await expect(update(utils, queryClient)).resolves.toBe('updated 1')

    expect(planet1.getCurrentResult().status).toBe('error')
    expect(planet1.getCurrentResult().data).toBe('planet 1 v0')
  })

  it('invalidates nothing when the mutation fails or revalidates no tags', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()
    const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries')

    await observe(queryClient, utils.planet.find.queryOptions({ input: { id: 1 } }))
    const mutation = new MutationObserver(queryClient, utils.planet.update.mutationOptions())

    handlers['planet.update'].mockRejectedValueOnce(new Error('failed'))
    await expect(mutation.mutate({ id: 1 })).rejects.toThrow('failed')

    handlers['planet.update'].mockResolvedValueOnce({ output: 'updated 1' })
    await expect(mutation.mutate({ id: 1 })).resolves.toBe('updated 1')

    expect(invalidateQueries).not.toHaveBeenCalled()
  })

  it('never invalidates from a query response', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()
    const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries')

    handlers['user.me'].mockResolvedValueOnce({ output: 'me', revalidatedTags: ['planet:1'] })
    await observe(queryClient, utils.user.me.queryOptions())

    expect(invalidateQueries).not.toHaveBeenCalled()
  })

  it('tracks the tags of each loaded infinite query page', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()

    const observer = await observeList(queryClient, createListOptions(utils), 2)

    await revalidate(utils, queryClient, 'unrelated')
    expect(observer.getCurrentResult().isStale).toBe(false)

    await revalidate(utils, queryClient, 'page:0')
    expect(handlers['planet.list']).toHaveBeenCalledTimes(4)

    await revalidate(utils, queryClient, 'page:1')
    expect(handlers['planet.list']).toHaveBeenCalledTimes(6)
  })

  it('keeps tags reported during a server render through dehydration', async () => {
    const utils = createUtils()
    const serverQueryClient = createQueryClient()

    await serverQueryClient.prefetchQuery(utils.planet.find.queryOptions({ input: { id: 1 } }))
    await serverQueryClient.prefetchQuery(utils.planet.find.queryOptions({ input: { id: 2 } }))
    await serverQueryClient.prefetchInfiniteQuery({ ...createListOptions(utils), pages: 2 })

    const queryClient = createQueryClient()
    hydrate(queryClient, JSON.parse(JSON.stringify(dehydrate(serverQueryClient))))

    const planet1 = await observe(queryClient, utils.planet.find.queryOptions({ input: { id: 1 } }))
    const planet2 = await observe(queryClient, utils.planet.find.queryOptions({ input: { id: 2 } }))
    const list = new InfiniteQueryObserver(queryClient, createListOptions(utils))
    list.subscribe(() => {})

    await update(utils, queryClient)

    expect(planet1.getCurrentResult().data).toBe('planet 1 v1')
    expect(planet2.getCurrentResult().data).toBe('planet 2 v0')
    expect(list.getCurrentResult().data?.pages).toEqual([['page 0 v0'], ['page 1 v0']])
    expect(handlers['planet.find']).toHaveBeenCalledTimes(3)
    expect(handlers['planet.list']).toHaveBeenCalledTimes(2)
  })

  describe('treats data committed outside its own fetch as untracked', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(1000)
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('when newer data rendered without tags is hydrated over it', async () => {
      const utils = createUtils()
      const queryClient = createQueryClient()
      await observe(queryClient, utils.planet.find.queryOptions({ input: { id: 1 } }))

      vi.setSystemTime(2000)
      const serverQueryClient = createQueryClient()
      await serverQueryClient.prefetchQuery(
        createUtils({ linkPlugin: false }).planet.find.queryOptions({ input: { id: 1 } }),
      )
      hydrate(queryClient, JSON.parse(JSON.stringify(dehydrate(serverQueryClient))))

      await revalidate(utils, queryClient, 'unrelated')
      expect(handlers['planet.find']).toHaveBeenCalledTimes(3)
    })

    it('when newer data rendered without the plugin is hydrated over it', async () => {
      const utils = createUtils()
      const queryClient = createQueryClient()
      await observe(queryClient, utils.planet.find.queryOptions({ input: { id: 1 } }))

      vi.setSystemTime(2000)
      const serverQueryClient = createQueryClient()
      await serverQueryClient.prefetchQuery(
        createUtils({ plugins: [] }).planet.find.queryOptions({ input: { id: 1 } }),
      )
      hydrate(queryClient, JSON.parse(JSON.stringify(dehydrate(serverQueryClient))))

      await revalidate(utils, queryClient, 'unrelated')
      expect(handlers['planet.find']).toHaveBeenCalledTimes(3)
    })

    it('when a pending server query is streamed over it', async () => {
      const utils = createUtils()
      const queryClient = createQueryClient()
      const planet1 = await observe(
        queryClient,
        utils.planet.find.queryOptions({ input: { id: 1 } }),
      )

      vi.setSystemTime(2000)
      const load = promiseWithResolvers<void>()
      handlers['planet.find'].mockImplementationOnce(async ({ id }) => {
        await load.promise
        return { output: `planet ${id} streamed`, tags: [`planet:${id}`] }
      })
      const serverQueryClient = createQueryClient()
      void serverQueryClient.prefetchQuery(utils.planet.find.queryOptions({ input: { id: 1 } }))
      hydrate(queryClient, dehydrate(serverQueryClient, { shouldDehydrateQuery: () => true }))
      load.resolve()
      await waitFor(() => expect(planet1.getCurrentResult().data).toBe('planet 1 streamed'))

      await revalidate(utils, queryClient, 'unrelated')
      expect(handlers['planet.find']).toHaveBeenCalledTimes(3)
    })

    it('when it is set with setQueryData, even in the millisecond it was fetched', async () => {
      const utils = createUtils()
      const queryClient = createQueryClient()
      const queryKey = utils.planet.find.queryKey({ input: { id: 1 } })
      await queryClient.fetchQuery(utils.planet.find.queryOptions({ input: { id: 1 } }))

      queryClient.setQueryData(queryKey, 'optimistic')

      await revalidate(utils, queryClient, 'unrelated')
      expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true)
    })
  })

  it('trims the page tags of a full infinite fetch beyond maxPages', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()
    const listOptions = { ...createListOptions(utils), maxPages: 2 }

    await queryClient.prefetchInfiniteQuery({ ...listOptions, pages: 3 })
    expect(queryClient.getQueryData(listOptions.queryKey)?.pages).toEqual([
      ['page 1 v0'],
      ['page 2 v0'],
    ])

    await revalidate(utils, queryClient, 'page:0')
    expect(queryClient.getQueryState(listOptions.queryKey)?.isInvalidated).toBe(false)

    await revalidate(utils, queryClient, 'page:2')
    expect(queryClient.getQueryState(listOptions.queryKey)?.isInvalidated).toBe(true)
  })

  it('revalidates hydrated queries rendered without tags until a fetch reveals them', async () => {
    const utils = createUtils({ prefix: 'api' })
    const serverUtils = createUtils({ prefix: 'api', linkPlugin: false })
    const serverQueryClient = createQueryClient()

    const planet1Options = utils.planet.find.queryOptions({ input: { id: 1 } })
    const planet2Options = utils.planet.find.queryOptions({ input: { id: 2 } })
    const listOptions = createListOptions(utils)
    const streamedKey = utils.planet.find.key({ type: 'streamed' })
    const otherPrefixKey = createUtils({ prefix: 'other' }).planet.find.queryKey({
      input: { id: 1 },
    })

    await serverQueryClient.prefetchQuery(
      serverUtils.planet.find.queryOptions({ input: { id: 1 } }),
    )
    await serverQueryClient.prefetchQuery(
      serverUtils.planet.find.queryOptions({ input: { id: 2 } }),
    )
    await serverQueryClient.prefetchInfiniteQuery(createListOptions(serverUtils))
    serverQueryClient.setQueryData(streamedKey, ['streamed'])
    serverQueryClient.setQueryData(otherPrefixKey, 'other prefix')
    serverQueryClient.setQueryData(['custom'], 'custom')

    const queryClient = createQueryClient()
    hydrate(queryClient, dehydrate(serverQueryClient))

    const planet1 = await observe(queryClient, planet1Options)
    const planet2 = await observe(queryClient, planet2Options)
    const list = new InfiniteQueryObserver(queryClient, listOptions)
    list.subscribe(() => {})
    await list.fetchNextPage()

    await update(utils, queryClient)

    expect(planet1.getCurrentResult().data).toBe('planet 1 v1')
    expect(planet2.getCurrentResult().data).toBe('planet 2 v1')
    expect(list.getCurrentResult().data?.pages).toEqual([['page 0 v1'], ['page 1 v1']])
    expect(queryClient.getQueryState(streamedKey)?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(otherPrefixKey)?.isInvalidated).toBe(false)
    expect(queryClient.getQueryState(['custom'])?.isInvalidated).toBe(false)

    await update(utils, queryClient, 2)

    expect(planet1.getCurrentResult().data).toBe('planet 1 v1')
    expect(planet2.getCurrentResult().data).toBe('planet 2 v2')
    expect(list.getCurrentResult().data?.pages).toEqual([['page 0 v1'], ['page 1 v1']])
  })

  it('lines up infinite query page tags with pages fetched in either direction under maxPages', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()

    const observer = new InfiniteQueryObserver(
      queryClient,
      utils.planet.list.infiniteOptions({
        input: (cursor) => ({ cursor }),
        initialPageParam: 1,
        getNextPageParam: (_, __, last) => last + 1,
        getPreviousPageParam: (_, __, first) => first - 1,
        maxPages: 2,
      }),
    )
    observer.subscribe(() => {})
    await waitFor(() => expect(observer.getCurrentResult().status).toBe('success'))
    await observer.fetchNextPage()
    await observer.fetchPreviousPage()
    expect(observer.getCurrentResult().data?.pages).toEqual([['page 0 v0'], ['page 1 v0']])

    await revalidate(utils, queryClient, 'page:2')
    expect(handlers['planet.list']).toHaveBeenCalledTimes(3)

    await revalidate(utils, queryClient, 'page:0')
    expect(handlers['planet.list']).toHaveBeenCalledTimes(5)
  })

  it('tracks a first page fetched as the next page', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()

    const observer = new InfiniteQueryObserver(queryClient, {
      ...createListOptions(utils),
      enabled: false,
    })
    await observer.fetchNextPage()
    expect(observer.getCurrentResult().data?.pages).toEqual([['page 0 v0']])

    await revalidate(utils, queryClient, 'unrelated')
    expect(observer.getCurrentResult().isStale).toBe(false)

    await revalidate(utils, queryClient, 'page:0')
    expect(queryClient.getQueryState(createListOptions(utils).queryKey)?.isInvalidated).toBe(true)
  })

  it('keeps pages with unknown tags unknown when another page is fetched', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()
    const listOptions = createListOptions(utils)
    queryClient.setQueryData(listOptions.queryKey, { pages: [['seeded']], pageParams: [0] })

    const observer = new InfiniteQueryObserver(queryClient, listOptions)
    observer.subscribe(() => {})
    await observer.fetchNextPage()
    expect(handlers['planet.list']).toHaveBeenCalledTimes(1)

    await revalidate(utils, queryClient, 'unrelated')

    expect(handlers['planet.list']).toHaveBeenCalledTimes(3)
  })

  it('forgets the tags of pages set with setQueryData when another page is fetched', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()
    const listOptions = createListOptions(utils)
    const observer = await observeList(queryClient, listOptions)

    queryClient.setQueryData(listOptions.queryKey, (data: any) => ({ ...data }))
    await observer.fetchNextPage()
    expect(handlers['planet.list']).toHaveBeenCalledTimes(2)

    await revalidate(utils, queryClient, 'unrelated')

    expect(handlers['planet.list']).toHaveBeenCalledTimes(4)
  })

  it('does not pair a fetched page with tags left over from a failed refetch', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()

    const observer = new InfiniteQueryObserver(queryClient, {
      ...createListOptions(utils),
      maxPages: 2,
    })
    observer.subscribe(() => {})
    await waitFor(() => expect(observer.getCurrentResult().status).toBe('success'))
    await observer.fetchNextPage()

    handlers['planet.list'].mockResolvedValueOnce({ output: ['page 0 changed'], tags: ['changed'] })
    handlers['planet.list'].mockRejectedValueOnce(new Error('page failed'))
    await observer.refetch()
    await observer.fetchNextPage()
    expect(observer.getCurrentResult().data?.pages).toEqual([['page 1 v0'], ['page 2 v0']])

    await revalidate(utils, queryClient, 'page:1')

    expect(handlers['planet.list']).toHaveBeenCalledTimes(7)
  })

  it('keeps infinite query page tags lined up when a refetch of all pages retries', async () => {
    const utils = createUtils()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: 1, retryDelay: 0, staleTime: Infinity } },
    })

    const observer = await observeList(queryClient, createListOptions(utils), 2)

    handlers['planet.list'].mockImplementationOnce(async ({ cursor }) => ({
      output: [`page ${cursor} v${version}`],
      tags: [`page:${cursor}`],
    }))
    handlers['planet.list'].mockRejectedValueOnce(new Error('page failed'))
    await observer.refetch()
    expect(handlers['planet.list']).toHaveBeenCalledTimes(5)

    await revalidate(utils, queryClient, 'unrelated')

    expect(handlers['planet.list']).toHaveBeenCalledTimes(5)
  })

  it('does not trust page tags from a refetch that failed partway', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()

    const observer = await observeList(queryClient, createListOptions(utils), 2)

    handlers['planet.list'].mockResolvedValueOnce({ output: ['page 0 changed'], tags: ['changed'] })
    handlers['planet.list'].mockRejectedValueOnce(new Error('page failed'))
    await observer.refetch()
    expect(observer.getCurrentResult().data?.pages).toEqual([['page 0 v0'], ['page 1 v0']])

    await revalidate(utils, queryClient, 'page:0')

    expect(handlers['planet.list']).toHaveBeenCalledTimes(6)
  })

  it('keeps the page tags of data a refetch that failed partway left in place', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()

    const observer = await observeList(queryClient, createListOptions(utils), 2)

    handlers['planet.list'].mockResolvedValueOnce({ output: ['page 0 changed'], tags: ['changed'] })
    handlers['planet.list'].mockRejectedValueOnce(new Error('page failed'))
    await observer.refetch()

    await revalidate(utils, queryClient, 'changed')

    expect(handlers['planet.list']).toHaveBeenCalledTimes(4)
  })

  describe('while a fetch of all pages is under way', () => {
    const reply = ({ cursor }: { cursor: number }): Reply => ({
      output: [`page ${cursor} v${version}`],
      tags: [`page:${cursor}`],
    })

    it('checks an observed fetch for one more page once it settles', async () => {
      const utils = createUtils()
      const queryClient = createQueryClient()
      const observer = await observeList(queryClient, createListOptions(utils))

      const page1 = promiseWithResolvers<void>()
      handlers['planet.list'].mockImplementationOnce(async (input) => {
        const output = reply(input)
        await page1.promise
        return output
      })
      const next = observer.fetchNextPage()
      await waitFor(() => expect(handlers['planet.list']).toHaveBeenCalledTimes(2))

      await revalidate(utils, queryClient, 'page:1')
      page1.resolve()
      await next

      await waitFor(() => expect(handlers['planet.list']).toHaveBeenCalledTimes(4))
    })

    it('refetches again when a fetch for one more page cancels it', async () => {
      const utils = createUtils()
      const queryClient = createQueryClient()
      const observer = await observeList(queryClient, createListOptions(utils))

      // The refetch the revalidation starts hangs, and a fetch for the next page cancels it.
      const page0 = promiseWithResolvers<void>()
      handlers['planet.list'].mockImplementationOnce(async (input) => {
        await page0.promise
        return reply(input)
      })
      version++
      const revalidated = revalidate(utils, queryClient, 'page:0')
      await waitFor(() => expect(handlers['planet.list']).toHaveBeenCalledTimes(2))
      await observer.fetchNextPage()
      page0.resolve()
      await revalidated

      await waitFor(() =>
        expect(observer.getCurrentResult().data?.pages).toEqual([['page 0 v1'], ['page 1 v1']]),
      )
    })

    it('refetches again even when the revalidation came before any fetch here', async () => {
      const utils = createUtils()
      const serverQueryClient = createQueryClient()
      await serverQueryClient.prefetchInfiniteQuery(createListOptions(utils))
      const queryClient = createQueryClient()
      hydrate(queryClient, dehydrate(serverQueryClient))

      version++
      await revalidate(utils, queryClient, 'page:0')

      // Observing refetches the invalidated pages, and a fetch for the next page cancels that.
      const observer = new InfiniteQueryObserver(queryClient, createListOptions(utils))
      observer.subscribe(() => {})
      await observer.fetchNextPage()

      await waitFor(() =>
        expect(observer.getCurrentResult().data?.pages).toEqual([['page 0 v1'], ['page 1 v1']]),
      )
    })

    it('refetches again when the pages were already invalid, such as after a failed refetch', async () => {
      const utils = createUtils()
      const queryClient = createQueryClient()
      const observer = await observeList(queryClient, createListOptions(utils))

      handlers['planet.list'].mockRejectedValueOnce(new Error('down'))
      await observer.refetch()
      expect(observer.getCurrentResult().isError).toBe(true)

      const page0 = promiseWithResolvers<void>()
      handlers['planet.list'].mockImplementationOnce(async (input) => {
        await page0.promise
        return reply(input)
      })
      version++
      const revalidated = revalidate(utils, queryClient, 'page:0')
      await waitFor(() => expect(handlers['planet.list']).toHaveBeenCalledTimes(3))
      await observer.fetchNextPage()
      page0.resolve()
      await revalidated

      await waitFor(() =>
        expect(observer.getCurrentResult().data?.pages).toEqual([['page 0 v1'], ['page 1 v1']]),
      )
    })

    it('refetches again when the fetch for one more page finds none', async () => {
      const utils = createUtils()
      const queryClient = createQueryClient()
      const options = { ...createListOptions(utils), getNextPageParam: () => undefined }
      const observer = await observeList(queryClient, options)
      queryClient.setQueryData(options.queryKey, (data) => data && { ...data }) // tags unknown

      const page0 = promiseWithResolvers<void>()
      handlers['planet.list'].mockImplementationOnce(async (input) => {
        await page0.promise
        return reply(input)
      })
      version++
      const revalidated = revalidate(utils, queryClient, 'unrelated')
      await waitFor(() => expect(handlers['planet.list']).toHaveBeenCalledTimes(2))
      await observer.fetchNextPage()
      page0.resolve()
      await revalidated

      await waitFor(() => expect(observer.getCurrentResult().data?.pages).toEqual([['page 0 v1']]))
    })

    it('refetches again when that fetch finds none and no response landed here before', async () => {
      const utils = createUtils()
      const options = { ...createListOptions(utils), getNextPageParam: () => undefined }
      const serverQueryClient = createQueryClient()
      await serverQueryClient.prefetchInfiniteQuery(options)
      const queryClient = createQueryClient()
      hydrate(queryClient, dehydrate(serverQueryClient))

      version++
      await revalidate(utils, queryClient, 'page:0')

      // Observing refetches the invalidated page, and the fetch for a next page cancels that.
      const observer = new InfiniteQueryObserver(queryClient, options)
      observer.subscribe(() => {})
      await observer.fetchNextPage()

      await waitFor(() => expect(observer.getCurrentResult().data?.pages).toEqual([['page 0 v1']]))
    })

    it('leaves an invalidation made elsewhere to whoever made it', async () => {
      const utils = createUtils()
      const queryClient = createQueryClient()
      const options = createListOptions(utils)
      const observer = await observeList(queryClient, options)

      await queryClient.invalidateQueries({ queryKey: options.queryKey, refetchType: 'none' })
      await observer.fetchNextPage()
      await new Promise((resolve) => setTimeout(resolve))

      expect(handlers['planet.list']).toHaveBeenCalledTimes(2)
    })

    it('stops refetching for one more page once all pages were refetched', async () => {
      const utils = createUtils()
      const queryClient = createQueryClient()
      const observer = await observeList(queryClient, createListOptions(utils))

      await revalidate(utils, queryClient, 'page:0')
      expect(handlers['planet.list']).toHaveBeenCalledTimes(2)

      await observer.fetchNextPage()
      await new Promise((resolve) => setTimeout(resolve))

      expect(handlers['planet.list']).toHaveBeenCalledTimes(3)
    })

    it('leaves a cancelled refetch of queries fetched another way alone', async () => {
      const utils = createUtils()
      const queryClient = createQueryClient()
      await observe(queryClient, utils.planet.find.queryOptions({ input: { id: 1 } })) // the cache is watched

      const page0 = promiseWithResolvers<void>()
      const queryFn = vi.fn(async ({ pageParam }: { pageParam: number }) => [`page ${pageParam}`])
      const observer = await observeList(queryClient, {
        queryKey: ['elsewhere'],
        queryFn,
        initialPageParam: 0,
        getNextPageParam: (_: unknown, pages: unknown[]) => pages.length,
      })

      queryFn.mockImplementationOnce(async ({ pageParam }) => {
        await page0.promise
        return [`page ${pageParam}`]
      })
      void queryClient.invalidateQueries({ queryKey: ['elsewhere'] })
      await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2))
      await observer.fetchNextPage()
      page0.resolve()
      await new Promise((resolve) => setTimeout(resolve))

      expect(queryFn).toHaveBeenCalledTimes(3)
    })

    it('still invalidates when a refetch replaces it and is then cancelled', async () => {
      const utils = createUtils()
      const queryClient = createQueryClient()
      const options = createListOptions(utils)
      const observer = new InfiniteQueryObserver(queryClient, options)
      const unsubscribe = observer.subscribe(() => {})
      await waitFor(() => expect(observer.getCurrentResult().status).toBe('success'))

      handlers['planet.list'].mockImplementation(() => new Promise(() => {}))
      void observer.refetch()
      await waitFor(() => expect(handlers['planet.list']).toHaveBeenCalledTimes(2))
      const revalidated = revalidate(utils, queryClient, 'page:0')
      await waitFor(() => expect(handlers['planet.update']).toHaveBeenCalledTimes(1))
      await new Promise((resolve) => setTimeout(resolve))

      // A second refetch replaces the first, and leaving the query unobserved cancels and reverts it.
      void observer.refetch()
      await waitFor(() => expect(handlers['planet.list']).toHaveBeenCalledTimes(3))
      unsubscribe()
      await revalidated

      expect(queryClient.getQueryState(options.queryKey)?.isInvalidated).toBe(true)
    })

    it('judges it by the tags it lands with, whatever was set meanwhile', async () => {
      const utils = createUtils()
      const queryClient = createQueryClient()
      const observer = await observeList(queryClient, createListOptions(utils), 2)

      const page1 = promiseWithResolvers<void>()
      handlers['planet.list'].mockImplementationOnce(async (input) => reply(input))
      handlers['planet.list'].mockImplementationOnce(async (input) => {
        await page1.promise
        return reply(input)
      })
      void observer.refetch()
      await waitFor(() => expect(handlers['planet.list']).toHaveBeenCalledTimes(4))
      queryClient.setQueryData(createListOptions(utils).queryKey, (data) => data)

      const revalidated = revalidate(utils, queryClient, 'unrelated')
      await waitFor(() => expect(handlers['planet.update']).toHaveBeenCalledTimes(1))
      page1.resolve()
      await revalidated
      await new Promise((resolve) => setTimeout(resolve))

      expect(handlers['planet.list']).toHaveBeenCalledTimes(4)
    })

    it('drops the page tags of a fetch that a new one cancelled', async () => {
      const utils = createUtils()
      const queryClient = createQueryClient()
      const observer = await observeList(queryClient, createListOptions(utils), 2)

      const page1 = promiseWithResolvers<void>()
      handlers['planet.list'].mockResolvedValueOnce({ output: ['cancelled'], tags: ['cancelled'] })
      handlers['planet.list'].mockImplementationOnce(async (input) => {
        await page1.promise
        return reply(input)
      })
      void observer.refetch()
      await waitFor(() => expect(handlers['planet.list']).toHaveBeenCalledTimes(4))
      await observer.refetch()
      page1.resolve()

      await revalidate(utils, queryClient, 'cancelled')
      expect(handlers['planet.list']).toHaveBeenCalledTimes(6)
    })

    it('leaves out a late response of a fetch that a new one cancelled', async () => {
      const utils = createUtils()
      const queryClient = createQueryClient()
      const observer = await observeList(queryClient, createListOptions(utils), 2)

      const cancelled = promiseWithResolvers<void>()
      const page1 = promiseWithResolvers<void>()
      handlers['planet.list'].mockImplementationOnce(async () => {
        await cancelled.promise
        return { output: ['cancelled'], tags: ['cancelled'] }
      })
      void observer.refetch()
      await waitFor(() => expect(handlers['planet.list']).toHaveBeenCalledTimes(3))

      handlers['planet.list'].mockImplementationOnce(async (input) => reply(input))
      handlers['planet.list'].mockImplementationOnce(async (input) => {
        await page1.promise
        return reply(input)
      })
      const refetch = observer.refetch()
      await waitFor(() => expect(handlers['planet.list']).toHaveBeenCalledTimes(5))
      cancelled.resolve()
      await new Promise((resolve) => setTimeout(resolve))
      page1.resolve()
      await refetch

      await revalidate(utils, queryClient, 'cancelled')
      expect(handlers['planet.list']).toHaveBeenCalledTimes(5)

      await revalidate(utils, queryClient, 'page:0')
      expect(handlers['planet.list']).toHaveBeenCalledTimes(7)
    })
  })

  it('leaves out a late response of a query fetch that a new one cancelled', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()
    const observer = await observe(
      queryClient,
      utils.planet.find.queryOptions({ input: { id: 1 } }),
    )

    const cancelled = promiseWithResolvers<void>()
    const latest = promiseWithResolvers<void>()
    handlers['planet.find'].mockImplementationOnce(async () => {
      await cancelled.promise
      return { output: 'cancelled', tags: ['cancelled'] }
    })
    void observer.refetch()
    await waitFor(() => expect(handlers['planet.find']).toHaveBeenCalledTimes(2))

    handlers['planet.find'].mockImplementationOnce(async () => {
      await latest.promise
      return { output: 'latest', tags: ['latest'] }
    })
    const refetch = observer.refetch()
    await waitFor(() => expect(handlers['planet.find']).toHaveBeenCalledTimes(3))

    // Both responses arrive in one tick, the cancelled one last.
    latest.resolve()
    cancelled.resolve()
    await refetch
    expect(observer.getCurrentResult().data).toBe('latest')

    await revalidate(utils, queryClient, 'cancelled')
    expect(handlers['planet.find']).toHaveBeenCalledTimes(3)

    await revalidate(utils, queryClient, 'latest')
    expect(handlers['planet.find']).toHaveBeenCalledTimes(4)
  })

  it('leaves queries that never loaded data alone', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()

    handlers['planet.find'].mockRejectedValueOnce(new Error('not found'))
    const planet1 = new QueryObserver(
      queryClient,
      utils.planet.find.queryOptions({ input: { id: 1 } }),
    )
    planet1.subscribe(() => {})
    await waitFor(() => expect(planet1.getCurrentResult().status).toBe('error'))

    await update(utils, queryClient)

    expect(handlers['planet.find']).toHaveBeenCalledTimes(1)
  })

  it('leaves infinite queries reset to no data alone', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()
    const listOptions = createListOptions(utils)

    await queryClient.fetchInfiniteQuery(listOptions)
    await queryClient.resetQueries({ queryKey: listOptions.queryKey })

    await revalidate(utils, queryClient, 'page:0')

    expect(queryClient.getQueryState(listOptions.queryKey)?.isInvalidated).toBe(false)
  })

  it('revalidates infinite query pages a failed refetch left behind', async () => {
    const utils = createUtils()
    const listOptions = createListOptions(utils)

    const serverQueryClient = createQueryClient()
    await serverQueryClient.prefetchInfiniteQuery({ ...listOptions, pages: 2 })

    const queryClient = createQueryClient()
    hydrate(queryClient, dehydrate(serverQueryClient))

    const list = new InfiniteQueryObserver(queryClient, listOptions)
    list.subscribe(() => {})
    handlers['planet.list'].mockImplementationOnce(async ({ cursor }) => ({
      output: [`page ${cursor} v${version}`],
      tags: [`page:${cursor}`],
    }))
    handlers['planet.list'].mockRejectedValueOnce(new Error('page failed'))
    await list.refetch()
    expect(list.getCurrentResult().data?.pages).toEqual([['page 0 v0'], ['page 1 v0']])

    const mutation = new MutationObserver(queryClient, utils.planet.update.mutationOptions())
    handlers['planet.update'].mockImplementationOnce(async () => {
      version++
      return { output: 'updated', revalidatedTags: ['page:1'] }
    })
    await mutation.mutate({ id: 1 })

    expect(list.getCurrentResult().data?.pages).toEqual([['page 0 v1'], ['page 1 v1']])
  })

  it('treats queries fetched without reported tags as unknown', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()

    const planet1 = await observe(
      queryClient,
      createUtils({ linkPlugin: false }).planet.find.queryOptions({ input: { id: 1 } }),
    )

    await revalidate(utils, queryClient, 'unrelated')

    expect(planet1.getCurrentResult().data).toBe('planet 1 v0')
    expect(handlers['planet.find']).toHaveBeenCalledTimes(2)
  })

  it('keeps the tags of data a fetch commits unchanged, such as for a next page that does not exist', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()

    const observer = new InfiniteQueryObserver(queryClient, {
      ...createListOptions(utils),
      getNextPageParam: (_, pages) => (pages.length < 2 ? pages.length : undefined),
    })
    observer.subscribe(() => {})
    await waitFor(() => expect(observer.getCurrentResult().status).toBe('success'))
    await observer.fetchNextPage()
    await observer.fetchNextPage()
    expect(handlers['planet.list']).toHaveBeenCalledTimes(2)

    await revalidate(utils, queryClient, 'unrelated')

    expect(handlers['planet.list']).toHaveBeenCalledTimes(2)
  })

  it('keeps unknown tags unknown when a fetch commits the data unchanged', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()
    const listOptions = {
      ...createListOptions(utils),
      getNextPageParam: (_: unknown, pages: unknown[]) =>
        pages.length < 2 ? pages.length : undefined,
    }

    const observer = await observeList(queryClient, listOptions, 2)
    queryClient.setQueryData(listOptions.queryKey, (data) => data)
    await observer.fetchNextPage()
    expect(handlers['planet.list']).toHaveBeenCalledTimes(2)

    await revalidate(utils, queryClient, 'unrelated')

    expect(handlers['planet.list']).toHaveBeenCalledTimes(4)
  })

  it('leaves data another query function committed untracked', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()
    const queryKey = utils.planet.find.queryKey({ input: { id: 1 } })

    await queryClient.fetchQuery(utils.planet.find.queryOptions({ input: { id: 1 } }))
    await queryClient.fetchQuery({ queryKey, queryFn: async () => 'custom', staleTime: 0 })

    await revalidate(utils, queryClient, 'unrelated')

    expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true)
  })

  it('never records the tags of a failed fetch for what a later fetch commits', async () => {
    const fail = vi.fn(async ({ next }) => {
      await next()
      throw new Error('failed after the response')
    })
    const utils = createUtils({ queryInterceptors: [fail] })
    const queryClient = createQueryClient()
    const queryKey = utils.planet.find.queryKey({ input: { id: 1 } })

    await expect(
      queryClient.fetchQuery(utils.planet.find.queryOptions({ input: { id: 1 } })),
    ).rejects.toThrow('failed after the response')
    await queryClient.fetchQuery({ queryKey, queryFn: async () => 'custom' })

    await revalidate(utils, queryClient, 'unrelated')

    expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true)
  })

  it('passes through query functions called outside the query cache', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()
    const fnContext = { client: queryClient, signal: new AbortController().signal, meta: undefined }

    const query = utils.planet.find.queryOptions({ input: { id: 1 } })
    await expect(query.queryFn({ ...fnContext, queryKey: query.queryKey })).resolves.toBe(
      'planet 1 v0',
    )

    const infinite = createListOptions(utils)
    await expect(
      infinite.queryFn({
        ...fnContext,
        queryKey: infinite.queryKey,
        pageParam: 0,
        direction: 'forward',
      }),
    ).resolves.toEqual(['page 0 v0'])

    expect(queryClient.getQueryCache().getAll()).toEqual([])
  })

  it('watches each query cache once', async () => {
    const utils = createUtils()
    const queryClient = createQueryClient()
    const subscribe = vi.spyOn(queryClient.getQueryCache(), 'subscribe')

    await queryClient.fetchQuery(utils.planet.find.queryOptions({ input: { id: 1 } }))
    await queryClient.fetchQuery(utils.planet.find.queryOptions({ input: { id: 2 } }))

    expect(subscribe).toHaveBeenCalledTimes(1)
  })

  it('keeps the tags of each query client apart', async () => {
    const utils = createUtils()
    const queryClient1 = createQueryClient()
    const queryClient2 = createQueryClient()

    const planet1 = await observe(
      queryClient1,
      utils.planet.find.queryOptions({ input: { id: 1 } }),
    )
    const planet2 = await observe(
      queryClient2,
      utils.planet.find.queryOptions({ input: { id: 1 } }),
    )

    const mutation = new MutationObserver(queryClient1, utils.planet.update.mutationOptions())
    await mutation.mutate({ id: 1 })

    expect(planet1.getCurrentResult().data).toBe('planet 1 v1')
    expect(planet2.getCurrentResult().data).toBe('planet 1 v0')
    expect(planet2.getCurrentResult().isStale).toBe(false)
  })
})
