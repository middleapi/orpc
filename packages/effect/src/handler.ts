import type {
  Context,
  ORPCErrorConstructorMap,
  ProcedureHandler,
  ProcedureHandlerOptions,
} from '@orpc/server'
import { Effect, Context as EffectContext } from 'effect'

import type { InferEffectServices, WithEffectContext } from './context'
import { runPromise } from './runtime'

/**
 * The errors an `ORPCErrorConstructorMap` creates, i.e. the errors declared with `.errors`.
 */
export type ORPCErrorFromConstructorMap<T extends ORPCErrorConstructorMap<any>> = {
  [K in keyof T]: T[K] extends (...args: any[]) => infer R ? R : never
}[keyof T]

export interface HandlerGen<
  TCurrentContext extends Context,
  TInput,
  TReturn,
  TErrorConstructorMap extends ORPCErrorConstructorMap<any>,
  TYield extends Effect.Effect<
    any,
    ORPCErrorFromConstructorMap<TErrorConstructorMap>,
    InferEffectServices<TCurrentContext>
  >,
> {
  (
    opts: ProcedureHandlerOptions<TCurrentContext, TInput, TErrorConstructorMap>,
    input: TInput,
  ): Generator<TYield, TReturn, never>
}

export type AnyHandlerGen = HandlerGen<any, any, any, any, any>

/**
 * Creates a procedure handler from an Effect generator function.
 * Inside the generator you can yield Effect operations, and `handlerGen`
 * handles the execution and error handling for you.
 *
 * Yielded effects may only fail with errors declared with `.errors`. Use `Effect.die` or
 * `Effect.orDie` for anything else; an `ORPCError` defect keeps its code and status.
 *
 * @see {@link https://orpc.dev/docs/integrations/effect#effectful-handlers | Effect Integration - Effectful Handlers}
 */
export function handlerGen<
  TCurrentContext extends Context,
  TInput = unknown,
  TReturn = unknown,
  TErrorConstructorMap extends ORPCErrorConstructorMap<any> = ORPCErrorConstructorMap<{}>,
  TYield extends Effect.Effect<
    any,
    ORPCErrorFromConstructorMap<TErrorConstructorMap>,
    InferEffectServices<TCurrentContext>
  > = Effect.Effect<
    any,
    ORPCErrorFromConstructorMap<TErrorConstructorMap>,
    InferEffectServices<TCurrentContext>
  >,
>(
  handler: HandlerGen<TCurrentContext, TInput, TReturn, TErrorConstructorMap, TYield>,
): ProcedureHandler<TCurrentContext, TInput, TReturn, TErrorConstructorMap> {
  return (opts, input) => {
    const effectContext = opts.context['effect/context']
    const wrap = opts.context['effect/wrap'] as WithEffectContext<any>['effect/wrap']
    const ef = Effect.gen(() => handler(opts, input)) as Effect.Effect<TReturn, unknown>

    return runPromise(typeof wrap === 'function' ? wrap(ef, { ...opts, kind: 'handler' }) : ef, {
      context: EffectContext.isContext(effectContext) ? effectContext : undefined,
      signal: opts.signal,
    })
  }
}
