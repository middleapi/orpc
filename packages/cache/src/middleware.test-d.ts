import type { InferRouterOutputs } from '@orpc/server'
import { os, type } from '@orpc/server'

import { cache, revalidate } from './middleware'
import type { CacheContext, CacheStore } from './types'

describe('cache', () => {
  it('can infer context & input types', () => {
    os.$context<{ 'userId': string; 'cache/store': CacheStore }>()
      .input(type<{ id: number }>())
      .use(({ next }) => {
        return next({
          context: {
            db: 'postgres',
          },
        })
      })
      .use(
        cache({
          key: async ({ context }, input) => {
            expectTypeOf(input.id).toBeNumber()
            expectTypeOf(context.userId).toBeString()
            expectTypeOf(context.db).toBeString()
            expectTypeOf(context['cache/store']).toEqualTypeOf<CacheStore>()

            return `planet:${input.id}`
          },
          tags: ({ context }, input) => {
            expectTypeOf(input.id).toBeNumber()
            expectTypeOf(context.userId).toBeString()
            expectTypeOf(context.db).toBeString()

            return [`planet:${input.id}`]
          },
          ttl: ({ context }, input) => {
            expectTypeOf(input.id).toBeNumber()
            expectTypeOf(context.userId).toBeString()

            return 1000
          },
          swr: ({ context }, input) => {
            expectTypeOf(input.id).toBeNumber()
            expectTypeOf(context.userId).toBeString()

            return 500
          },
          enabled: ({ context }, input) => {
            expectTypeOf(input.id).toBeNumber()
            expectTypeOf(context.userId).toBeString()

            return true
          },
        }),
      )
      .handler(({ context, input }) => {
        expectTypeOf(context['cache/store']).toEqualTypeOf<CacheStore>()
        expectTypeOf(context.userId).toBeString()
        expectTypeOf(context.db).toBeString()
        expectTypeOf(input.id).toBeNumber()

        return 'ok'
      })
  })

  it('key is an optional string', () => {
    const base = os.$context<CacheContext>().input(type<{ id: number }>())

    void base.use(cache())
    void base.use(cache({}))
    void base.use(cache({ key: 'k' }))
    void base.use(cache({ key: (_, input) => (input.id ? `planet:${input.id}` : undefined) }))
    // @ts-expect-error - a key is a string
    void base.use(cache({ key: { id: 1 } }))
  })

  it('lets a tags function decline', () => {
    const base = os.$context<CacheContext>().input(type<{ id?: number }>())

    void base.use(cache({ tags: (_, input) => (input.id ? [`planet:${input.id}`] : undefined) }))
    void base.use(cache({ tags: () => null }))
  })

  it('rejects a key function with the wrong signature, which would otherwise pass for a key', () => {
    const base = os.$context<CacheContext>().input(type<{ id: number }>())

    // @ts-expect-error - the input is the second argument
    void base.use(cache({ key: (input: { id: number }) => `planet:${input.id}` }))
  })

  it('leaves the input unknown before an input schema, and enabled may resolve to undefined', () => {
    void os.$context<CacheContext & { anonymous?: boolean }>().use(
      cache({
        key: (_, input) => {
          expectTypeOf(input).toBeUnknown()

          return 'k'
        },
        enabled: ({ context }) => context.anonymous,
      }),
    )
  })

  it('keeps the output type of the procedure', () => {
    const procedure = os
      .$context<CacheContext>()
      .use(cache({ key: 'k' }))
      .handler(() => ({ id: 1 }))

    expectTypeOf<InferRouterOutputs<{ procedure: typeof procedure }>['procedure']>().toEqualTypeOf<{
      id: number
    }>()
  })

  it('requires the cache store to be declared in the initial context', () => {
    void os.$context<CacheContext>().use(cache({ key: 'k' }))

    // @ts-expect-error - initial context must provide the cache store
    void os.use(cache({ key: 'k' }))
  })
})

describe('revalidate', () => {
  it('can infer context & input types', () => {
    os.$context<{ 'userId': string; 'cache/store': CacheStore }>()
      .input(type<{ id: number }>())
      .use(
        revalidate({
          tags: async ({ context }, input) => {
            expectTypeOf(input.id).toBeNumber()
            expectTypeOf(context.userId).toBeString()
            expectTypeOf(context['cache/store']).toEqualTypeOf<CacheStore>()

            return [`planet:${input.id}`]
          },
        }),
      )
      .handler(({ context, input }) => {
        expectTypeOf(context['cache/store']).toEqualTypeOf<CacheStore>()
        expectTypeOf(context.userId).toBeString()
        expectTypeOf(input.id).toBeNumber()

        return 'ok'
      })
  })

  it('requires a non-empty tag list, but a function may decline', () => {
    const base = os.$context<CacheContext>()

    void base.use(revalidate({ tags: ['planets', 'planet:1'] }))
    void base.use(revalidate({ tags: () => ['planets'] }))
    void base.use(revalidate({ tags: () => undefined }))
    void base.use(revalidate({ tags: () => null }))

    // @ts-expect-error - tags is required
    void base.use(revalidate({}))

    // @ts-expect-error - tags must not be empty
    void base.use(revalidate({ tags: [] }))

    // @ts-expect-error - tags must be a list
    void base.use(revalidate({ tags: 'planets' }))
  })

  it('types the output from the output schema declared before it, and unknown otherwise', () => {
    const base = os.$context<CacheContext>()

    void base.output(type<{ id: number }>()).use(
      revalidate({
        tags: (_, __, output) => {
          expectTypeOf(output.id).toBeNumber()

          return [`planet:${output.id}`]
        },
      }),
    )

    void base.use(
      revalidate({
        tags: (_, __, output) => {
          expectTypeOf(output).toBeUnknown()

          return ['planets']
        },
      }),
    )
  })

  it('fits procedures of any output when created on its own', () => {
    const base = os.$context<CacheContext>()
    const middleware = revalidate({ tags: ['planets'] })

    void base.use(middleware)
    void base.output(type<{ id: number }>()).use(middleware)
    void base.handler(() => 1).use(middleware)
    void base.use(revalidate<CacheContext, unknown>({ tags: ['planets'] }))
  })

  it('lets a function resolve to a list of any length', () => {
    const base = os.$context<CacheContext>().input(type<{ ids: number[] }>())

    void base.use(revalidate({ tags: (_, input) => input.ids.map((id) => `planet:${id}`) }))

    const tags: string[] = []
    // @ts-expect-error - a static list must be known to be non-empty
    void base.use(revalidate({ tags }))
  })

  it('requires the cache store to be declared in the initial context', () => {
    void os.$context<CacheContext>().use(revalidate({ tags: ['t'] }))

    // @ts-expect-error - initial context must provide the cache store
    void os.use(revalidate({ tags: ['t'] }))
  })
})
