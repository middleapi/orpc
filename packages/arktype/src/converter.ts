import type {
  AnySchema,
  JsonSchema,
  JsonSchemaConverter,
  JsonSchemaConverterDirection,
} from '@orpc/json-schema'
import {
  isStandardSchemaOptional,
  JsonSchemaFormat,
  JsonSchemaXNativeType,
} from '@orpc/json-schema'
import type { Type } from 'arktype'

type ToJsonSchemaOptions = NonNullable<Parameters<Type['toJsonSchema']>[0]>

export interface ArkTypeToJsonSchemaConverterOptions extends Omit<
  ToJsonSchemaOptions,
  'dialect' | 'target' | 'io'
> {
  /**
   * Caches conversion results in a WeakMap keyed by the ArkType schema instance,
   * so converting the same schema again is free.
   *
   * When enabled, repeated conversions return the same JSON schema object,
   * so treat returned schemas as immutable.
   *
   * @default false
   */
  cache?: boolean | undefined
}

/**
 * Converts ArkType schemas into JSON Schema using ArkType's built-in `toJsonSchema`,
 * with additional support for types such as `bigint`, `Date`, `File`, and `Blob`.
 *
 * @see {@link https://orpc.dev/docs/integrations/arktype | ArkType Integration}
 */
export class ArkTypeToJsonSchemaConverter implements JsonSchemaConverter {
  private readonly toJsonSchemaOptions: ToJsonSchemaOptions
  private readonly cache:
    | undefined
    | {
        [d in JsonSchemaConverterDirection]: WeakMap<
          Type,
          [jsonSchema: JsonSchema, optional: boolean]
        >
      }

  constructor({ cache, ...options }: ArkTypeToJsonSchemaConverterOptions = {}) {
    if (cache) {
      this.cache = { input: new WeakMap(), output: new WeakMap() }
    }

    this.toJsonSchemaOptions = {
      ...options,
      target: 'draft-2020-12',
      fallback: {
        ...(options.fallback && typeof options.fallback !== 'function'
          ? options.fallback
          : undefined),
        default: (ctx) => {
          if (ctx.code === 'domain') {
            if (ctx.domain === 'bigint') {
              ;(ctx.base as any).type = 'string'
              ;(ctx.base as any).pattern = '^-?[0-9]+$'
              ;(ctx.base as any)['x-native-type'] = JsonSchemaXNativeType.BigInt
            }
          } else if (ctx.code === 'date') {
            ;(ctx.base as any).type = 'string'
            ;(ctx.base as any).format = JsonSchemaFormat.DateTime
            ;(ctx.base as any)['x-native-type'] = JsonSchemaXNativeType.Date
          } else if (
            ctx.code === 'proto' &&
            (ctx.proto === Blob || ctx.proto.prototype instanceof Blob)
          ) {
            ;(ctx.base as any).type = 'string'
            ;(ctx.base as any).contentMediaType = '*/*'
          }

          let result = ctx.base

          if (typeof options.fallback === 'function') {
            result = options.fallback(ctx)
          } else if (options.fallback?.default) {
            result = options.fallback.default(ctx)
          }

          // In ArkType 2, `ctx.base` is the schema that receives the default, so returning it creates a cycle.
          if (ctx.code === 'defaultValue' && result === ctx.base) {
            if (typeof ctx.value === 'bigint') {
              return ctx.value.toString() as any
            }

            // `undefined` omits a default that JSON cannot represent.
            return (ctx.value instanceof Date ? ctx.value : undefined) as any
          }

          return result
        },
      },
    }
  }

  condition(schema: AnySchema | undefined, _direction: JsonSchemaConverterDirection): boolean {
    return schema?.['~standard'].vendor === 'arktype'
  }

  convert(
    schema: AnySchema | undefined,
    direction: JsonSchemaConverterDirection,
  ): [jsonSchema: JsonSchema, optional: boolean] {
    const arkTypeSchema = schema as Type

    if (this.cache) {
      const cached = this.cache[direction].get(arkTypeSchema)
      if (cached) {
        return cached
      }
    }

    const result = this.convertUncached(arkTypeSchema, direction)

    if (this.cache) {
      this.cache[direction].set(arkTypeSchema, result)
    }

    return result
  }

  private convertUncached(
    arkTypeSchema: Type,
    direction: JsonSchemaConverterDirection,
  ): [jsonSchema: JsonSchema, optional: boolean] {
    const jsonSchema = this.convertArkType(arkTypeSchema, direction)

    return [jsonSchema, isStandardSchemaOptional(arkTypeSchema, direction)]
  }

  private convertArkType(schema: Type, direction: JsonSchemaConverterDirection): JsonSchema {
    // `toJsonSchema` describes the input side (and keeps `default` annotations),
    // so output conversions go through `.out` to reflect morph outputs and applied defaults.
    const jsonSchema = (direction === 'output' ? schema.out : schema).toJsonSchema(
      this.toJsonSchemaOptions,
    )

    // Since the default oRPC format is always draft/2020-12,
    // `$schema` can be safely omitted here.
    const { $schema: _schema, ...rest } = jsonSchema
    return rest as JsonSchema
  }
}
