import type { IsEqual, Promisable } from '@orpc/shared'
import { isPropertyKey, isNonPrimitive, ORPC_NAME } from '@orpc/shared'

import type { Schema, SchemaIssue } from './schema'

export type TypeRest<TInput, TOutput> =
  | [map: (input: TInput) => Promisable<TOutput>]
  | (IsEqual<TInput, TOutput> extends true ? [] : never)

/**
 * Create a schema for things can be trust without validation.
 * You can optionally pass a map function for mapping
 *
 * @example
 * ```ts
 * const normal = type<number>()
 * const withMap = type<number, string>(input => input.toString())
 *```
 *
 * @see {@link https://orpc.dev/docs/procedure#type-utility | Procedure - type Utility}
 */
export function type<TInput, TOutput = TInput>(
  ...[map]: TypeRest<TInput, TOutput>
): Schema<TInput, TOutput> {
  return {
    '~standard': {
      vendor: ORPC_NAME,
      version: 1,
      async validate(value) {
        if (map) {
          return { value: (await map(value as TInput)) as TOutput }
        }

        return { value: value as TOutput }
      },
    },
  }
}

/**
 * Check if the given issue is following the standard-schema issue format.
 */
export function isSchemaIssue(issue: unknown): issue is SchemaIssue {
  if (!isNonPrimitive(issue) || typeof issue.message !== 'string') {
    return false
  }

  if (issue.path !== undefined) {
    if (!Array.isArray(issue.path)) {
      return false
    }

    if (
      !issue.path.every(
        (segment) =>
          isPropertyKey(segment) || (isNonPrimitive(segment) && isPropertyKey(segment.key)),
      )
    ) {
      return false
    }
  }

  return true
}

/**
 * Keep only `message` and `path` of an issue (object path segments become `{ key }`),
 * so it never echoes the input back to the client.
 */
export function toPublicSchemaIssue(issue: SchemaIssue): SchemaIssue {
  if (issue.path === undefined) {
    return { message: issue.message }
  }

  const path: (PropertyKey | { key: PropertyKey })[] = []

  for (const segment of issue.path) {
    if (isPropertyKey(segment)) {
      path.push(segment)
    } else if (isNonPrimitive(segment) && isPropertyKey(segment.key)) {
      path.push({ key: segment.key })
    } else {
      break
    }
  }

  return { message: issue.message, path }
}
