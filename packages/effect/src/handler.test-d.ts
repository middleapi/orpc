import type { InitialInputSchema, Schema } from '@orpc/contract'
import type {
  Builder,
  BuilderWithInput,
  Context as ORPCContext,
  DecoratedProcedure,
  DefaultInitialContext,
  ORPCErrorConstructorMap,
  ProcedureHandler,
} from '@orpc/server'
import { ORPCError, os } from '@orpc/server'
import { Context, Effect } from 'effect'
import { z } from 'zod'

import type { WithEffectContext } from './context'
import { handlerGen } from './handler'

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
  BASE: {
    data: z.object({ id: z.string() }),
    message: 'base',
  },
}

const schema1 = z.object({ schema1: z.number().transform((n) => `${n}`) })
const schema2 = z.object({ schema2: z.number().transform((n) => `${n}`) })

describe('handlerGen', () => {
  it('works with pure os.handler', () => {
    const procedure = os.handler(
      handlerGen(function* () {
        yield* Effect.die(new ORPCError('CONFLICT', { data: 1 }))

        return true
      }),
    )

    expectTypeOf(procedure).toEqualTypeOf<
      DecoratedProcedure<
        DefaultInitialContext & object,
        object,
        InitialInputSchema,
        Schema<boolean>,
        {}
      >
    >()
  })

  it('can infer correct context, input, output, errors', async () => {
    const procedure = os
      .$context<{ auth: boolean }>()
      .input(schema1)
      .output(schema2)
      .errors(errorMap)
      .use(({ next }) => next({ context: { extra: true } }))
      .handler(
        handlerGen(function* ({ input, context, errors }) {
          expectTypeOf(input).toEqualTypeOf<{ schema1: string }>()
          expectTypeOf(context).toEqualTypeOf<{ auth: boolean } & { extra: boolean } & object>()
          expectTypeOf(errors).toEqualTypeOf<ORPCErrorConstructorMap<typeof errorMap>>()

          yield* Effect.fail(errors.BASE({ data: { id: '1' } }))
          yield* Effect.die(new ORPCError('CONFLICT', { data: 1 }))

          return { schema2: 123 }
        }),
      )

    expectTypeOf(procedure).toEqualTypeOf<
      DecoratedProcedure<
        { auth: boolean } & object,
        object & { extra: boolean },
        typeof schema1,
        typeof schema2,
        typeof errorMap
      >
    >()

    void os
      .$context<{ auth: boolean }>()
      .input(schema1)
      .output(schema2)
      .errors(errorMap)
      .use(({ next }) => next({ context: { extra: true } }))
      .handler(
        // @ts-expect-error - invalid output
        handlerGen(function* () {
          return 'invalid'
        }),
      )
  })

  it('only allows declared error failures', () => {
    void os.errors(errorMap).handler(
      handlerGen(function* ({ errors }) {
        yield* Effect.fail(errors.BASE({ data: { id: '1' } }))
        yield* Effect.die(new ORPCError('UNDECLARED'))
        yield* Effect.orDie(Effect.fail(new Error('boom')))
      }),
    )

    void os.errors(errorMap).handler(
      // @ts-expect-error - undeclared ORPCError failure
      handlerGen(function* () {
        yield* Effect.fail(new ORPCError('UNDECLARED'))
      }),
    )

    void os.errors(errorMap).handler(
      // @ts-expect-error - non-ORPCError failure
      handlerGen(function* () {
        yield* Effect.fail(new Error('boom'))
      }),
    )

    void os.handler(
      // @ts-expect-error - no errors declared
      handlerGen(function* () {
        yield* Effect.fail(new ORPCError('BASE', { data: { id: '1' } }))
      }),
    )
  })

  it('can strict dependant-effect-service with WithEffectContext', async () => {
    void os.$context<WithEffectContext<Service1>>().handler(
      handlerGen(function* () {
        yield* Service1
      }),
    )

    void os.$context<WithEffectContext<Service1>>().handler(
      // @ts-expect-error - Random2 is not provided
      handlerGen(function* () {
        yield* Service2
      }),
    )
  })

  it('accepts explicit type arguments in ProcedureHandler order with TYield last', () => {
    type Errors = ORPCErrorConstructorMap<typeof errorMap>

    const handler = handlerGen<
      WithEffectContext<Service1>,
      { id: string },
      number,
      Errors,
      Effect.Effect<any, any, Service1>
    >(function* ({ errors }, input) {
      expectTypeOf(input).toEqualTypeOf<{ id: string }>()
      expectTypeOf(errors).toEqualTypeOf<Errors>()
      yield* Service1
      return 1
    })
    expectTypeOf(handler).toEqualTypeOf<
      ProcedureHandler<WithEffectContext<Service1>, { id: string }, number, Errors>
    >()

    const defaults = handlerGen<WithEffectContext<Service1>>(function* () {
      yield* Service1
    })
    expectTypeOf(defaults).toEqualTypeOf<
      ProcedureHandler<WithEffectContext<Service1>, unknown, unknown, ORPCErrorConstructorMap<{}>>
    >()
  })

  it('preserves the builder context when a generic factory declares its required services', () => {
    const makeProcedure = <T extends WithEffectContext<Service1>>(builder: Builder<T, {}>) => {
      const procedure = builder.handler(
        handlerGen(function* ({ context }: { context: WithEffectContext<Service1> }) {
          const service = yield* Service1
          return service.id.length
        }),
      )

      expectTypeOf(procedure).toEqualTypeOf<
        DecoratedProcedure<T, object, InitialInputSchema, Schema<number>, {}>
      >()
      return procedure
    }

    type AuthContext = WithEffectContext<Service1> & { auth: boolean }
    type RequestContext = WithEffectContext<Service1 | Service2> & { requestId: string }

    expectTypeOf(makeProcedure(os.$context<AuthContext>())).toEqualTypeOf<
      DecoratedProcedure<AuthContext & object, object, InitialInputSchema, Schema<number>, {}>
    >()
    expectTypeOf(makeProcedure(os.$context<RequestContext>())).toEqualTypeOf<
      DecoratedProcedure<RequestContext & object, object, InitialInputSchema, Schema<number>, {}>
    >()

    // @ts-expect-error - the builder does not guarantee Service1
    makeProcedure(os.$context<WithEffectContext<Service2>>())
  })

  it('checks generic builder contexts and yielded services independently', () => {
    const check = <T extends WithEffectContext<Service1>>(builder: Builder<T, {}>) => {
      builder.handler(
        // @ts-expect-error - the annotated context only supplies Service1
        handlerGen(function* ({ context }: { context: WithEffectContext<Service1> }) {
          yield* Service1
          yield* Service2
        }),
      )

      builder.handler(
        // @ts-expect-error - the builder only guarantees Service1
        handlerGen(function* ({ context }: { context: WithEffectContext<Service1 | Service2> }) {
          yield* Service1
          yield* Service2
        }),
      )
    }
  })

  it('infers input and output when middleware provides the services for a generic factory', () => {
    type Services = WithEffectContext<Service1 | Service2>
    const makeProcedure = <T extends ORPCContext>(
      builder: BuilderWithInput<T, object & Services, typeof schema1, typeof errorMap>,
    ) =>
      builder.handler(
        handlerGen(function* ({ context }: { context: Services }, input) {
          expectTypeOf(input).toEqualTypeOf<{ schema1: string }>()
          const first = yield* Service1
          const second = yield* Service2
          return input.schema1.length + first.id.length + second.id.length
        }),
      )

    const builder = os
      .$context<{ auth: boolean }>()
      .errors(errorMap)
      .use(({ next }) =>
        next({
          context: {
            'effect/context': Context.make(Service1, { id: 'Service1' }).pipe(
              Context.add(Service2, { id: 'Service2' }),
            ),
          },
        }),
      )
      .input(schema1)

    expectTypeOf(makeProcedure(builder)).toEqualTypeOf<
      DecoratedProcedure<
        { auth: boolean } & object,
        object & Services,
        typeof schema1,
        Schema<number>,
        typeof errorMap
      >
    >()
  })
})
