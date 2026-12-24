import type {
  AnySchema,
  ErrorMap,
  ORPCErrorConstructorMap,
  ProcedureContractDefinition,
  SchemaResult,
} from '@orpc/contract'
import { ProcedureContract } from '@orpc/contract'
import type { Promisable } from '@orpc/shared'

import type { Context } from './context'
import type { AnyMiddleware } from './middleware'

export interface ProcedureHandlerOptions<
  TCurrentContext extends Context,
  TInput,
  TErrorConstructorMap extends ORPCErrorConstructorMap<any>,
> {
  context: TCurrentContext
  input: TInput
  path: readonly string[]
  procedure: AnyProcedure
  signal?: AbortSignal | undefined
  lastEventId?: string | undefined
  errors: TErrorConstructorMap
}

export interface ProcedureHandler<
  TCurrentContext extends Context,
  TInput,
  THandlerOutput,
  TErrorConstructorMap extends ORPCErrorConstructorMap<any>,
> {
  (
    opts: ProcedureHandlerOptions<TCurrentContext, TInput, TErrorConstructorMap>,
    input: TInput,
  ): Promisable<THandlerOutput>
}

export interface OrderedMiddleware {
  /**
   * Snapshot of `inputSchemas.length`
   * at the time this middleware was used.
   *
   * @default 0
   */
  inputSchemasLengthAtUse?: number | undefined
  /**
   * Snapshot of `outputSchemas.length`
   * at the time this middleware was used.
   *
   * @default 0
   */
  outputSchemasLengthAtUse?: number | undefined
  middleware: AnyMiddleware
}

export interface ProcedureSchemaValidator<TContext extends Context> {
  /**
   * @param options What a handler receives at this point of the chain.
   * `context` includes what the middlewares applied before the schema added,
   * and `input` is the original input, before any validation.
   */
  (
    schema: AnySchema,
    value: unknown,
    options: ProcedureHandlerOptions<TContext, unknown, ORPCErrorConstructorMap<any>>,
  ): Promisable<SchemaResult<unknown>>
}

export interface ProcedureConfig<TContext extends Context = any> {
  /**
   * When enabled, input schemas are not validated at runtime.
   * Schemas are still used for type inference and OpenAPI generation.
   *
   * @remarks
   * **Warning**: Do not disable validation for schemas that transform values.
   *
   * @default false
   */
  disableInputValidation?: boolean | undefined

  /**
   * When enabled, output schemas are not validated at runtime.
   * Schemas are still used for type inference and OpenAPI generation.
   *
   * Useful when output schemas exist only for specification generation.
   *
   * @remarks
   * **Warning**: Do not disable validation for schemas that transform values.
   *
   * @default false
   */
  disableOutputValidation?: boolean | undefined

  /**
   * When enabled, errors are not checked against the error map:
   * their `data` is not validated and `defined` is kept as is.
   *
   * @default false
   */
  disableErrorValidation?: boolean | undefined

  /**
   * Replaces how each input schema validates, for example to localize issue messages.
   * Not called when `disableInputValidation` is enabled.
   *
   * @default (schema, input) => schema['~standard'].validate(input)
   */
  validateInput?: ProcedureSchemaValidator<TContext> | undefined

  /**
   * Replaces how each output schema validates, for example to localize issue messages.
   * Not called when `disableOutputValidation` is enabled.
   *
   * @default (schema, output) => schema['~standard'].validate(output)
   */
  validateOutput?: ProcedureSchemaValidator<TContext> | undefined
}

export interface ProcedureDefinition<
  TInitialContext extends Context,
  TInjectedContext extends Context,
  TInputSchema extends AnySchema,
  TOutputSchema extends AnySchema,
  TErrorMap extends ErrorMap,
>
  extends ProcedureContractDefinition<TInputSchema, TOutputSchema, TErrorMap>, ProcedureConfig {
  __TInitialContext?: (type: TInitialContext) => unknown
  __TInjectedContext?: { type: TInjectedContext }

  orderedMiddlewares: OrderedMiddleware[]
  handler: ProcedureHandler<any, any, any, any>
}

export class Procedure<
  TInitialContext extends Context,
  TInjectedContext extends Context,
  TInputSchema extends AnySchema,
  TOutputSchema extends AnySchema,
  TErrorMap extends ErrorMap,
> {
  '~orpc': ProcedureDefinition<
    TInitialContext,
    TInjectedContext,
    TInputSchema,
    TOutputSchema,
    TErrorMap
  >

  'constructor'(
    def: ProcedureDefinition<
      TInitialContext,
      TInjectedContext,
      TInputSchema,
      TOutputSchema,
      TErrorMap
    >,
  ) {
    this['~orpc'] = def
  }

  /**
   * Checks if the given instance satisfies the {@link Procedure} class/interface.
   */
  static [Symbol.hasInstance](instance: unknown): boolean {
    if (Function.prototype[Symbol.hasInstance].call(this, instance)) {
      return true
    }

    if (this !== Procedure) {
      return false
    }

    return (
      instance instanceof ProcedureContract &&
      Array.isArray((instance['~orpc'] as any)?.orderedMiddlewares) &&
      typeof (instance['~orpc'] as any)?.handler === 'function'
    )
  }
}

export type AnyProcedure = Procedure<any, any, any, any, any>
