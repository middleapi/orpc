import type { AnyProcedureContract, AnySchema } from '@orpc/contract'
import { getAsyncIteratorObjectSchemasDetails } from '@orpc/contract'
import type {
  JsonObjectSchemaEntry,
  JsonSchema,
  JsonSchemaConverterDirection,
} from '@orpc/json-schema'
import {
  combineJsonObjectSchemaEntries,
  combineJsonSchemasWithComposition,
  containsJsonFileSchema,
  deduplicateJsonSchemas,
  doesJsonSchemaAcceptEmptyCollection,
  ensureJsonSchemaObject,
  extractJsonObjectSchemaAdditionalProperties,
  extractJsonObjectSchemaEntries,
  flattenJsonUnionSchema,
  isJsonArraySchema,
  isJsonFileSchema,
  isJsonPrimitiveSchema,
  isUnconstrainedSchema,
  resolveJsonSchemaLocalPointer,
  resolveJsonSchemaRootLocalRef,
} from '@orpc/json-schema'
import { DEFAULT_ERROR_STATUS, DEFAULT_SUCCESS_STATUS } from '@orpc/server'
import type { Value } from '@orpc/shared'
import { getOwn, stringifyJSON, value } from '@orpc/shared'

import {
  DEFAULT_OPENAPI_INPUT_STRUCTURE,
  DEFAULT_OPENAPI_METHOD,
  DEFAULT_OPENAPI_OUTPUT_STRUCTURE,
  DEFAULT_OPENAPI_SUCCESS_DESCRIPTION,
} from './constants'
import type { OpenAPIMeta } from './meta'
import type { OpenAPIComponentRegistry } from './openapi-generator-components'
import type { OpenAPIV3_2, OpenAPIVersion } from './types'
import type { DynamicPathParam } from './utils'
import { fillDynamicPathParams, isBodylessMethod } from './utils'

export class OpenAPIGeneratorError extends TypeError {}

export interface OpenAPIErrorBodyDefinition {
  code: string
  defaultMessage: string | undefined
  dataOptional: boolean
  dataJsonSchema: JsonSchema
}

/**
 * Everything the operation builders need from the surrounding `generate()` call.
 */
export interface OpenAPIOperationContext {
  /** The requested version, the operations themselves are built as OpenAPI 3.2 */
  version: OpenAPIVersion
  registry: OpenAPIComponentRegistry
  convertSchemas: (
    schemas: AnySchema[] | undefined,
    direction: JsonSchemaConverterDirection,
  ) => [JsonSchema, boolean]
  errorStatuses: Record<string, number>
  errorResponseBodySchema:
    | Value<
        JsonSchema | null | undefined,
        [
          definedErrors: OpenAPIErrorBodyDefinition[],
          status: number,
          defaultSchema: () => JsonSchema,
        ]
      >
    | undefined
  errorResponseContentType: string
}

export function toOpenAPIPath(
  path: `/${string}`,
  dynamicPathParams: DynamicPathParam[] | undefined,
): `/${string}` {
  if (!dynamicPathParams?.length) {
    return path
  }

  return fillDynamicPathParams(path, dynamicPathParams, (param) => `{${param.parameterName}}`)
}

/**
 * The request pieces both input structures normalize into before rendering.
 */
interface RequestParts {
  paramsEntries: JsonObjectSchemaEntry[] | undefined
  queryEntries: JsonObjectSchemaEntry[] | undefined
  /** The schema of the query, whose keys other than those of `queryEntries` are free-form */
  querySchema?: JsonSchema | undefined
  headersEntries: JsonObjectSchemaEntry[] | undefined
  bodySchema: JsonSchema | undefined
  bodyOptional: boolean | undefined
}

export function buildRequest(
  ctx: OpenAPIOperationContext,
  operation: OpenAPIV3_2.OperationObject,
  def: AnyProcedureContract['~orpc'],
  meta: OpenAPIMeta | undefined,
  dynamicPathParams: DynamicPathParam[] | undefined,
): void {
  const method = meta?.method ?? DEFAULT_OPENAPI_METHOD
  const inputStructure = meta?.inputStructure ?? DEFAULT_OPENAPI_INPUT_STRUCTURE
  const dynamicParams = dynamicPathParams?.map((v) => v.parameterName)

  if (inputStructure === 'compact') {
    const iteratorDetails = getAsyncIteratorObjectSchemasDetails(def.inputSchemas)

    if (iteratorDetails) {
      renderPathParameters(ctx, operation, dynamicParams, undefined, undefined)

      operation.requestBody = {
        required: true,
        content: toAsyncIteratorObjectContent(
          ctx,
          'input',
          ctx.convertSchemas(iteratorDetails.yieldSchemas, 'input'),
          ctx.convertSchemas(iteratorDetails.returnSchemas, 'input'),
        ),
      }

      return
    }
  }

  const [schema, optional] = ctx.convertSchemas(def.inputSchemas, 'input')

  if (isUnconstrainedSchema(schema) && !dynamicParams?.length) {
    return
  }

  const parts =
    inputStructure === 'compact'
      ? extractCompactRequestParts(schema, optional, method, dynamicParams)
      : extractDetailedRequestParts(schema)

  renderPathParameters(ctx, operation, dynamicParams, parts.paramsEntries, meta?.paramsStyles)
  renderQueryParameters(ctx, operation, parts.queryEntries, meta?.queryStyles)
  renderFreeFormQueryParameter(ctx, operation, parts)
  renderHeaderParameters(ctx, operation, parts.headersEntries)

  const content =
    parts.bodySchema === undefined ? {} : toBodyContent(ctx, 'input', parts.bodySchema)

  // a body of any value has no media type to document, like an unconstrained compact input
  if (Object.keys(content).length > 0) {
    operation.requestBody = {
      required: parts.bodyOptional ? undefined : true,
      content,
    }
  }
}

function extractCompactRequestParts(
  schema: JsonSchema,
  optional: boolean,
  method: NonNullable<OpenAPIMeta['method']>,
  dynamicParams: string[] | undefined,
): RequestParts {
  const entries = extractJsonObjectSchemaEntries(schema)

  if (!entries && isBodylessMethod(method)) {
    throw new OpenAPIGeneratorError(
      `method is ${method} but the input schema is not an object.\n` +
        `  ${method} sends every input field as a query parameter, so the input must be an object schema.\n` +
        `  Fix: make the input an object, or use a method with a request body (POST, PUT, PATCH, DELETE).`,
    )
  }

  const paramsEntries = entries?.filter(([name]) => dynamicParams?.includes(name))
  const restEntries = entries?.filter(([name]) => !dynamicParams?.includes(name))

  const hasBody = !isBodylessMethod(method)
  // read only for a body without the path params, since it visits the whole schema
  const additionalProperties =
    hasBody && dynamicParams?.length
      ? extractJsonObjectSchemaAdditionalProperties(schema)
      : undefined
  const bodySchema = !hasBody
    ? undefined
    : !dynamicParams?.length
      ? schema
      : // a client sends no body when every field is a path param and the input has no other keys,
        // which an input without `additionalProperties` may have (`v.looseObject`, arktype objects)
        restEntries?.length || additionalProperties !== false
        ? combineJsonObjectSchemaEntries(restEntries ?? [], additionalProperties)
        : undefined

  return {
    paramsEntries,
    queryEntries: isBodylessMethod(method) ? restEntries : undefined,
    querySchema: isBodylessMethod(method) ? schema : undefined,
    headersEntries: undefined,
    bodySchema,
    bodyOptional: !dynamicParams?.length
      ? optional
      : restEntries?.every(([, , optional]) => optional),
  }
}

function extractDetailedRequestParts(schema: JsonSchema): RequestParts {
  const entries = extractJsonObjectSchemaEntries(schema)

  if (!entries) {
    throw new OpenAPIGeneratorError(
      `inputStructure is "detailed" but the input schema is not an object.\n` +
        `  Expected an object shaped like: { params?: object, query?: object, headers?: object, body?: unknown }`,
    )
  }

  const section = (name: string) => entries.find(([entryName]) => entryName === name)

  return {
    paramsEntries: extractJsonObjectSchemaEntries(section('params')?.[1] ?? false),
    queryEntries: extractJsonObjectSchemaEntries(section('query')?.[1] ?? false),
    querySchema: section('query')?.[1],
    headersEntries: extractJsonObjectSchemaEntries(section('headers')?.[1] ?? false),
    bodySchema: section('body')?.[1],
    bodyOptional: section('body')?.[2],
  }
}

function renderPathParameters(
  ctx: OpenAPIOperationContext,
  operation: OpenAPIV3_2.OperationObject,
  dynamicParams: string[] | undefined,
  paramsEntries: JsonObjectSchemaEntry[] | undefined,
  paramsStyles: OpenAPIMeta['paramsStyles'],
): void {
  if (!dynamicParams?.length) {
    return
  }

  if (!paramsEntries) {
    throw new OpenAPIGeneratorError(
      `the route declares path params (${dynamicParams.map((p) => `{${p}}`).join(', ')}) but there is no object schema to source them from.\n` +
        `  compact mode:  the input schema must be an object containing each param.\n` +
        `  detailed mode: the input's "params" section must be an object containing each param.`,
    )
  }

  for (const name of dynamicParams) {
    const entry = paramsEntries.find(([entryName]) => entryName === name)

    if (!entry) {
      throw new OpenAPIGeneratorError(
        `dynamic param "{${name}}" is missing from the input schema.\n` +
          `  Route params: ${dynamicParams.map((p) => `{${p}}`).join(', ')}\n` +
          `  Schema keys:  ${paramsEntries.map(([n]) => n).join(', ') || '(none)'}`,
      )
    }

    if (entry[2]) {
      throw new OpenAPIGeneratorError(
        `dynamic param "${name}" is optional in the input schema.\n` +
          `  OpenAPI requires path params to be required. Make "${name}" required.`,
      )
    }

    const style = paramsStyles?.[name]
    const parameter: OpenAPIV3_2.ParameterObject = {
      in: 'path',
      required: true,
      name,
      schema: ctx.registry.toOpenAPISchema(entry[1], 'input'),
    }

    if (style === 'comma-delimited-array' || style === 'comma-delimited-object') {
      parameter.style = 'simple'
      parameter.explode = false
    } else {
      const _expect: 'primitive' | undefined = style
    }

    operation.parameters ??= []
    operation.parameters.push(parameter)
  }
}

function renderQueryParameters(
  ctx: OpenAPIOperationContext,
  operation: OpenAPIV3_2.OperationObject,
  queryEntries: JsonObjectSchemaEntry[] | undefined,
  queryStyles: OpenAPIMeta['queryStyles'],
): void {
  for (const [name, schema, optional] of queryEntries ?? []) {
    const style = queryStyles?.[name]
    const parameter: OpenAPIV3_2.ParameterObject = {
      in: 'query',
      name,
      schema: ctx.registry.toOpenAPISchema(schema, 'input'),
      allowEmptyValue: true,
      allowReserved: true,
    }

    const collectionKind =
      style === undefined || style === 'primitive' || style === 'json'
        ? undefined
        : style.endsWith('object')
          ? 'object'
          : 'array'

    if (collectionKind ? !doesJsonSchemaAcceptEmptyCollection(schema, collectionKind) : !optional) {
      parameter.required = true
    }

    if (style === 'comma-delimited-array' || style === 'comma-delimited-object') {
      parameter.explode = false
    } else if (style === 'pipe-delimited-array' || style === 'pipe-delimited-object') {
      parameter.style = 'pipeDelimited'
    } else if (style === 'space-delimited-array' || style === 'space-delimited-object') {
      parameter.style = 'spaceDelimited'
    } else if (style === 'json') {
      parameter.content = {
        'application/json': { schema: parameter.schema },
      }
      delete parameter.schema
      delete parameter.allowReserved
    } else if (style === undefined) {
      const members = flattenJsonUnionSchema(schema)

      if (
        members.some(isPrimitiveArray) &&
        members.every((s) => isPrimitiveArray(s) || isNull(s))
      ) {
        // a single `tags=a` is decoded as a string, a single `tags[]=a` as an array
        parameter.name = `${name}[]`
        parameter.style = 'form'
        parameter.explode = true
      } else if (!members.every((s) => isPrimitive(s) || isPrimitiveArray(s))) {
        parameter.style = 'deepObject'
        parameter.explode = true
      }
    } else {
      const _expect: 'primitive' | 'array' = style
    }

    operation.parameters ??= []
    operation.parameters.push(parameter)
  }
}

/**
 * The keys of a query other than its fields, like those of a record, as an object of form style,
 * unless their values are not primitives, which are sent in bracket notation (`b[0]=1`) no style
 * describes, or the query constrains them in ways the parameter would lose (`propertyNames`).
 */
function renderFreeFormQueryParameter(
  ctx: OpenAPIOperationContext,
  operation: OpenAPIV3_2.OperationObject,
  { querySchema, queryEntries }: RequestParts,
): void {
  if (querySchema === undefined) {
    return
  }

  const query = resolveJsonSchemaRootLocalRef(querySchema)
  const additionalProperties = extractJsonObjectSchemaAdditionalProperties(querySchema)
  if (
    additionalProperties === undefined ||
    !flattenJsonUnionSchema(additionalProperties).every(isPrimitive) ||
    queryEntries?.some(([name]) => name === 'query') ||
    (typeof query === 'object' &&
      (constrainsKeys(query.propertyNames) ||
        query.patternProperties !== undefined ||
        query.minProperties !== undefined ||
        query.maxProperties !== undefined ||
        query.required?.some((name) => !Object.hasOwn(query.properties ?? {}, name))))
  ) {
    return
  }

  const { properties: _, ...schema } = combineJsonObjectSchemaEntries([], additionalProperties)
  operation.parameters ??= []
  operation.parameters.push({
    in: 'query',
    name: 'query',
    schema: ctx.registry.toOpenAPISchema(schema, 'input'),
    style: 'form',
    explode: true,
  })
}

/**
 * Whether a schema of the keys of an object constrains them, which one saying only that they are
 * strings (like those Zod writes for its records) does not.
 */
function constrainsKeys(propertyNames: JsonSchema | undefined): boolean {
  return (
    propertyNames !== undefined &&
    !(
      typeof propertyNames === 'object' &&
      propertyNames.type === 'string' &&
      Object.keys(propertyNames).length === 1
    )
  )
}

function renderHeaderParameters(
  ctx: OpenAPIOperationContext,
  operation: OpenAPIV3_2.OperationObject,
  headersEntries: JsonObjectSchemaEntry[] | undefined,
): void {
  for (const [name, schema, optional] of headersEntries ?? []) {
    operation.parameters ??= []
    operation.parameters.push({
      in: 'header',
      name,
      required: optional ? undefined : true,
      schema: ctx.registry.toOpenAPISchema(schema, 'input'),
    })
  }
}

export function buildSuccessResponse(
  ctx: OpenAPIOperationContext,
  operation: OpenAPIV3_2.OperationObject,
  def: AnyProcedureContract['~orpc'],
  meta: OpenAPIMeta | undefined,
): void {
  const status = meta?.successStatus ?? DEFAULT_SUCCESS_STATUS
  const description = meta?.successDescription ?? DEFAULT_OPENAPI_SUCCESS_DESCRIPTION
  const outputStructure = meta?.outputStructure ?? DEFAULT_OPENAPI_OUTPUT_STRUCTURE

  if (outputStructure === 'compact') {
    const iteratorDetails = getAsyncIteratorObjectSchemasDetails(def.outputSchemas)

    if (iteratorDetails) {
      operation.responses ??= {}
      operation.responses[toResponseStatusKey(status)] = {
        description,
        content: toAsyncIteratorObjectContent(
          ctx,
          'output',
          ctx.convertSchemas(iteratorDetails.yieldSchemas, 'output'),
          ctx.convertSchemas(iteratorDetails.returnSchemas, 'output'),
        ),
      }

      return
    }
  }

  const [schema] = ctx.convertSchemas(def.outputSchemas, 'output')

  if (isUnconstrainedSchema(schema) || outputStructure === 'compact') {
    operation.responses ??= {}
    operation.responses[toResponseStatusKey(status)] = {
      description,
      content: toBodyContent(ctx, 'output', schema),
    }
    return
  }

  for (const [responseStatus, parts] of extractDetailedResponseParts(schema, status)) {
    const responseObject: OpenAPIV3_2.ResponseObject = {
      description: parts.descriptions.length ? parts.descriptions.join(', ') : description,
    }

    if (parts.bodies.length) {
      responseObject.content = toBodyContent(
        ctx,
        'output',
        combineJsonSchemasWithComposition('anyOf', deduplicateJsonSchemas(parts.bodies)),
      )
    }

    if (parts.headers.length) {
      const entries = extractJsonObjectSchemaEntries(
        combineJsonSchemasWithComposition('anyOf', parts.headers),
      )
      entries?.forEach(([name, schema, optional]) => {
        responseObject.headers ??= {}
        responseObject.headers[name] = {
          required: optional ? undefined : true,
          schema: ctx.registry.toOpenAPISchema(schema, 'output'),
        }
      })
    }

    operation.responses ??= {}
    operation.responses[toResponseStatusKey(responseStatus)] = responseObject
  }
}

/**
 * Formats a numeric HTTP status as a Responses Object key.
 */
function toResponseStatusKey(status: number): `${1 | 2 | 3 | 4 | 5}${string}` {
  return String(status) as `${1 | 2 | 3 | 4 | 5}${string}`
}

/**
 * Flattens a detailed output schema (a union of `{ status?, headers?, body? }` objects)
 * into per-status response pieces.
 */
function extractDetailedResponseParts(
  schema: JsonSchema,
  defaultStatus: number,
): Map<number, { descriptions: string[]; bodies: JsonSchema[]; headers: JsonSchema[] }> {
  const partsByStatus = new Map<
    number,
    { descriptions: string[]; bodies: JsonSchema[]; headers: JsonSchema[] }
  >()

  for (const item of flattenJsonUnionSchema(schema)) {
    const entries = extractJsonObjectSchemaEntries(item)

    if (!entries) {
      throw new OpenAPIGeneratorError(
        `outputStructure is "detailed" but the output schema (or one of its union members) is not an object.\n` +
          `  Expected each member shaped like: { status?: number (< 400), headers?: object, body?: unknown }`,
      )
    }

    const [, statusSchema, statusOptional = true] =
      entries.find(([name]) => name === 'status') ?? []
    const statuses =
      statusSchema === undefined
        ? new Map<number, string | undefined>()
        : extractDetailedStatuses(statusSchema)

    if (!statuses) {
      throw new OpenAPIGeneratorError(
        `invalid "status" field in the detailed output schema.\n` +
          `  Expected: literal integers below 400 (const, enum, or a union of them)\n` +
          `  Received: ${stringifyJSON(statusSchema)}`,
      )
    }

    // an omitted status falls back to the success status at runtime
    if (statusOptional && !statuses.has(defaultStatus)) {
      statuses.set(defaultStatus, undefined)
    }

    const [, headersSchema, headersOptional = true] =
      entries.find(([name]) => name === 'headers') ?? []
    const bodySchema = entries.find(([name]) => name === 'body')?.[1]

    for (const [status, description] of statuses) {
      let parts = partsByStatus.get(status)
      if (!parts) {
        parts = { descriptions: [], bodies: [], headers: [] }
        partsByStatus.set(status, parts)
      }

      if (description !== undefined) {
        parts.descriptions.push(description)
      }

      if (headersSchema !== undefined) {
        parts.headers.push(headersSchema)
      }

      // a member that may send no headers sends none of those of its status that others require
      if (headersOptional) {
        parts.headers.push({ type: 'object' })
      }

      if (bodySchema !== undefined) {
        parts.bodies.push(bodySchema)
      }
    }
  }

  return partsByStatus
}

/**
 * Collects every status a detailed output `status` schema allows, mapped to its description.
 * Accepts `const`, `enum` (how Effect, arktype, and valibot `picklist` emit literals), or a union of them.
 * Returns `undefined` when any member is not a literal integer below 400.
 */
function extractDetailedStatuses(schema: JsonSchema): Map<number, string | undefined> | undefined {
  const statuses = new Map<number, string | undefined>()

  for (const member of flattenJsonUnionSchema(schema)) {
    if (typeof member !== 'object') {
      return undefined
    }

    const values = member.const !== undefined ? [member.const] : member.enum

    if (!values?.length) {
      return undefined
    }

    for (const value of values) {
      if (!Number.isInteger(value) || value >= 400) {
        return undefined
      }

      if (!statuses.has(value)) {
        statuses.set(value, member.description)
      }
    }
  }

  return statuses.size ? statuses : undefined
}

export function buildErrorResponse(
  ctx: OpenAPIOperationContext,
  operation: OpenAPIV3_2.OperationObject,
  def: AnyProcedureContract['~orpc'],
): void {
  const definitionsByStatus = new Map<number, OpenAPIErrorBodyDefinition[]>()

  for (const code of Object.keys(def.errorMap)) {
    const config = def.errorMap[code]
    if (!config) {
      continue
    }

    const status = getOwn(ctx.errorStatuses, code) ?? DEFAULT_ERROR_STATUS
    const [dataJsonSchema, dataOptional] = ctx.convertSchemas(
      config.data !== undefined ? [config.data] : undefined,
      'output',
    )

    let definitions = definitionsByStatus.get(status)
    if (!definitions) {
      definitions = []
      definitionsByStatus.set(status, definitions)
    }

    definitions.push({ code, dataJsonSchema, dataOptional, defaultMessage: config.message })
  }

  if (!definitionsByStatus.size) {
    return
  }

  const undefinedErrorSchema = ctx.registry.register('UndefinedError', {
    title: 'UndefinedError',
    type: 'object',
    properties: {
      defined: { const: false },
      code: { type: 'string' },
      message: { type: 'string' },
      data: {},
    },
    required: ['defined', 'code', 'message'],
  })

  for (const [status, definitions] of definitionsByStatus.entries()) {
    const descriptions = definitions
      .map(({ defaultMessage }) => defaultMessage)
      .filter((m) => m !== undefined)
    const definedErrors = definitions.map((def) => ({
      ...def,
      dataJsonSchema: ctx.registry.hoistDefs(def.dataJsonSchema, 'output'),
    }))

    // lazy, so per-code error components are only registered when the default schema is actually used
    const defaultSchema = (): JsonSchema =>
      combineJsonSchemasWithComposition('oneOf', [
        ...definedErrors.map(({ code, dataJsonSchema, dataOptional }) => {
          return ctx.registry.register(toErrorComponentName(code), {
            title: code,
            ...combineJsonObjectSchemaEntries([
              ['defined', { const: true }, false],
              ['code', { const: code }, false],
              // avoid using the defaultMessage here to improve component reusability
              ['message', { type: 'string' }, false],
              ['data', dataJsonSchema, dataOptional],
            ]),
          })
        }),
        undefinedErrorSchema,
      ])

    const responseSchema =
      ctx.errorResponseBodySchema === undefined
        ? defaultSchema()
        : value(ctx.errorResponseBodySchema, definedErrors, status, defaultSchema)

    const responseObject: OpenAPIV3_2.ResponseObject = {
      description: descriptions.length ? descriptions.join(', ') : status.toString(),
    }

    if (responseSchema !== undefined && responseSchema !== null) {
      responseObject.content = {
        [ctx.errorResponseContentType]: {
          schema: ctx.registry.toOpenAPISchema(responseSchema, 'output'),
        },
      }
    }

    operation.responses ??= {}
    operation.responses[toResponseStatusKey(status)] = responseObject
  }
}

/**
 * Converts an error code into a component name, e.g. `BAD_REQUEST` -> `BadRequest`.
 */
function toErrorComponentName(code: string): string {
  const name = code
    .split(/[^a-z0-9]+/i)
    .filter(Boolean)
    .map((part) => {
      const rest = part.slice(1)
      return (
        part.charAt(0).toUpperCase() + (rest === rest.toUpperCase() ? rest.toLowerCase() : rest)
      )
    })
    .join('')

  return name || 'Error'
}

function toAsyncIteratorObjectContent(
  ctx: OpenAPIOperationContext,
  direction: JsonSchemaConverterDirection,
  [yieldSchema, yieldOptional]: [JsonSchema, optional: boolean],
  [returnSchema, returnOptional]: [JsonSchema, optional: boolean],
): Record<string, OpenAPIV3_2.MediaTypeObject> {
  // older versions have no `itemSchema`, so `schema` describes an event there, with its data parsed,
  // since OpenAPI 3.0 cannot describe the JSON a string holds
  const hasItemSchema = ctx.version.startsWith('3.2.')

  const toEventSchema = (event: string, data: JsonSchema, optional: boolean) =>
    combineJsonObjectSchemaEntries([
      ['event', { const: event }, false],
      ['data', hasItemSchema ? toJsonStringSchema(data) : data, optional],
      ['id', { type: 'string' }, true],
      ['retry', { type: 'integer' }, true],
    ])

  const schema = ctx.registry.toOpenAPISchema(
    combineJsonSchemasWithComposition('oneOf', [
      toEventSchema('message', yieldSchema, yieldOptional),
      toEventSchema('close', returnSchema, returnOptional),
      toEventSchema('error', {}, true),
    ]),
    direction,
  )

  return {
    'text/event-stream': hasItemSchema ? { itemSchema: schema } : { schema },
  }
}

/**
 * The schema of a string holding a value of `schema` as JSON.
 */
function toJsonStringSchema(schema: JsonSchema): JsonSchema {
  const { $defs, ...contentSchema } = ensureJsonSchemaObject(schema)
  return { type: 'string', contentMediaType: 'application/json', contentSchema, $defs }
}

function toBodyContent(
  ctx: OpenAPIOperationContext,
  direction: JsonSchemaConverterDirection,
  schema: JsonSchema,
): Record<string, OpenAPIV3_2.MediaTypeObject> {
  const fileSchemasByMediaType = new Map<string, JsonSchema[]>()

  const rest = flattenJsonUnionSchema(schema).filter((s) => {
    const resolved = resolveJsonSchemaRootLocalRef(s)
    if (!isJsonFileSchema(resolved)) {
      return !isUnconstrainedSchema(s)
    }

    const contentMediaType = resolved.contentMediaType ?? '*/*'
    const schemas = fileSchemasByMediaType.get(contentMediaType)
    if (schemas) {
      schemas.push(s)
    } else {
      fileSchemasByMediaType.set(contentMediaType, [s])
    }

    return false
  })

  const content: Record<string, OpenAPIV3_2.MediaTypeObject> = {}

  if (rest.length > 0) {
    const restSchema = fileSchemasByMediaType.size
      ? combineJsonSchemasWithComposition('anyOf', rest)
      : schema
    // a value holding no file is sent as JSON, also when its schema has optional files
    const contentTypes = !containsJsonFileSchema(restSchema)
      ? ['application/json']
      : mayHoldNoFiles(restSchema)
        ? ['multipart/form-data', 'application/json']
        : ['multipart/form-data']

    for (const contentType of contentTypes) {
      const fileSchemas = fileSchemasByMediaType.get(contentType)
      fileSchemasByMediaType.delete(contentType)

      content[contentType] = {
        schema: ctx.registry.toOpenAPISchema(
          combineJsonSchemasWithComposition('anyOf', [restSchema, ...(fileSchemas ?? [])]),
          direction,
        ),
      }
    }
  }

  for (const [contentType, schemas] of fileSchemasByMediaType.entries()) {
    content[contentType] = {
      schema: ctx.registry.toOpenAPISchema(
        combineJsonSchemasWithComposition('anyOf', schemas),
        direction,
      ),
    }
  }

  return content
}

/**
 * Whether a value of the schema may hold no file, like one whose files are optional: a value is
 * sent as `multipart/form-data` only when it holds a file, which a required key or one of the
 * first `minItems` items of an array (`[Blob]`) may always hold.
 */
function mayHoldNoFiles(
  root: JsonSchema,
  schema: JsonSchema = root,
  visiting: Set<object> = new Set(),
): boolean {
  if (typeof schema === 'boolean' || visiting.has(schema)) {
    return true
  }

  if (isJsonFileSchema(schema)) {
    return false
  }

  visiting.add(schema)

  try {
    const target =
      typeof schema.$ref === 'string' ? resolveJsonSchemaLocalPointer(root, schema.$ref) : undefined
    const holdsNoFiles = (s: JsonSchema) => mayHoldNoFiles(root, s, visiting)
    const minItems = schema.minItems ?? 0

    return (
      (target === undefined || holdsNoFiles(target)) &&
      (schema.anyOf === undefined || schema.anyOf.some(holdsNoFiles)) &&
      (schema.oneOf === undefined || schema.oneOf.some(holdsNoFiles)) &&
      (schema.allOf === undefined || schema.allOf.every(holdsNoFiles)) &&
      (schema.prefixItems ?? []).slice(0, minItems).every(holdsNoFiles) &&
      (schema.items === undefined ||
        minItems <= (schema.prefixItems?.length ?? 0) ||
        holdsNoFiles(schema.items)) &&
      (schema.required ?? []).every((name) => {
        const property = schema.properties?.[name]
        return property === undefined || holdsNoFiles(property)
      })
    )
  } finally {
    visiting.delete(schema)
  }
}

function isPrimitive(schema: JsonSchema): boolean {
  return isJsonPrimitiveSchema(resolveJsonSchemaRootLocalRef(schema))
}

function isNull(schema: JsonSchema): boolean {
  return ensureJsonSchemaObject(resolveJsonSchemaRootLocalRef(schema)).type === 'null'
}

function isPrimitiveArray(schema: JsonSchema): boolean {
  const resolved = resolveJsonSchemaRootLocalRef(schema)

  if (!isJsonArraySchema(resolved)) {
    return false
  }

  const { $defs } = ensureJsonSchemaObject(schema)
  const items = [...(resolved.prefixItems ?? []), resolved.items ?? true]

  return items.every(
    (item) =>
      // a tuple has no other items
      item === false ||
      flattenJsonUnionSchema({ ...ensureJsonSchemaObject(item), $defs }).every(isPrimitive),
  )
}
