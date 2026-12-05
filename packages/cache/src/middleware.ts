import type { Middleware, MiddlewareOptions } from '@orpc/server'
import type { Promisable, Value } from '@orpc/shared'
import { isAsyncIteratorObject, value } from '@orpc/shared'

import type { CacheHandlerPluginContext, CacheHandlerPluginLookup } from './handler-plugin'
import { CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL } from './handler-plugin'
import type { CacheContext, CacheEntry } from './types'

/**
 * The keys the `cache` middlewares further out on the procedure are filling.
 */
const OUTER_CACHE_KEYS_SYMBOL: unique symbol = /* @__PURE__ */ Symbol.for('ORPC_OUTER_CACHE_KEYS')

type MiddlewareValue<T, TInContext extends CacheContext, TInput> = Value<
  Promisable<T>,
  [options: MiddlewareOptions<TInContext, unknown, Record<never, never>>, input: TInput]
>

export interface CacheMiddlewareOptions<TInContext extends CacheContext, TInput> {
  /**
   * The cache key. It replaces the default, so procedures sharing a key share an entry.
   *
   * @default the procedure path and input
   */
  key?: MiddlewareValue<string | undefined, TInContext, TInput> | undefined

  /**
   * Tags associated with the entry. Revalidating any of them invalidates the
   * entry, and so does resolving to other tags than it was stored with.
   *
   * @default []
   */
  tags?: MiddlewareValue<readonly string[] | null | undefined, TInContext, TInput> | undefined

  /**
   * Fresh lifetime in milliseconds. `undefined` or `Infinity` means the entry never becomes stale.
   */
  ttl?: MiddlewareValue<number | undefined, TInContext, TInput> | undefined

  /**
   * Extra stale-while-revalidate window in milliseconds after `ttl`. With
   * `cache/waitUntil`, stale entries are served immediately while they refresh in the background.
   *
   * @default 0
   */
  swr?: MiddlewareValue<number | undefined, TInContext, TInput> | undefined

  /**
   * When resolved to `false`, skips both the cache lookup and the store for this request.
   *
   * @default true
   */
  enabled?: MiddlewareValue<boolean | undefined, TInContext, TInput> | undefined
}

/**
 * Creates a middleware that caches procedure output in the context's `cache/store`,
 * with tag-based revalidation and optional stale-while-revalidate.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#cache-middleware | Cache Helpers - Cache Middleware}
 */
export function cache<TInContext extends CacheContext, TInput>(
  options: CacheMiddlewareOptions<TInContext, TInput> = {},
): Middleware<TInContext, object, TInput, any, object> {
  return async function cache(middlewareOptions, input, done) {
    const { context, procedure, path } = middlewareOptions
    const pluginContext = (context as CacheHandlerPluginContext)[
      CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL
    ]

    const [enabled, givenTags] = await Promise.all([
      value(options.enabled, middlewareOptions, input),
      value(options.tags, middlewareOptions, input),
    ])

    // oxlint-disable-next-line unicorn/no-array-sort
    const tags = givenTags ? [...new Set(givenTags)].sort() : undefined
    const lookup: CacheHandlerPluginLookup = { procedure, path, tags, ttl: 0, swr: 0 }

    if (enabled === false) {
      pluginContext?.lookups.push(lookup)

      return middlewareOptions.next()
    }

    const [customKey, ttl, swr] = await Promise.all([
      value(options.key, middlewareOptions, input),
      value(options.ttl, middlewareOptions, input),
      value(options.swr, middlewareOptions, input),
    ])

    if (Number.isNaN(ttl) || Number.isNaN(swr)) {
      throw new TypeError('`ttl` and `swr` must be numbers, but one is NaN.')
    }

    if (
      customKey === undefined &&
      (isAsyncIteratorObject(input) || input instanceof ReadableStream)
    ) {
      throw new TypeError(
        'The default cache key cannot be built from an event iterator or stream input. Set a `key`.',
      )
    }

    const store = context['cache/store']
    const key = store.encodeKey(customKey ?? [path, input])

    const outerKeys =
      (context as { [OUTER_CACHE_KEYS_SYMBOL]?: string[] })[OUTER_CACHE_KEYS_SYMBOL] ?? []

    // An outer cache is already filling this key, and waiting for its lock would stall.
    if (outerKeys.includes(key)) {
      return middlewareOptions.next()
    }

    // Recorded before anything further in runs, so the plugin finds the outermost of stacked caches first.
    pluginContext?.lookups.push(lookup)

    const entry = await store.getOrSet(
      key,
      async () => {
        const { output } = await middlewareOptions.next({
          context: { [OUTER_CACHE_KEYS_SYMBOL]: [...outerKeys, key] },
        })

        if (isAsyncIteratorObject(output) || output instanceof ReadableStream) {
          await (isAsyncIteratorObject(output) ? output.return?.() : output.cancel())

          throw new TypeError('Event iterator and stream outputs cannot be cached.')
        }

        return output
      },
      { tags, ttl, swr, waitUntil: context['cache/waitUntil'] },
    )

    Object.assign(lookup, remainingLifetime(entry))

    return done({ output: entry.output })
  }
}

export interface RevalidateMiddlewareOptions<TInContext extends CacheContext, TInput, TOutput> {
  /**
   * The tags to revalidate: a non-empty list, or a function of the middleware
   * options, input, and output resolving to one. The output is typed by an
   * `.output()` declared before this middleware, which has not validated it
   * yet. A function resolving to an empty list, `null`, or `undefined` skips
   * the revalidation.
   */
  tags:
    | readonly [string, ...string[]]
    | ((
        options: MiddlewareOptions<TInContext, unknown, Record<never, never>>,
        input: TInput,
        output: TOutput,
      ) => Promisable<readonly string[] | null | undefined>)
}

/**
 * Creates a middleware that revalidates cache tags in the context's `cache/store`
 * after the procedure succeeds, typically on mutations.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#revalidate-middleware | Cache Helpers - Revalidate Middleware}
 */
export function revalidate<TInContext extends CacheContext, TInput, TOutput = any>(
  options: RevalidateMiddlewareOptions<TInContext, TInput, TOutput>,
): Middleware<TInContext, object, TInput, TOutput, object> {
  return async function revalidate(middlewareOptions, input) {
    const { context } = middlewareOptions
    const result = await middlewareOptions.next()

    const tags = await value(options.tags, middlewareOptions, input, result.output)

    if (tags?.length) {
      await context['cache/store'].revalidate({ tags: tags as [string, ...string[]] })

      const pluginContext = (context as CacheHandlerPluginContext)[
        CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL
      ]
      pluginContext?.revalidatedTags.push(...tags)
    }

    return result
  }
}

function remainingLifetime(entry: CacheEntry): {
  ttl: number | undefined
  swr: number | undefined
} {
  if (entry.expiresAt === undefined) {
    return { ttl: undefined, swr: undefined }
  }

  const now = Date.now()

  return {
    ttl: Math.max(0, entry.expiresAt - now),
    swr: Math.max(0, (entry.evictAt ?? Infinity) - Math.max(now, entry.expiresAt)),
  }
}
