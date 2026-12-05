import type { AnyProcedure } from '@orpc/server'
import { ORPCError, os } from '@orpc/server'
import { RPCHandler } from '@orpc/server/fetch'
import type { ResponseHeadersHandlerPluginContext } from '@orpc/server/plugins'
import { ResponseHeadersHandlerPlugin } from '@orpc/server/plugins'
import type { StandardHandlerPlugin } from '@orpc/server/standard'
import { decodeCacheTagHeader, toArray } from '@orpc/shared'
import type { StandardHeaders } from '@standard-server/core'

import { MemoryCacheStore } from './adapters/memory'
import type { CacheHandlerPluginContext, CacheHandlerPluginHeader } from './handler-plugin'
import { CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL, CacheHandlerPlugin } from './handler-plugin'
import { cache, revalidate } from './middleware'
import type { CacheContext } from './types'

type RecordedActivity = Exclude<
  CacheHandlerPluginContext[typeof CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL],
  undefined
>
type PartialLookup = Partial<RecordedActivity['lookups'][number]> & { tags: readonly string[] }

/**
 * Sets response headers from inside the cache plugin's interceptor, standing
 * in for a handler or inner plugin that set its own.
 */
function presetHeadersPlugin(preset: StandardHeaders): StandardHandlerPlugin<any> {
  return {
    name: '~preset-headers',
    init: (options) => ({
      ...options,
      interceptors: [
        ...toArray(options.interceptors),
        async (interceptorOptions) => {
          const response = await interceptorOptions.next()
          return { ...response, headers: { ...response.headers, ...preset } }
        },
      ],
    }),
  }
}

function createTestingHandler(
  headers?: readonly CacheHandlerPluginHeader[],
  preset?: StandardHeaders,
) {
  const handlerFn = vi.fn()
  const handler = new RPCHandler(os.handler(handlerFn), {
    allowMethods: ['GET', 'POST'],
    plugins: [
      new CacheHandlerPlugin({ headers: headers ?? [] }),
      // Registered last so its interceptor runs innermost, before the plugin looks.
      ...(preset ? [presetHeadersPlugin(preset)] : []),
    ],
  })

  return {
    handlerFn,

    /**
     * Records lookups against the called procedure and path, and revalidated
     * tags, as the middlewares do, then runs `then` inside the same handler
     * call. A lookup may override either field to simulate a nested call.
     */
    record(activity: { lookups?: PartialLookup[]; revalidatedTags?: string[] }, then?: () => void) {
      handlerFn.mockImplementationOnce(({ context, path, procedure }) => {
        const recorded: RecordedActivity = context[CACHE_HANDLER_PLUGIN_CONTEXT_SYMBOL]
        recorded.lookups.push(
          ...toArray(activity.lookups).map((lookup) => ({ path, procedure, ...lookup })),
        )
        recorded.revalidatedTags.push(...toArray(activity.revalidatedTags))
        then?.()
      })
    },

    async handle(init?: RequestInit): Promise<Response> {
      const { response } = await handler.handle(new Request('http://localhost:3000', init))
      return response!
    },
  }
}

const POST = {
  method: 'POST',
  body: JSON.stringify({}),
  headers: { 'content-type': 'application/json' },
} satisfies RequestInit

describe('cacheHandlerPlugin', () => {
  it('sets no header that is not listed', async () => {
    const { record, handle } = createTestingHandler()
    record({ lookups: [{ tags: ['planets'] }], revalidatedTags: ['planets'] })

    const response = await handle()

    expect(response.headers.get('orpc-cache-tag')).toBe(null)
    expect(response.headers.get('orpc-cache-tag-invalidation')).toBe(null)
    expect(response.headers.get('cache-tag')).toBe(null)
    expect(response.headers.get('cache-control')).toBe(null)
  })

  describe('orpc-cache-tag & orpc-cache-tag-invalidation', () => {
    const headers = ['orpc-cache-tag', 'orpc-cache-tag-invalidation'] as const

    it('reflects the first cache lookup of the called procedure and every revalidated tag once', async () => {
      const { record, handle } = createTestingHandler(headers)
      record({
        lookups: [{ tags: ['planets', 'planet:1'] }, { tags: ['ignored'] }],
        revalidatedTags: ['planets', 'planet:1', 'planet:1', 'moons'],
      })

      const response = await handle()

      expect(response.headers.get('orpc-cache-tag')).toBe('planets,planet:1')
      expect(response.headers.get('orpc-cache-tag-invalidation')).toBe('planets,planet:1,moons')
    })

    it('sets each header only when its own kind of activity ran', async () => {
      const cacheOnly = createTestingHandler(headers)
      cacheOnly.record({ lookups: [{ tags: ['a'] }] })
      const first = await cacheOnly.handle()

      expect(first.headers.get('orpc-cache-tag')).toBe('a')
      expect(first.headers.get('orpc-cache-tag-invalidation')).toBe(null)

      const revalidationOnly = createTestingHandler(headers)
      revalidationOnly.record({ revalidatedTags: ['b'] })
      const second = await revalidationOnly.handle()

      expect(second.headers.get('orpc-cache-tag')).toBe(null)
      expect(second.headers.get('orpc-cache-tag-invalidation')).toBe('b')
    })

    it('ignores lookups recorded for other procedures or paths', async () => {
      const other = os.handler(() => 'other')
      const { record, handle } = createTestingHandler(headers)
      record({
        lookups: [
          { procedure: other as AnyProcedure, tags: ['other-procedure'] },
          { path: ['nested'], tags: ['other-path'] },
        ],
      })

      const response = await handle()

      expect(response.headers.get('orpc-cache-tag')).toBe(null)
    })

    it('skips headers when no lookup ran, or its tags are empty', async () => {
      const noLookups = await createTestingHandler(headers).handle()

      expect(noLookups.headers.get('orpc-cache-tag')).toBe(null)
      expect(noLookups.headers.get('orpc-cache-tag-invalidation')).toBe(null)

      const emptyTags = createTestingHandler(headers)
      emptyTags.record({ lookups: [{ tags: [] }], revalidatedTags: [] })
      const response = await emptyTags.handle()

      expect(response.headers.get('orpc-cache-tag')).toBe(null)
      expect(response.headers.get('orpc-cache-tag-invalidation')).toBe(null)
    })

    it('skips headers on error responses', async () => {
      const { record, handle } = createTestingHandler(headers)
      record({ lookups: [{ tags: ['planets'] }] }, () => {
        throw new ORPCError('INTERNAL_SERVER_ERROR')
      })

      const response = await handle()

      expect(response.status).toBe(500)
      expect(response.headers.get('orpc-cache-tag')).toBe(null)
    })

    it('percent-encodes tags containing special characters', async () => {
      const { record, handle } = createTestingHandler(headers)
      record({ lookups: [{ tags: ['a,b', 'tiếng việt'] }] })

      const header = (await handle()).headers.get('orpc-cache-tag')!

      expect(header).toBe('a%2Cb,ti%E1%BA%BFng%20vi%E1%BB%87t')
      expect(decodeCacheTagHeader(header)).toEqual(['a,b', 'tiếng việt'])
    })
  })

  describe('cache-control & cache-tag', () => {
    const headers = ['cache-control', 'cache-tag'] as const

    it('reflects the root lookup, leaving unconfigured headers alone', async () => {
      const { record, handle } = createTestingHandler(headers)
      record({ lookups: [{ tags: ['planets', 'a,b'], ttl: 2999, swr: 1999 }] })

      const response = await handle()

      expect(response.headers.get('orpc-cache-tag')).toBe(null) // only configured headers are set
      expect(response.headers.get('cache-tag')).toBe('planets,a%2Cb')
      expect(response.headers.get('cache-control')).toBe(
        'public, max-age=2, stale-while-revalidate=1',
      )
    })

    it('holds entries without a ttl for a year, and skips Cache-Tag without tags', async () => {
      const { record, handle } = createTestingHandler(headers)
      record({ lookups: [{ tags: [] }] })

      const response = await handle()

      expect(response.headers.get('cache-tag')).toBe(null)
      expect(response.headers.get('cache-control')).toBe('public, max-age=31536000')
    })

    it('caps windows without an end at a year', async () => {
      const { record, handle } = createTestingHandler(headers)
      record({ lookups: [{ tags: [], ttl: 2000, swr: Infinity }] })

      const response = await handle()

      expect(response.headers.get('cache-control')).toBe(
        'public, max-age=2, stale-while-revalidate=31536000',
      )
    })

    it('keeps a cache-control already on the response', async () => {
      const { record, handle } = createTestingHandler(headers, {
        'cache-control': 'private, no-store',
        'cache-tag': 'stale',
      })
      record({ lookups: [{ tags: ['planets'], ttl: 2000 }] })

      const response = await handle()

      expect(response.headers.get('cache-control')).toBe('private, no-store')
      expect(response.headers.get('cache-tag')).toBe('planets')
    })

    it('keeps a cache-control set through resHeaders', async () => {
      const procedure = os
        .$context<CacheContext & ResponseHeadersHandlerPluginContext>()
        .use(cache({ key: 'k', ttl: 2000 }))
        .handler(({ context }) => {
          context.resHeaders?.set('cache-control', 'private, no-store')
        })
      const handler = new RPCHandler(procedure, {
        allowMethods: ['GET'],
        plugins: [new CacheHandlerPlugin({ headers }), new ResponseHeadersHandlerPlugin()],
      })

      const { response } = await handler.handle(new Request('http://localhost:3000'), {
        context: { 'cache/store': new MemoryCacheStore() },
      })

      expect(response!.headers.get('cache-control')).toBe('private, no-store')
    })

    it('still allows stale reuse once nothing is fresh', async () => {
      const { record, handle } = createTestingHandler(headers)
      record({ lookups: [{ tags: [], ttl: 0, swr: 2000 }] })

      const response = await handle()

      expect(response.headers.get('cache-control')).toBe(
        'public, max-age=0, stale-while-revalidate=2',
      )
    })

    it('sends no-store when nothing may be reused', async () => {
      const { record, handle } = createTestingHandler(headers)
      record({ lookups: [{ tags: ['planets'], ttl: 0, swr: 0 }] })

      const response = await handle()

      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('cache-tag')).toBe('planets')
    })

    it('reflects the root lookup whatever the request method', async () => {
      const { record, handle } = createTestingHandler(headers)
      record({ lookups: [{ tags: ['planets'], ttl: 2000 }] })

      const response = await handle(POST)

      expect(response.headers.get('cache-tag')).toBe('planets')
      expect(response.headers.get('cache-control')).toBe('public, max-age=2')
    })

    it('skips HTTP caching headers without a root cache lookup', async () => {
      const { record, handle } = createTestingHandler(headers)
      record({ revalidatedTags: ['planets'] })

      const response = await handle()

      expect(response.headers.get('cache-tag')).toBe(null)
      expect(response.headers.get('cache-control')).toBe(null)
    })
  })
})
