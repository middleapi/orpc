import type { ORPCErrorCode } from '@orpc/client'
import { ORPCError } from '@orpc/client'
import type { ErrorMap } from '@orpc/contract'
import { reconcileORPCError } from '@orpc/contract'
import type {
  AnyProcedure,
  Context,
  Middleware,
  MiddlewareDone,
  MiddlewareNextOptions,
  MiddlewareOptions,
  MiddlewareResult,
  ORPCErrorConstructorMap,
} from '@orpc/server'
import type { MaybeOptionalOptions } from '@orpc/shared'
import { listenAbort, resolveMaybeOptionalOptions } from '@orpc/shared'
import { Effect, Context as EffectContext } from 'effect'

import type { InferEffectServices, WithEffectContext } from './context'
import type { ORPCErrorFromConstructorMap } from './handler'
import { runPromise } from './runtime'

declare const nextErrorBrand: unique symbol

/**
 * A declared error thrown downstream, which `next` fails with.
 * Branded so `middlewareGen` can tell it from its own undeclared failures.
 */
export type MiddlewareGenNextError = ORPCError<ORPCErrorCode, unknown> & {
  readonly [nextErrorBrand]: true
}

/**
 * The effects a `middlewareGen` may yield: they may only fail with declared errors or those from `next`.
 */
export type MiddlewareGenYield<
  TInContext extends Context,
  TErrorConstructorMap extends ORPCErrorConstructorMap<any>,
> = Effect.Effect<
  any,
  ORPCErrorFromConstructorMap<TErrorConstructorMap> | MiddlewareGenNextError,
  InferEffectServices<TInContext>
>

export interface MiddlewareGenNext<TOutput> {
  /**
   * Continues the chain. Errors the procedure declares fail the effect,
   * anything else downstream throws dies with it as a defect.
   */
  <U extends Context = object>(
    ...rest: MaybeOptionalOptions<MiddlewareNextOptions<U>>
  ): Effect.Effect<MiddlewareResult<U, TOutput>, MiddlewareGenNextError>
}

export interface MiddlewareGenOptions<
  TInContext extends Context,
  TOutput,
  TErrorConstructorMap extends ORPCErrorConstructorMap<any>,
> extends Omit<MiddlewareOptions<TInContext, TOutput, TErrorConstructorMap>, 'next'> {
  next: MiddlewareGenNext<TOutput>
}

export interface MiddlewareGen<
  TInContext extends Context,
  TOutContext extends Context,
  TInput,
  TOutput,
  TErrorConstructorMap extends ORPCErrorConstructorMap<any>,
  TYield extends MiddlewareGenYield<TInContext, TErrorConstructorMap>,
> {
  (
    opts: MiddlewareGenOptions<TInContext, TOutput, TErrorConstructorMap>,
    input: TInput,
    done: MiddlewareDone<TOutput>,
  ): Generator<TYield, MiddlewareResult<TOutContext, TOutput>, never>
}

export type AnyMiddlewareGen = MiddlewareGen<any, any, any, any, any, any>

/**
 * Creates an oRPC middleware from an Effect generator function.
 * Inside the generator you can yield Effect operations and `yield* next()`
 * to continue the chain, and `middlewareGen` handles the execution and
 * error handling for you.
 *
 * Yielded effects may only fail with errors declared with `.errors` or from `next`.
 * Use `Effect.die` or `Effect.orDie` for anything else.
 *
 * @see {@link https://orpc.dev/docs/integrations/effect#effectful-middleware | Effect Integration - Effectful Middleware}
 */
export function middlewareGen<
  TInContext extends Context,
  TOutContext extends Context = object,
  TInput = unknown,
  TOutput = any, // TOutput = any by default is important to make middleware can be used in any output by default
  TErrorMap extends ErrorMap = {},
  TYield extends MiddlewareGenYield<TInContext, ORPCErrorConstructorMap<TErrorMap>> =
    MiddlewareGenYield<TInContext, ORPCErrorConstructorMap<TErrorMap>>,
>(
  middleware: MiddlewareGen<
    TInContext,
    TOutContext,
    TInput,
    TOutput,
    ORPCErrorConstructorMap<TErrorMap>,
    TYield
  >,
): Middleware<TInContext, TOutContext, TInput, TOutput, TErrorMap> {
  const mid: Middleware<TInContext, TOutContext, TInput, TOutput, TErrorMap> = (
    opts,
    input,
    done,
  ) => {
    const next: MiddlewareGenNext<TOutput> = <U extends Context = object>(
      ...rest: MaybeOptionalOptions<MiddlewareNextOptions<U>>
    ) =>
      Effect.contextWith((fiberContext) =>
        Effect.callback<MiddlewareResult<U, TOutput>, MiddlewareGenNextError>((resume) => {
          const nextOptions = resolveMaybeOptionalOptions(rest)
          const upstream = nextOptions.signal ?? opts.signal

          // Not `AbortSignal.any`: Node flattens its sources, O(N²) across nested middlewares.
          const controller = upstream?.aborted ? undefined : new AbortController()
          const unlisten = controller && listenAbort(upstream, controller.abort.bind(controller))

          const promise = Promise.resolve(
            opts.next<U>({
              context: {
                ...nextOptions.context,
                'effect/context': layerChangedServices(
                  fiberContext,
                  nextOptions.context?.['effect/context'],
                  opts.context['effect/context'],
                ),
              },
              signal: controller?.signal ?? upstream,
            } as any),
          )

          promise.then(
            (result) => resume(Effect.succeed(result)),
            async (error) => {
              const declared = await isDeclaredError(opts.procedure, error).catch(() => false)
              resume(declared ? Effect.fail(error as MiddlewareGenNextError) : Effect.die(error))
            },
          )

          // On interruption, wait for the chain to settle.
          return Effect.promise(() => {
            unlisten?.()
            controller?.abort(upstream?.reason)
            return promise.catch(() => {})
          })
        }),
      )

    const effectContext = opts.context['effect/context']
    const wrap = opts.context['effect/wrap'] as WithEffectContext<any>['effect/wrap']
    const ef = Effect.gen(() => middleware({ ...opts, next }, input, done)) as Effect.Effect<
      MiddlewareResult<TOutContext, TOutput>,
      unknown
    >

    let wrapped = ef
    if (typeof wrap === 'function') {
      const { next: _next, ...rest } = opts
      wrapped = wrap(ef, { ...rest, kind: 'middleware', input })
    }

    return runPromise(wrapped, {
      context: EffectContext.isContext(effectContext) ? effectContext : undefined,
      signal: opts.signal,
    })
  }

  Object.defineProperty(mid, 'name', { value: middleware.name })

  return mid
}

/**
 * An `effect/context` passed to `next` is the incoming one plus changes, so only the changed services
 * are layered over the fiber context, keeping the fiber's newer services, spans and log annotations.
 */
function layerChangedServices(
  fiberContext: EffectContext.Context<never>,
  nextServices: unknown,
  incomingServices: unknown,
): EffectContext.Context<never> {
  if (!EffectContext.isContext(nextServices) || nextServices === incomingServices) {
    return fiberContext
  }

  const services = new Map(fiberContext.mapUnsafe)

  for (const [key, service] of nextServices.mapUnsafe) {
    if (
      !EffectContext.isContext(incomingServices) ||
      !incomingServices.mapUnsafe.has(key) ||
      incomingServices.mapUnsafe.get(key) !== service
    ) {
      services.set(key, service)
    }
  }

  return EffectContext.makeUnsafe(services)
}

/**
 * Whether the procedure declares `error`, by the same rule it applies to the errors it throws.
 */
async function isDeclaredError(procedure: AnyProcedure, error: unknown): Promise<boolean> {
  if (!(error instanceof ORPCError)) {
    return false
  }

  if (procedure['~orpc'].disableErrorValidation) {
    return error.defined
  }

  return (await reconcileORPCError(procedure['~orpc'].errorMap, error)).defined
}
