import { createORPCClient } from '@orpc/client'
import { RPCLink } from '@orpc/client/fetch'
import { BatchLinkPlugin } from '@orpc/client/plugins'
import type { RouterClient } from '@orpc/server'
import { os } from '@orpc/server'
import { RPCHandler } from '@orpc/server/fetch'
import { BatchHandlerPlugin } from '@orpc/server/plugins'
import { createTanstackQueryUtils } from '@orpc/tanstack-query'
import {
  InfiniteQueryObserver,
  MutationObserver,
  QueryClient,
  QueryObserver,
} from '@tanstack/query-core'
import { z } from 'zod'

import type { CacheContext } from '../src'
import { cache, CacheHandlerPlugin, CacheLinkPlugin, revalidate } from '../src'
import { MemoryCacheStore } from '../src/adapters/memory'
import { CacheRevalidationUtilsPlugin } from '../src/tanstack-query'
import { mulberry32, sleep } from './__shared__/fuzz'

/**
 * Mounts, unmounts, refetches and pages queries at random while random
 * mutations revalidate them, over a server with latency. Once everything has
 * settled, returns each query left holding data the server no longer has:
 * an observed one must be current, any other at least invalidated.
 */
async function round(
  seed: number,
  options: { batch?: 'buffered' | 'streaming'; cached: boolean; maxPages?: number },
) {
  const random = mulberry32(seed)
  const planets = new Map([
    [1, 'a'],
    [2, 'b'],
    [3, 'c'],
    [4, 'd'],
    [5, 'e'],
  ])
  const pageOf = (cursor: number) => ({
    items: [cursor + 1, cursor + 2].filter((id) => planets.has(id)).map((id) => planets.get(id)),
    next: cursor + 2 < planets.size ? cursor + 2 : null,
  })

  const base = os.$context<CacheContext>()
  const router = {
    planet: {
      find: base
        .input(z.object({ id: z.number() }))
        .use(cache({ tags: (_, input) => [`planet:${input.id}`], enabled: options.cached }))
        .handler(async ({ input }) => {
          const name = planets.get(input.id)
          await sleep(random() * 6)
          return name
        }),
      list: base.use(cache({ tags: ['planets'], enabled: options.cached })).handler(async () => {
        const names = [...planets.values()]
        await sleep(random() * 6)
        return names
      }),
      pages: base
        .input(z.object({ cursor: z.number() }))
        .use(
          cache({
            tags: (_, input) =>
              [input.cursor + 1, input.cursor + 2]
                .filter((id) => planets.has(id))
                .map((id) => `planet:${id}`),
            enabled: options.cached,
          }),
        )
        .handler(async ({ input }) => {
          const page = pageOf(input.cursor)
          await sleep(random() * 6)
          return page
        }),
      rename: base
        .input(z.object({ id: z.number(), name: z.string() }))
        .use(revalidate({ tags: (_, input) => [`planet:${input.id}`, 'planets'] }))
        .handler(async ({ input }) => {
          await sleep(random() * 4)
          planets.set(input.id, input.name)
          await sleep(random() * 4)
          return input.name
        }),
    },
  }

  const store = new MemoryCacheStore()
  const handler = new RPCHandler(router, {
    plugins: [
      new BatchHandlerPlugin(),
      new CacheHandlerPlugin({ headers: ['orpc-cache-tag', 'orpc-cache-tag-invalidation'] }),
    ],
  })

  const client: RouterClient<typeof router> = createORPCClient(
    new RPCLink({
      origin: 'http://localhost',
      fetch: async (...args: ConstructorParameters<typeof Request>) => {
        await sleep(random() * 3)
        const { response } = await handler.handle(new Request(...args), {
          context: { 'cache/store': store },
        })
        await sleep(random() * 3)
        return response ?? new Response('Not Found', { status: 404 })
      },
      plugins: [
        ...(options.batch
          ? [
              new BatchLinkPlugin({
                mode: options.batch,
                groups: [{ condition: () => true, context: {} }],
              }),
            ]
          : []),
        new CacheLinkPlugin(),
      ],
    }),
  )

  const orpc = createTanstackQueryUtils(client, {
    plugins: [new CacheRevalidationUtilsPlugin()],
  })
  const queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  })

  const observers = new Map<
    string,
    { observer: QueryObserver<any, any, any, any, any>; off: () => void }
  >()
  const pending: Promise<unknown>[] = []
  const log: string[] = []
  let renames = 0

  const infiniteOptions = orpc.planet.pages.infiniteOptions({
    input: (cursor: number) => ({ cursor }),
    initialPageParam: 0,
    getNextPageParam: (last) => last.next,
    ...(options.maxPages
      ? {
          maxPages: options.maxPages,
          getPreviousPageParam: (first: any, _: any, firstParam: number) =>
            firstParam >= 2 ? firstParam - 2 : null,
        }
      : {}),
  })
  const optionsOf = (target: string): any =>
    target === 'infinite'
      ? infiniteOptions
      : target === 'list'
        ? orpc.planet.list.queryOptions()
        : orpc.planet.find.queryOptions({ input: { id: Number(target) } })

  for (let i = 0; i < 30; i++) {
    await sleep(random() * 5)

    const target = ['1', '2', '3', 'list', 'infinite', 'infinite'][Math.floor(random() * 6)]!
    const dice = random()

    if (dice < 0.35) {
      if (!observers.has(target)) {
        const observer =
          target === 'infinite'
            ? new InfiniteQueryObserver(queryClient, optionsOf(target))
            : new QueryObserver(queryClient, optionsOf(target))
        observers.set(target, { observer, off: observer.subscribe(() => {}) })
        log.push(`mount ${target}`)
      }
    } else if (dice < 0.45) {
      const mounted = observers.get(target)

      if (mounted) {
        mounted.off()
        observers.delete(target)
        log.push(`unmount ${target}`)
      }
    } else if (dice < 0.8) {
      const id = 1 + Math.floor(random() * 5)
      const name = `n${++renames}`
      const mutation = new MutationObserver(queryClient, orpc.planet.rename.mutationOptions())
      pending.push(mutation.mutate({ id, name }))
      log.push(`rename ${id} ${name}`)
    } else if (dice < 0.9) {
      const mounted = observers.get(target)

      if (mounted && target === 'infinite' && random() < 0.7) {
        const forward = !options.maxPages || random() < 0.6
        const observer = mounted.observer as unknown as InfiniteQueryObserver
        pending.push(forward ? observer.fetchNextPage() : observer.fetchPreviousPage())
        log.push(forward ? 'next' : 'previous')
      } else if (mounted) {
        pending.push(mounted.observer.refetch())
        log.push(`refetch ${target}`)
      }
    } else if (target !== 'infinite') {
      pending.push(queryClient.prefetchQuery(optionsOf(target)))
      log.push(`prefetch ${target}`)
    }
  }

  await Promise.all(pending)

  // Settled once nothing is fetching or mutating for a while.
  for (let quiet = 0; quiet < 6;) {
    await sleep(4)
    quiet = queryClient.isFetching() === 0 && queryClient.isMutating() === 0 ? quiet + 1 : 0
  }

  const violations: string[] = []

  for (const target of ['1', '2', '3', 'list', 'infinite']) {
    const state: any = queryClient.getQueryState(optionsOf(target).queryKey)

    if (state === undefined || state.data === undefined) {
      continue
    }

    const expected =
      target === 'infinite'
        ? { pages: state.data.pageParams.map(pageOf), pageParams: state.data.pageParams }
        : target === 'list'
          ? [...planets.values()]
          : planets.get(Number(target))

    const current = JSON.stringify(state.data) === JSON.stringify(expected)

    if (!current && (observers.has(target) || !state.isInvalidated)) {
      violations.push(
        `seed ${seed} ${JSON.stringify(options)}: ${target} holds ${JSON.stringify(state.data)}, server has ${JSON.stringify(expected)}, observed=${observers.has(target)} invalidated=${state.isInvalidated}\n  ${log.join(', ')}`,
      )
    }
  }

  for (const { off } of observers.values()) {
    off()
  }

  queryClient.clear()

  return violations
}

describe.each([
  { cached: true },
  { cached: false },
  { cached: true, batch: 'buffered' as const },
  { cached: true, batch: 'streaming' as const },
  { cached: false, batch: 'streaming' as const },
  { cached: true, maxPages: 2 },
  { cached: true, batch: 'buffered' as const, maxPages: 2 },
])('queries under random overlapping fetches and mutations %o', (options) => {
  it('leaves no observed query stale, and every other stale one invalidated', async () => {
    const violations = await Promise.all(
      Array.from({ length: 100 }, (_, seed) => round(seed + 1, options)),
    )

    expect(violations.flat().slice(0, 5)).toEqual([])
  })
})
