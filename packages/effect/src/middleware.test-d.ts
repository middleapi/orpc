import type { Middleware, ORPCErrorConstructorMap } from '@orpc/server'
import { ORPCError, os } from '@orpc/server'
import { Context, Effect } from 'effect'
import { z } from 'zod'

import type { WithEffectContext } from './context'
import type { MiddlewareGenNextError } from './middleware'
import { middlewareGen } from './middleware'

class Service1 extends Context.Service<
  Service1,
  {
    readonly id: 'Service1'
  }
>()('Service1') {}

class Service2 extends Context.Service<
  Service2,
  {
    readonly id: 'Service2'
  }
>()('Service2') {}

const errorMap = {
  UNAUTHORIZED: {
    data: z.object({ reason: z.string() }),
    message: 'unauthorized',
  },
}

describe('middlewareGen', () => {
  it('can infer context and out context through next', () => {
    const procedure = os
      .$context<{ auth: boolean }>()
      .errors(errorMap)
      .use(
        middlewareGen(function* ({ context, next }) {
          expectTypeOf(context).toEqualTypeOf<{ auth: boolean } & object>()

          return yield* next({ context: { user: 'user' as const } })
        }),
      )
      .handler(({ context }) => {
        expectTypeOf(context).toEqualTypeOf<{ auth: boolean } & { user: 'user' }>()
        return 'output'
      })

    void procedure
  })

  it('exposes declared downstream errors in the error channel of next', () => {
    void os.use(
      middlewareGen(function* ({ next }) {
        expectTypeOf(next()).toEqualTypeOf<
          Effect.Effect<{ context: object; output: unknown }, MiddlewareGenNextError>
        >()
        expectTypeOf(next({ context: { user: 'user' as const } })).toEqualTypeOf<
          Effect.Effect<{ context: { user: 'user' }; output: unknown }, MiddlewareGenNextError>
        >()

        const recovered = next().pipe(
          Effect.catch((error) => {
            expectTypeOf(error).toEqualTypeOf<MiddlewareGenNextError>()
            return Effect.fail(error)
          }),
        )

        return yield* recovered
      }),
    )
  })

  it('only allows declared error failures', () => {
    void os.errors(errorMap).middleware(
      middlewareGen(function* ({ next, errors }) {
        yield* Effect.fail(errors.UNAUTHORIZED({ data: { reason: 'r' } }))
        yield* Effect.die(new ORPCError('UNDECLARED'))
        yield* Effect.orDie(Effect.fail(new Error('boom')))
        return yield* next()
      }),
    )

    void os.errors(errorMap).middleware(
      // @ts-expect-error - undeclared ORPCError failure
      middlewareGen(function* ({ next }) {
        yield* Effect.fail(new ORPCError('UNDECLARED'))
        return yield* next()
      }),
    )

    void os.errors(errorMap).middleware(
      // @ts-expect-error - non-ORPCError failure
      middlewareGen(function* ({ next }) {
        yield* Effect.fail(new Error('boom'))
        return yield* next()
      }),
    )

    void os.use(
      // @ts-expect-error - downstream errors mixed with an undeclared failure
      middlewareGen(function* ({ next }) {
        return yield* next().pipe(Effect.timeout('1 second'))
      }),
    )
  })

  it('can terminate the chain early with done', () => {
    void os.use(
      middlewareGen(function* ({ next }, input, done) {
        if (Math.random() < 0.5) {
          return done({ output: 'early' })
        }

        return yield* next()
      }),
    )
  })

  it('can strict dependant-effect-service with WithEffectContext', () => {
    void os.$context<WithEffectContext<Service1>>().use(
      middlewareGen(function* ({ next }) {
        yield* Service1
        return yield* next()
      }),
    )

    void os.$context<WithEffectContext<Service1>>().use(
      // @ts-expect-error - Service2 is not provided
      middlewareGen(function* ({ next }) {
        yield* Service2
        return yield* next()
      }),
    )
  })

  it('works with os.middleware for standalone middleware', () => {
    const middleware = os.$context<{ auth: boolean }>().middleware(
      middlewareGen(function* ({ context, next }) {
        expectTypeOf(context).toEqualTypeOf<{ auth: boolean } & object>()
        return yield* next({ context: { extra: true } })
      }),
    )

    const procedure = os
      .$context<{ auth: boolean }>()
      .use(middleware)
      .handler(({ context }) => {
        expectTypeOf(context.extra).toEqualTypeOf<boolean>()
      })

    void procedure
  })

  it('infers everything without type arguments when created via os.middleware', () => {
    interface ServerContext extends WithEffectContext<Service1> {
      auth: boolean
    }

    const requireAuth = os.$context<ServerContext>().middleware(
      middlewareGen(function* ({ context, next }) {
        expectTypeOf(context.auth).toEqualTypeOf<boolean>()
        yield* Service1

        return yield* next({ context: { user: 'user' as const } })
      }),
    )

    const procedure = os
      .$context<ServerContext>()
      .input(z.object({ id: z.string() }))
      .output(z.string())
      .use(requireAuth)
      .handler(({ context }) => {
        expectTypeOf(context.user).toEqualTypeOf<'user'>()

        return 'output'
      })

    void procedure
  })

  it('supports standalone middleware on procedures with concrete input/output', () => {
    interface ServerContext extends WithEffectContext<Service1> {
      auth: boolean
    }

    const requireAuth = middlewareGen<ServerContext, { user: 'user' }>(function* ({
      context,
      next,
    }) {
      expectTypeOf(context.auth).toEqualTypeOf<boolean>()
      yield* Service1

      return yield* next({ context: { user: 'user' as const } })
    })

    const procedure = os
      .$context<ServerContext>()
      .input(z.object({ id: z.string() }))
      .output(z.string())
      .use(requireAuth)
      .handler(({ context }) => {
        expectTypeOf(context.user).toEqualTypeOf<'user'>()

        return 'output'
      })

    void procedure

    const decorated = os.$context<ServerContext>().middleware(requireAuth)

    const decoratedProcedure = os
      .$context<ServerContext>()
      .input(z.object({ id: z.string() }))
      .output(z.string())
      .use(decorated)
      .handler(() => 'output')

    void decoratedProcedure
  })

  it('can infer typed errors through os.middleware', () => {
    // Unlike `.use`, `os.middleware` types `errors` from the builder's error map
    // because its middleware parameter references the error map non-generically.
    void os.errors(errorMap).middleware(
      middlewareGen(function* ({ next, errors }) {
        expectTypeOf(errors).toEqualTypeOf<ORPCErrorConstructorMap<typeof errorMap>>()
        return yield* next()
      }),
    )
  })

  it('accepts explicit type arguments in Middleware order with TYield last', () => {
    const middleware = middlewareGen<
      WithEffectContext<Service1>,
      { user: 'user' },
      { id: string },
      number,
      typeof errorMap,
      Effect.Effect<any, any, Service1>
    >(function* ({ errors, next }, input) {
      expectTypeOf(input).toEqualTypeOf<{ id: string }>()
      expectTypeOf(errors).toEqualTypeOf<ORPCErrorConstructorMap<typeof errorMap>>()
      yield* Service1
      return yield* next({ context: { user: 'user' as const } })
    })
    expectTypeOf(middleware).toEqualTypeOf<
      Middleware<
        WithEffectContext<Service1>,
        { user: 'user' },
        { id: string },
        number,
        typeof errorMap
      >
    >()
  })
})
