import type { AnyORPCError } from '@orpc/client'
import { COMMON_ERROR_STATUSES } from '@orpc/client'
import type { AnyProcedure, AnyRouter, Context } from '@orpc/server'
import { DEFAULT_ERROR_STATUS, DEFAULT_SUCCESS_STATUS } from '@orpc/server'
import type {
  ResolvedStandardHandlerHandleOptions,
  StandardHandlerCodec,
  StandardHandlerCodecResolvedProcedure,
} from '@orpc/server/standard'
import type { Promisable, Public } from '@orpc/shared'
import {
  getOwn,
  isPlainObject,
  isNonPrimitive,
  NullProtoObj,
  parseEmptyableJSON,
  stringifyJSON,
} from '@orpc/shared'
import type { StandardLazyRequest, StandardResponse } from '@standard-server/core'
import { parseStandardUrl } from '@standard-server/core'

import { DEFAULT_OPENAPI_INPUT_STRUCTURE, DEFAULT_OPENAPI_OUTPUT_STRUCTURE } from '../../constants'
import type { OpenAPIMeta } from '../../meta'
import { getOpenAPIMeta } from '../../meta'
import { OpenAPISerializer } from '../../openapi-serializer'
import { isBodylessMethod } from '../../utils'
import type { OpenAPIMatcherOptions } from './openapi-matcher'
import { OpenAPIMatcher } from './openapi-matcher'
import { serializeHeaders } from './utils'

export interface OpenAPIHandlerCodecCoreOptions<_T extends Context> {
  /**
   * Override the default OpenAPI serializer.
   */
  serializer?: Public<OpenAPISerializer> | undefined

  /**
   * Mapping ORPCError Code -> HTTP Status Code
   * The status code should be in the `4xx` or `5xx` range (must be greater than or equal to `400`).
   * Codes missing from it fall back to `DEFAULT_ERROR_STATUS` (400).
   *
   * @default COMMON_ERROR_STATUSES
   */
  errorStatuses?: Record<string, number> | undefined

  /**
   * Customize how an ORPC error is serialized into a response body.
   * Use this if your API needs a different error output structure.
   *
   * @remarks
   * - Return `error.toJSON()` to keep the default body, or `undefined` to send an empty body
   *
   * @default ((e) => e.toJSON())
   */
  errorResponseBodyEncoder?: ((error: AnyORPCError) => unknown) | undefined

  /**
   * The `content-type` of error responses, e.g. `application/problem+json` for RFC 9457 Problem Details.
   *
   * @default 'application/json'
   */
  errorResponseContentType?: string | undefined
}

export class OpenAPIHandlerCodecCore<T extends Context> {
  private readonly serializer: Public<OpenAPISerializer>
  private readonly errorStatuses: Exclude<OpenAPIHandlerCodecOptions<T>['errorStatuses'], undefined>
  private readonly errorResponseBodyEncoder: Exclude<
    OpenAPIHandlerCodecOptions<T>['errorResponseBodyEncoder'],
    undefined
  >
  private readonly errorResponseContentType: OpenAPIHandlerCodecOptions<T>['errorResponseContentType']

  constructor(options: OpenAPIHandlerCodecCoreOptions<T> = {}) {
    this.serializer = options.serializer ?? new OpenAPISerializer()
    this.errorStatuses = options.errorStatuses ?? COMMON_ERROR_STATUSES
    this.errorResponseBodyEncoder = options.errorResponseBodyEncoder ?? ((e) => e.toJSON())
    this.errorResponseContentType = options.errorResponseContentType
  }

  async decodeInput(
    matched: { procedure: AnyProcedure; params?: Record<string, string> | undefined },
    request: StandardLazyRequest,
  ): Promise<unknown> {
    const meta = getOpenAPIMeta(matched.procedure)
    const inputStructure = meta?.inputStructure ?? DEFAULT_OPENAPI_INPUT_STRUCTURE
    const params = this.deserializeParams(matched.params, meta?.paramsStyles)

    if (inputStructure === 'compact') {
      const data = isBodylessMethod(request.method)
        ? this.deserializeQuery(request.url, meta?.queryStyles)
        : this.serializer.deserialize(await request.resolveBody(meta?.requestBodyHint))

      if (data === undefined) {
        return params
      }

      if (!params || Object.keys(params).length < 1) {
        return data
      }

      // Non-object data (primitive, array, Blob, ReadableStream, ...) cannot be merged with params.
      // Prefer params to stay consistent with the OpenAPI generator, which only describes path params here.
      if (!isPlainObject(data)) {
        return params
      }

      return {
        ...data,
        ...params,
      }
    }

    return {
      params,
      query: this.deserializeQuery(request.url, meta?.queryStyles),
      headers: request.headers,
      body: this.serializer.deserialize(await request.resolveBody(meta?.requestBodyHint)),
    }
  }

  /**
   * @throws {TypeError} If `outputStructure` is "detailed" and the output doesn't match the expected structure.
   */
  encodeOutput(
    output: unknown,
    procedure: AnyProcedure,
    path: string[],
  ): Promisable<StandardResponse> {
    const meta = getOpenAPIMeta(procedure)
    const successStatus = meta?.successStatus ?? DEFAULT_SUCCESS_STATUS
    const outputStructure = meta?.outputStructure ?? DEFAULT_OPENAPI_OUTPUT_STRUCTURE

    if (outputStructure === 'compact') {
      return {
        status: successStatus,
        headers: {},
        body: this.serializer.serialize(output),
      }
    }

    if (!isValidDetailedOutput(output)) {
      throw new TypeError(`
        Invalid "detailed" output structure returned by procedure (${path.join('.')}):
        • Expected an object with optional properties:
          - status (number <400)
          - headers (object)
          - body (any)
        • No extra keys allowed.

        Actual value:
          ${stringifyJSON(output)}
      `)
    }

    return {
      status: output.status ?? successStatus,
      headers:
        output.headers !== undefined ? serializeHeaders(output.headers, this.serializer) : {},
      body: this.serializer.serialize(output.body),
    }
  }

  encodeError(error: AnyORPCError): Promisable<StandardResponse> {
    const status = getOwn(this.errorStatuses, error.code) ?? DEFAULT_ERROR_STATUS

    return {
      status,
      headers:
        this.errorResponseContentType !== undefined
          ? { 'content-type': this.errorResponseContentType }
          : {},
      body: this.serializer.serialize(this.errorResponseBodyEncoder(error)),
    }
  }

  private deserializeQuery(
    url: StandardLazyRequest['url'],
    styles: OpenAPIMeta['queryStyles'],
  ): unknown {
    const [, search] = parseStandardUrl(url)
    const searchParams = new URLSearchParams(search)
    const parsed = this.serializer.deserialize(searchParams)

    if (!styles || !isPlainObject(parsed)) {
      return parsed
    }

    Object.entries(styles).forEach(([key, hint]) => {
      if (hint === undefined) {
        return
      }

      const values = searchParams.getAll(key)
      let parsedValue: unknown

      if (hint === 'primitive') {
        parsedValue = values.at(-1)
      } else if (hint === 'array') {
        // Bracket notation (`status[]=failed`, `status[0]=failed`) has already been decoded into
        // `parsed[key]` above, so only fall back to `values` (`['a']` or `[]` when absent) when the
        // decoded value is not already an array or bracketed object.
        if (
          Array.isArray(parsed[key]) ||
          isPlainObject(parsed[key]) ||
          (values.length === 0 && Object.hasOwn(parsed, key))
        ) {
          return
        }

        parsedValue = values
      } else if (hint === 'comma-delimited-array') {
        parsedValue = decodeDelimitedArray(values.at(-1), ',')
      } else if (hint === 'comma-delimited-object') {
        parsedValue = decodeDelimitedObject(values.at(-1), ',')
      } else if (hint === 'space-delimited-array') {
        parsedValue = decodeDelimitedArray(values.at(-1), ' ')
      } else if (hint === 'space-delimited-object') {
        parsedValue = decodeDelimitedObject(values.at(-1), ' ')
      } else if (hint === 'pipe-delimited-array') {
        parsedValue = decodeDelimitedArray(values.at(-1), '|')
      } else if (hint === 'pipe-delimited-object') {
        parsedValue = decodeDelimitedObject(values.at(-1), '|')
      } else {
        const _expect: 'json' = hint

        const last = values.at(-1)

        try {
          parsedValue = parseEmptyableJSON(last)
        } catch {
          parsedValue = last
        }
      }

      parsed[key] = this.serializer.deserialize(parsedValue)
    })

    return parsed
  }

  private deserializeParams(
    params: Record<string, string> | undefined,
    styles: OpenAPIMeta['paramsStyles'],
  ): Record<string, unknown> | undefined {
    if (!params || !styles) {
      return params
    }

    const parsed: Record<string, unknown> = { ...params }

    Object.entries(styles).forEach(([key, hint]) => {
      const value = getOwn(params, key)

      if (hint === undefined || hint === 'primitive' || value === undefined) {
        return
      }

      if (hint === 'comma-delimited-array') {
        parsed[key] = decodeDelimitedArray(value, ',')
      } else {
        const _expect: 'comma-delimited-object' = hint

        parsed[key] = decodeDelimitedObject(value, ',')
      }
    })

    return parsed
  }
}

export interface OpenAPIHandlerCodecOptions<T extends Context>
  extends OpenAPIHandlerCodecCoreOptions<T>, OpenAPIMatcherOptions {}

export class OpenAPIHandlerCodec<T extends Context>
  extends OpenAPIHandlerCodecCore<T>
  implements StandardHandlerCodec<T>
{
  private readonly matcher: OpenAPIMatcher

  constructor(router: AnyRouter, options: OpenAPIHandlerCodecOptions<T> = {}) {
    super(options)
    this.matcher = new OpenAPIMatcher(router, options)
  }

  async resolveProcedure(
    request: StandardLazyRequest,
    options: ResolvedStandardHandlerHandleOptions<T>,
  ): Promise<StandardHandlerCodecResolvedProcedure | undefined> {
    const [pathname] = parseStandardUrl(request.url)

    const matched = await this.matcher.match(request.method, pathname, options.prefix)

    if (!matched) {
      return undefined
    }

    return {
      procedure: matched.procedure,
      path: matched.path,
      decodeInput: () => this.decodeInput(matched, request),
    }
  }
}

function isValidDetailedOutput(
  output: unknown,
): output is { status?: number; body?: unknown; headers?: object } {
  if (!isNonPrimitive(output)) {
    return false
  }

  if (Object.keys(output).some((key) => key !== 'status' && key !== 'headers' && key !== 'body')) {
    return false
  }

  if (
    output.status !== undefined &&
    (typeof output.status !== 'number' || !Number.isInteger(output.status) || output.status > 399)
  ) {
    return false
  }

  if (output.headers !== undefined && !isNonPrimitive(output.headers)) {
    return false
  }

  return true
}

function decodeDelimitedArray(value: string | undefined, delimiter: string): string[] {
  if (value === undefined || value === '') {
    return []
  }

  return value.split(delimiter)
}

function decodeDelimitedObject(
  value: string | undefined,
  delimiter: string,
): Record<string, unknown> {
  const obj = new NullProtoObj() // Prevent Prototype Pollution with NullProtoObj

  if (value === undefined || value === '') {
    return obj
  }

  const parts = value.split(delimiter)

  for (let i = 0; i < parts.length; i += 2) {
    const key = parts[i]!
    obj[key] = parts[i + 1]
  }

  return obj
}
