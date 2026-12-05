import type { AnyProcedure, Context } from '@orpc/server'
import type { ResponseHeadersHandlerPluginContext } from '@orpc/server/plugins'
import type {
  StandardHandlerInterceptor,
  StandardHandlerOptions,
  StandardHandlerPlugin,
} from '@orpc/server/standard'
import { encodeCacheTagHeader, isDeepEqual, toArray } from '@orpc/shared'
import type { StandardHeaders } from '@standard-server/core'

export const CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL: unique symbol = /* @__PURE__ */ Symbol.for(
  'ORPC_CACHE_HANDLER_PLUGIN_CONTEXT',
)

/**
 * A cache lookup performed during a request. `ttl` and `swr` are what is left
 * of the entry's fresh and stale windows, in milliseconds.
 */
export interface CacheHandlerPluginLookup {
  procedure: AnyProcedure
  path: readonly string[]
  tags?: readonly string[] | undefined
  ttl?: number | undefined
  swr?: number | undefined
}

export interface CacheHandlerPluginContext {
  [CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL]?: {
    /**
     * The cache lookups performed during this request, in the order they ran.
     */
    lookups: CacheHandlerPluginLookup[]

    /**
     * The tags revalidated during this request, by the called procedure or any it calls.
     */
    revalidatedTags: string[]
  }
}

/**
 * The response headers the cache handler plugin can set.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#handler-plugin | Cache Helpers - Handler Plugin}
 */
export type CacheHandlerPluginHeader =
  | 'orpc-cache-tag'
  | 'orpc-cache-tag-invalidation'
  | 'cache-control'
  | 'cache-tag'

export interface CacheHandlerPluginOptions<_T extends Context> {
  /**
   * The response headers to set from the request's cache activity; only
   * listed headers are set. `orpc-cache-tag` carries the tags the
   * response depends on and `orpc-cache-tag-invalidation` the tags
   * revalidated by the request, for client-side revalidation. `cache-tag`
   * and `cache-control` are their standard HTTP counterparts for response
   * caches in front, such as CDNs or Cloudflare Workers Caching.
   */
  headers: readonly CacheHandlerPluginHeader[]
}

/**
 * Reflects the cache activity of the `cache` and `revalidate` middlewares
 * into the configured response headers. Cache tags and lifetimes are those of
 * the procedure the client called; revalidated tags include those of
 * procedures it calls with the same context.
 *
 * @see {@link https://orpc.dev/docs/helpers/cache#handler-plugin | Cache Helpers - Handler Plugin}
 */
export class CacheHandlerPlugin<T extends Context> implements StandardHandlerPlugin<T> {
  readonly name = '~cache'

  private readonly headers: readonly CacheHandlerPluginHeader[]

  constructor(options: CacheHandlerPluginOptions<T>) {
    this.headers = options.headers
  }

  init(options: StandardHandlerOptions<T>): StandardHandlerOptions<T> {
    const interceptor: StandardHandlerInterceptor<T> = async (interceptorOptions) => {
      const pluginContext: NonNullable<
        CacheHandlerPluginContext[typeof CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL]
      > = { lookups: [], revalidatedTags: [] }

      const response = await interceptorOptions.next({
        ...interceptorOptions,
        context: {
          ...interceptorOptions.context,
          [CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL]: pluginContext,
        },
      })

      const { procedure, path } = interceptorOptions
      const rootLookup = pluginContext.lookups.find(
        (lookup) => lookup.procedure === procedure && isDeepEqual(lookup.path, path),
      )
      const revalidatedTags = [...new Set(pluginContext.revalidatedTags)]

      const { resHeaders } = interceptorOptions.context as ResponseHeadersHandlerPluginContext

      const headers: StandardHeaders = {}
      const set = (name: CacheHandlerPluginHeader, value: string | undefined) => {
        if (value !== undefined && this.headers.includes(name)) {
          headers[name] = value
        }
      }

      const cacheTag = rootLookup?.tags?.length ? encodeCacheTagHeader(rootLookup.tags) : undefined
      set('orpc-cache-tag', cacheTag)
      set('cache-tag', cacheTag)
      set(
        'orpc-cache-tag-invalidation',
        revalidatedTags.length ? encodeCacheTagHeader(revalidatedTags) : undefined,
      )

      if (
        rootLookup !== undefined &&
        response.headers['cache-control'] === undefined &&
        !resHeaders?.has('cache-control')
      ) {
        set('cache-control', encodeCacheControl(rootLookup))
      }

      return {
        ...response,
        headers: { ...response.headers, ...headers },
      }
    }

    return {
      ...options,
      interceptors: [...toArray(options.interceptors), interceptor],
    }
  }
}

/**
 * `max-age` rather than `s-maxage`, which carries `proxy-revalidate`
 * semantics ([RFC 9111](https://www.rfc-editor.org/rfc/rfc9111#section-5.2.2.10))
 * and so forbids the stale reuse `stale-while-revalidate` grants. Entries
 * without a ttl stay valid until revalidated, so caches hold them for a year
 * and rely on tag purges. A year also caps every other window.
 */
function encodeCacheControl({ ttl = Infinity, swr = 0 }: CacheHandlerPluginLookup): string {
  const maxAge = Math.min(31536000, Math.floor(ttl / 1000))
  const staleWhileRevalidate = Math.min(31536000, Math.floor(swr / 1000))

  if (!maxAge && !staleWhileRevalidate) {
    return 'no-store'
  }

  return staleWhileRevalidate
    ? `public, max-age=${maxAge}, stale-while-revalidate=${staleWhileRevalidate}`
    : `public, max-age=${maxAge}`
}
