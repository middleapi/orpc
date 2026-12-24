import type { ClientContext } from '@orpc/client'
import { ORPCError, wrapAsyncIteratorPreservingEventMeta } from '@orpc/client'
import type {
  StandardLinkInterceptorOptions,
  StandardLinkOptions,
  StandardLinkPlugin,
} from '@orpc/client/standard'
import type { Promisable, ThrowableError } from '@orpc/shared'
import { isAsyncIteratorObject, toArray } from '@orpc/shared'

import { ValidationError } from '../error'
import { reconcileORPCError } from '../error-utils'
import type { AnyProcedureContract } from '../procedure'
import type { RouterContract } from '../router'
import { getProcedureContractOrThrow } from '../router-utils'
import type { AnySchema, SchemaResult } from '../schema'

export interface ResponseValidationLinkPluginValidateOptions<
  T extends ClientContext,
> extends StandardLinkInterceptorOptions<T> {
  procedure: AnyProcedureContract
}

export interface ResponseValidationLinkPluginOptions<T extends ClientContext> {
  /**
   * Replaces how each output schema validates, for example to localize issue messages.
   *
   * @default (schema, output) => schema['~standard'].validate(output)
   */
  validateOutput?:
    | ((
        schema: AnySchema,
        output: unknown,
        options: ResponseValidationLinkPluginValidateOptions<T>,
      ) => Promisable<SchemaResult<unknown>>)
    | undefined
}

/**
 * Validates server responses against contract schemas before your application uses them.
 * This helps ensure the data returned by the server matches the types defined in your contract.
 *
 * @see {@link https://orpc.dev/docs/plugins/response-validation | Response Validation Plugin}
 */
export class ResponseValidationLinkPlugin<
  T extends ClientContext,
> implements StandardLinkPlugin<T> {
  readonly name = '~response-validation'

  private readonly validateOutput: ResponseValidationLinkPluginOptions<T>['validateOutput']

  constructor(
    private readonly contract: RouterContract,
    options: ResponseValidationLinkPluginOptions<T> = {},
  ) {
    this.validateOutput = options.validateOutput
  }

  init(options: StandardLinkOptions<T>): StandardLinkOptions<T> {
    return {
      ...options,
      interceptors: [
        async ({ next, path }) => {
          const procedure = getProcedureContractOrThrow(this.contract, path)

          const reconcileError = async (error: ThrowableError) => {
            if (error instanceof ORPCError) {
              return await reconcileORPCError(procedure['~orpc'].errorMap, error)
            }

            return error
          }

          try {
            const output = await next()

            if (isAsyncIteratorObject(output)) {
              /**
               * Errors thrown while consuming the iterator must be reconciled too.
               */
              return wrapAsyncIteratorPreservingEventMeta(output, { mapError: reconcileError })
            }

            return output
          } catch (error) {
            throw await reconcileError(error as ThrowableError)
          }
        },
        ...toArray(options.interceptors),
        async ({ next, ...interceptorOptions }) => {
          const procedure = getProcedureContractOrThrow(this.contract, interceptorOptions.path)

          const outputSchemas = toArray(procedure['~orpc'].outputSchemas)

          let output = await next()

          for (let i = outputSchemas.length - 1; i >= 0; i--) {
            const schema = outputSchemas[i]!
            const result = await (this.validateOutput
              ? this.validateOutput(schema, output, { ...interceptorOptions, procedure })
              : schema['~standard'].validate(output))

            if (result.issues) {
              throw new ORPCError('INTERNAL_SERVER_ERROR', {
                message: 'Output validation failed',
                cause: new ValidationError({
                  message: 'Output validation failed',
                  issues: result.issues,
                  invalidData: output,
                  schema,
                }),
              })
            }

            output = result.value
          }

          return output
        },
      ],
    }
  }
}
