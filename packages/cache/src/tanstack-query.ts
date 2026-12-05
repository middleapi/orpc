import type { AnyNestedClient } from '@orpc/client'
import { toArray } from '@orpc/shared'
import type { RouterUtilsOptions, RouterUtilsPlugin } from '@orpc/tanstack-query'
import { SharedUtils } from '@orpc/tanstack-query'
import type { InfiniteData, Query, QueryCache, QueryClient, QueryKey } from '@tanstack/query-core'
import { CancelledError, partialMatchKey } from '@tanstack/query-core'

import type { CacheLinkPluginContext } from './link-plugin'
import { CACHE_LINK_PLUGIN_CONTEXT_SYMBOL } from './link-plugin'

type AnyQuery = Query<any, any, any, any>

type PageCacheTags = readonly string[] | null

/**
 * The cache tags kept in a query's state, so they travel with dehydration.
 * Unknown tags are `null`, which survives serialization.
 */
interface CacheTagsQueryState {
  /**
   * The tags each page of the data depends on, in page order. The data of
   * a query that is not infinite is one page.
   */
  orpcCacheTags?: readonly PageCacheTags[]

  /**
   * The `dataUpdateCount` and `dataUpdatedAt` of the data the tags describe.
   * Data committed any other way, such as by `setQueryData` or by hydrating
   * data rendered without the plugin, changes one of them and so leaves the
   * tags unknown.
   */
  orpcCacheTagsDataUpdateCount?: number
  orpcCacheTagsDataUpdatedAt?: number
}

/**
 * The tags of the data each query's running fetch is about to commit.
 */
const UNCOMMITTED_CACHE_TAGS = new WeakMap<AnyQuery, readonly PageCacheTags[]>()

/**
 * The data each query held when its running fetch started, with its tags if known.
 */
const FETCH_STARTS = new WeakMap<
  AnyQuery,
  { data: unknown; tags: readonly PageCacheTags[] | undefined }
>()

/**
 * The queries a revalidation invalidated, until a fetch loads all their data again.
 */
const REVALIDATED_QUERIES = new WeakSet<AnyQuery>()

/**
 * The query caches already watched for the commits of their fetches.
 */
const WATCHED_QUERY_CACHES = new WeakSet<QueryCache>()

/**
 * Calls `next` with a cache link plugin context, reusing one an outer reader
 * already placed, and returns the output along with the tags the response
 * carried, if anything reported them.
 */
async function callWithCacheTags<TOutput>({
  next,
  ...options
}: {
  next: (options: any) => Promise<TOutput>
  context: object
}) {
  const pluginContext =
    (options.context as CacheLinkPluginContext)[CACHE_LINK_PLUGIN_CONTEXT_SYMBOL] ?? {}

  const output = await next({
    ...options,
    context: { ...options.context, [CACHE_LINK_PLUGIN_CONTEXT_SYMBOL]: pluginContext },
  })

  return { output, ...pluginContext }
}

/**
 * Looks up the query being fetched by its hash, as `QueryClient#getQueryData`
 * does. A cancelled fetch has none: it commits nothing, so its late response
 * must not disturb the running one.
 */
function findQuery({
  client,
  queryKey,
  signal,
}: {
  client: QueryClient
  queryKey: QueryKey
  signal: AbortSignal
}): AnyQuery | undefined {
  return signal.aborted
    ? undefined
    : client.getQueryCache().get(client.defaultQueryOptions({ queryKey }).queryHash)
}

/**
 * Holds the tags of the data the running fetch is about to commit, and
 * records them in the query's state once it does. A fetch that fails keeps
 * the tags of the data it leaves in place.
 */
function setUncommittedCacheTags(
  client: QueryClient,
  query: AnyQuery,
  tags: readonly PageCacheTags[],
): void {
  UNCOMMITTED_CACHE_TAGS.set(query, tags)
  watchQueryCache(client)
}

/**
 * Watches the client's query cache, once, for the fetches that commit tags
 * and the revalidations they must not clear.
 */
function watchQueryCache(client: QueryClient): void {
  const queryCache = client.getQueryCache()

  if (WATCHED_QUERY_CACHES.has(queryCache)) {
    return
  }

  WATCHED_QUERY_CACHES.add(queryCache)

  queryCache.subscribe((event) => {
    if (event.type !== 'updated') {
      return
    }

    const { query, action } = event

    if (action.type === 'fetch') {
      UNCOMMITTED_CACHE_TAGS.delete(query)
      FETCH_STARTS.set(query, { data: query.state.data, tags: getPageCacheTags(query) })
    }

    if (action.type === 'success' && !action.manual) {
      const start = FETCH_STARTS.get(query)
      FETCH_STARTS.delete(query)

      // A fetch that commits the data it started from, such as one for a next page that does not exist, keeps its tags.
      const tags =
        UNCOMMITTED_CACHE_TAGS.get(query) ??
        (start !== undefined && start.data === query.state.data ? start.tags : undefined)

      if (tags !== undefined) {
        const state: CacheTagsQueryState = {
          orpcCacheTags: tags,
          orpcCacheTagsDataUpdateCount: query.state.dataUpdateCount,
          orpcCacheTagsDataUpdatedAt: query.state.dataUpdatedAt,
        }

        query.setState({ ...query.state, ...state })
      }

      if (!query.state.fetchMeta?.fetchMore) {
        REVALIDATED_QUERIES.delete(query)
      } else if (REVALIDATED_QUERIES.has(query)) {
        // A fetch for one more page clears an invalidation without refetching
        // the other pages, such as when it cancels the refetch a revalidation
        // started. So the invalidation is put back once it has settled.
        void Promise.resolve().then(() =>
          client.invalidateQueries(
            { predicate: (other) => other === query },
            { cancelRefetch: false },
          ),
        )
      }
    }
  })
}

/**
 * Resolves once the fetch the query is running has settled. A cancelled fetch
 * is followed into the one that replaced it, if any, since only that one
 * commits or reverts the query.
 */
async function settled(query: AnyQuery): Promise<void> {
  let promise: unknown

  while (promise !== query.promise) {
    promise = query.promise

    if (
      !(await Promise.resolve(promise).then(
        () => false,
        (error) => error instanceof CancelledError,
      ))
    ) {
      return
    }
  }
}

/**
 * The tags of each page of the loaded data, if recorded.
 */
function getPageCacheTags(query: AnyQuery): readonly PageCacheTags[] | undefined {
  const state = query.state as CacheTagsQueryState

  return state.orpcCacheTagsDataUpdateCount === query.state.dataUpdateCount &&
    state.orpcCacheTagsDataUpdatedAt === query.state.dataUpdatedAt
    ? state.orpcCacheTags
    : undefined
}

/**
 * The tags the loaded data depends on, or `undefined` when some of it was not
 * fetched with its tags reported, such as data hydrated from a server render
 * that did not report them.
 */
function getCacheTags(query: AnyQuery): readonly string[] | undefined {
  const pageTags = getPageCacheTags(query)

  return pageTags?.every((tags) => tags !== null) ? pageTags.flat() : undefined
}

/**
 * Tracks the cache tags the server reports for queries and infinite queries.
 * When a mutation revalidates tags, invalidates the affected queries and waits
 * for active ones to refetch; data with unknown tags counts as affected, and
 * fetches in flight are checked once they land. Needs `CacheLinkPlugin` on
 * the link.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#tanstack-query | Cache Helpers - TanStack Query}
 */
export class CacheRevalidationUtilsPlugin<
  T extends AnyNestedClient = any,
> implements RouterUtilsPlugin<T> {
  readonly name = '~cache-revalidation'

  init(options: RouterUtilsOptions<T>): RouterUtilsOptions<T> {
    const utils = new SharedUtils(toArray(options.path), options)
    const queryFilterKey = utils.key({ type: 'query' })
    const infiniteFilterKey = utils.key({ type: 'infinite' })
    const isUtilsQuery = (query: AnyQuery) =>
      partialMatchKey(query.queryKey, queryFilterKey) ||
      partialMatchKey(query.queryKey, infiniteFilterKey)

    return {
      ...options,
      queryInterceptors: [
        ...toArray(options.queryInterceptors),
        async (interceptorOptions) => {
          const { output, tags = null } = await callWithCacheTags(interceptorOptions)
          const query = findQuery(interceptorOptions.fnContext)

          if (query !== undefined) {
            setUncommittedCacheTags(interceptorOptions.fnContext.client, query, [tags])
          }

          return output
        },
      ],
      infiniteInterceptors: [
        ...toArray(options.infiniteInterceptors),
        async (interceptorOptions) => {
          const { output, tags = null } = await callWithCacheTags(interceptorOptions)
          const { client } = interceptorOptions.fnContext
          const query = findQuery(interceptorOptions.fnContext)

          if (query === undefined) {
            return output
          }

          const fetchMore = query.state.fetchMeta?.fetchMore
          const { maxPages } = query.options
          let current: readonly PageCacheTags[]

          if (fetchMore === undefined) {
            current = UNCOMMITTED_CACHE_TAGS.get(query) ?? []
          } else {
            const pages = (query.state.data as InfiniteData<unknown> | undefined)?.pages ?? []

            current = getPageCacheTags(query) ?? pages.map(() => null)
          }

          const backward = fetchMore?.direction === 'backward'
          const pageTags = backward ? [tags, ...current] : [...current, tags]

          if (maxPages && pageTags.length > maxPages) {
            if (backward) {
              pageTags.pop()
            } else {
              pageTags.shift()
            }
          }

          setUncommittedCacheTags(client, query, pageTags)

          return output
        },
      ],
      mutationInterceptors: [
        ...toArray(options.mutationInterceptors),
        async (interceptorOptions) => {
          const { output, revalidatedTags = [] } = await callWithCacheTags(interceptorOptions)

          if (!revalidatedTags.length) {
            return output
          }

          const { client } = interceptorOptions.fnContext
          watchQueryCache(client)

          const isAffected = (query: AnyQuery) => {
            const tags = getCacheTags(query)

            if (tags === undefined) {
              return query.state.data !== undefined && isUtilsQuery(query)
            }

            return tags.some((tag) => revalidatedTags.includes(tag))
          }

          /**
           * Whether to invalidate the query, remembering it until all its data is refetched.
           */
          const revalidates = (query: AnyQuery) => {
            const affected = isAffected(query)

            if (affected) {
              REVALIDATED_QUERIES.add(query)
            }

            return affected
          }

          // A fetch in flight may commit data read before the mutation, such
          // as one batched with it, and that commit clears an invalidation
          // made now. Restarting it does not help either: a response that
          // has already arrived still commits. So it is left to land and
          // checked then. Fetches this plugin could never affect, such as a
          // stream that stays open, are not waited on.
          const inFlight = client.getQueryCache().findAll({
            fetchStatus: 'fetching',
            predicate: (query) => isUtilsQuery(query) || getPageCacheTags(query) !== undefined,
          })

          const landed = inFlight.map((query) => {
            const checked = settled(query).then(() =>
              client.invalidateQueries(
                { predicate: (other) => other === query && revalidates(query) },
                { cancelRefetch: false },
              ),
            )

            // Observed data already known to be affected is waited for, while
            // a fetch whose tags are not known yet never holds the mutation back.
            return query.isActive() && isAffected(query) ? checked : undefined
          })

          await Promise.all([
            client.invalidateQueries({
              predicate: (query) => !inFlight.includes(query) && revalidates(query),
            }),
            ...landed,
          ])

          return output
        },
      ],
    }
  }
}
