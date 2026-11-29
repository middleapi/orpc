import type { Client, ClientContext } from '@orpc/client'
import type { AnySchema, ErrorFromErrorMap, ErrorMap, InferSchemaInput, InferSchemaOutput, Meta, SchemaIssue } from '@orpc/contract'
import type { Interceptor, MaybeOptionalOptions, Promisable, PromiseWithError, Value } from '@orpc/shared'
import type { Context } from './context'
import type { ORPCErrorConstructorMap } from './error'
import type { Lazyable } from './lazy'
import type { AnyProcedure, Procedure, ProcedureHandlerOptions } from './procedure'
import { mapEventIterator, ORPCError } from '@orpc/client'
import { validateORPCError, ValidationError } from '@orpc/contract'
import { asyncIteratorWithSpan, intercept, isAsyncIteratorObject, overlayProxy, resolveMaybeOptionalOptions, runWithSpan, toArray, value } from '@orpc/shared'
import { HibernationEventIterator } from '@orpc/standard-server'
import { mergeCurrentContext } from './context'
import { createORPCErrorConstructorMap } from './error'
import { unlazy } from './lazy'
import { middlewareOutputFn } from './middleware'

export type ProcedureClient<
  TClientContext extends ClientContext,
  TInputSchema extends AnySchema,
  TOutputSchema extends AnySchema,
  TErrorMap extends ErrorMap,
> = Client<
  TClientContext,
  InferSchemaInput<TInputSchema>,
  InferSchemaOutput<TOutputSchema>,
  ErrorFromErrorMap<TErrorMap>
>

export interface ProcedureClientInterceptorOptions<
  TInitialContext extends Context,
  TErrorMap extends ErrorMap,
  TMeta extends Meta,
> {
  context: TInitialContext
  input: unknown
  errors: ORPCErrorConstructorMap<TErrorMap>
  path: readonly string[]
  procedure: Procedure<Context, Context, AnySchema, AnySchema, ErrorMap, TMeta>
  signal?: AbortSignal
  lastEventId: string | undefined
}

export type CreateProcedureClientOptions<
  TInitialContext extends Context,
  TOutputSchema extends AnySchema,
  TErrorMap extends ErrorMap,
  TMeta extends Meta,
  TClientContext extends ClientContext,
>
  = & {
    /**
     * This is helpful for logging and analytics.
     */
    path?: readonly string[]

    interceptors?: Interceptor<
      ProcedureClientInterceptorOptions<TInitialContext, TErrorMap, TMeta>,
      PromiseWithError<InferSchemaOutput<TOutputSchema>, ErrorFromErrorMap<TErrorMap>>
    >[]
  }
  & (
    Record<never, never> extends TInitialContext
      ? { context?: Value<Promisable<TInitialContext>, [clientContext: TClientContext]> }
      : { context: Value<Promisable<TInitialContext>, [clientContext: TClientContext]> }
  )

/**
 * Create Server-side client from a procedure.
 *
 * @see {@link https://orpc.dev/docs/client/server-side Server-side Client Docs}
 */
export function createProcedureClient<
  TInitialContext extends Context,
  TInputSchema extends AnySchema,
  TOutputSchema extends AnySchema,
  TErrorMap extends ErrorMap,
  TMeta extends Meta,
  TClientContext extends ClientContext,
>(
  lazyableProcedure: Lazyable<Procedure<TInitialContext, any, TInputSchema, TOutputSchema, TErrorMap, TMeta>>,
  ...rest: MaybeOptionalOptions<
    CreateProcedureClientOptions<
      TInitialContext,
      TOutputSchema,
      TErrorMap,
      TMeta,
      TClientContext
    >
  >
): ProcedureClient<TClientContext, TInputSchema, TOutputSchema, TErrorMap> {
  const options = resolveMaybeOptionalOptions(rest)

  return async (...[input, callerOptions]) => {
    const path = toArray(options.path)
    const { default: procedure } = await unlazy(lazyableProcedure)

    const clientContext = callerOptions?.context ?? {} as TClientContext // callerOptions.context can be undefined when all field is optional
    const context = await value(options.context ?? {} as TInitialContext, clientContext)
    const errors = createORPCErrorConstructorMap(procedure['~orpc'].errorMap)

    const validateError = async (e: unknown) => {
      if (e instanceof ORPCError) {
        return await validateORPCError(procedure['~orpc'].errorMap, e)
      }

      return e
    }

    try {
      const output = await runWithSpan(
        { name: 'call_procedure', signal: callerOptions?.signal },
        (span) => {
          span?.setAttribute('procedure.path', [...path])

          return intercept(
            toArray(options.interceptors),
            {
              context,
              input: input as InferSchemaInput<TInputSchema>, // input only optional when it undefinable so we can safely cast it
              errors,
              path,
              procedure: procedure as AnyProcedure,
              signal: callerOptions?.signal,
              lastEventId: callerOptions?.lastEventId,
            },
            interceptorOptions => executeProcedureInternal(interceptorOptions.procedure, interceptorOptions),
          )
        },
      )

      if (isAsyncIteratorObject(output)) {
        /**
         * HibernationEventIterator is a special case - do not transform or track it.
         */
        if ((output as AsyncIteratorObject<any>) instanceof HibernationEventIterator) {
          return output
        }

        /**
         * asyncIteratorWithSpan/mapEventIterator return AsyncIteratorClass
         * which is backwards compatible with Event Iterator & almost async iterator.
         *
         * @warning
         * If remove this return, can be breaking change
         * because AsyncIteratorClass convert `.throw` to `.return` (rarely used)
         */
        return overlayProxy(output, mapEventIterator(
          asyncIteratorWithSpan(
            { name: 'consume_event_iterator_output', signal: callerOptions?.signal },
            output,
          ),
          {
            value: v => v,
            error: e => validateError(e),
          },
        )) as typeof output
      }

      return output
    }
    catch (e) {
      throw await validateError(e)
    }
  }
}

function toPublicIssue(issue: SchemaIssue): SchemaIssue {
  const fields: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(issue)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      fields[key] = value
    }
  }

  return {
    ...fields,
    // Some libraries (e.g. ArkType) define `message` as a getter, which `Object.entries` skips.
    message: issue.message,
    path: issue.path?.map(segment => typeof segment === 'object' && segment !== null ? { key: segment.key } : segment),
  }
}

async function validateInput(procedure: AnyProcedure, input: unknown): Promise<any> {
  const schema = procedure['~orpc'].inputSchema

  if (!schema) {
    return input
  }

  return runWithSpan(
    { name: 'validate_input' },
    async () => {
      const result = await schema['~standard'].validate(input)

      if (result.issues) {
        throw new ORPCError('BAD_REQUEST', {
          message: 'Input validation failed',
          data: {
            issues: result.issues.map(toPublicIssue),
          },
          cause: new ValidationError({
            message: 'Input validation failed',
            issues: result.issues,
            data: input,
          }),
        })
      }

      return result.value
    },
  )
}

async function validateOutput(procedure: AnyProcedure, output: unknown): Promise<any> {
  const schema = procedure['~orpc'].outputSchema

  if (!schema) {
    return output
  }

  return runWithSpan(
    { name: 'validate_output' },
    async () => {
      const result = await schema['~standard'].validate(output)

      if (result.issues) {
        throw new ORPCError('INTERNAL_SERVER_ERROR', {
          message: 'Output validation failed',
          cause: new ValidationError({
            message: 'Output validation failed',
            issues: result.issues,
            data: output,
          }),
        })
      }

      return result.value
    },
  )
}

async function executeProcedureInternal(procedure: AnyProcedure, options: ProcedureHandlerOptions<any, any, any, any>): Promise<any> {
  const middlewares = procedure['~orpc'].middlewares
  const inputValidationIndex = Math.min(Math.max(0, procedure['~orpc'].inputValidationIndex), middlewares.length)
  const outputValidationIndex = Math.min(Math.max(0, procedure['~orpc'].outputValidationIndex), middlewares.length)

  const next = async (index: number, context: Context, input: unknown): Promise<unknown> => {
    let currentInput = input

    if (index === inputValidationIndex) {
      currentInput = await validateInput(procedure, currentInput)
    }

    const mid = middlewares[index]

    const output = mid
      ? await runWithSpan(
          { name: `middleware.${mid.name}`, signal: options.signal },
          async (span) => {
            span?.setAttribute('middleware.index', index)
            span?.setAttribute('middleware.name', mid.name)

            const result = await mid({
              ...options,
              context,
              next: async (...[nextOptions]) => {
                const nextContext: Context = nextOptions?.context ?? {}

                return {
                  output: await next(index + 1, mergeCurrentContext(context, nextContext), currentInput),
                  context: nextContext,
                }
              },
            }, currentInput, middlewareOutputFn)

            return result.output
          },
        )
      : await runWithSpan(
          { name: 'handler', signal: options.signal },
          () => procedure['~orpc'].handler({ ...options, context, input: currentInput }),
        )

    if (index === outputValidationIndex) {
      return await validateOutput(procedure, output)
    }

    return output
  }

  return next(0, options.context, options.input)
}
