// oxlint-disable-next-line no-restricted-imports
import type { StandardSchemaV1 } from '@standard-schema/spec'

/**
 * TOutput default = TInput for better readability (shorter) in-case both TInput, TOutput is equal
 */
export type Schema<TInput, TOutput = TInput> = StandardSchemaV1<TInput, TOutput>

/**
 * Any Standard Schema compatible schema, regardless of its input and output types.
 *
 * @see {@link https://orpc.dev/docs/integrations/standard-schema | Standard Schema Integration}
 */
export type AnySchema = Schema<any>

export type SchemaIssue = StandardSchemaV1.Issue

/**
 * What validating a value against a schema returns: the validated `value`, or the `issues` found.
 */
export type SchemaResult<TOutput> = StandardSchemaV1.Result<TOutput>

/**
 * Infers the input type of a schema.
 *
 * @see {@link https://orpc.dev/docs/metadata | Metadata}
 */
export type InferSchemaInput<T extends AnySchema> = T extends unknown
  ? 0 extends 1 & T
    ? unknown
    : NonNullable<T['~standard']['types']>['input']
  : never

/**
 * Infers the output type of a schema.
 *
 * @see {@link https://orpc.dev/docs/metadata | Metadata}
 */
export type InferSchemaOutput<T extends AnySchema> = T extends unknown
  ? 0 extends 1 & T
    ? unknown
    : NonNullable<T['~standard']['types']>['output']
  : never

export type MergedSchema<T extends AnySchema, U extends AnySchema> =
  T extends Schema<infer TInput, infer TOutput>
    ? U extends Schema<infer UInput, infer UOutput>
      ? Schema<TInput & UInput, TOutput & UOutput>
      : never
    : never
