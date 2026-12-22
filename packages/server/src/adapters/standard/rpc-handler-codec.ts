import type { AnyORPCError } from '@orpc/client'
import { COMMON_ERROR_STATUSES, RPCSerializer } from '@orpc/client'
import type { Promisable, Public, Value } from '@orpc/shared'
import { getOwn, parseEmptyableJSON, value } from '@orpc/shared'
import type { StandardLazyRequest, StandardResponse } from '@standard-server/core'
import { parseStandardUrl } from '@standard-server/core'

import { DEFAULT_ERROR_STATUS, DEFAULT_SUCCESS_STATUS } from '../../constants'
import type { Context } from '../../context'
import type { AnyProcedure } from '../../procedure'
import type { AnyRouter } from '../../router'
import type {
  ResolvedStandardHandlerHandleOptions,
  StandardHandlerCodec,
  StandardHandlerCodecResolvedProcedure,
} from '../standard/index'
import type { RPCMatcherOptions } from './rpc-matcher'
import { RPCMatcher } from './rpc-matcher'

export interface RPCHandlerCodecOptions<T extends Context> extends RPCMatcherOptions {
  /**
   * Override the default RPC serializer.
   */
  serializer?: Public<RPCSerializer> | undefined

  /**
   * Resolve HTTP status for encoded successful outputs.
   *
   * Value should be in the `2xx` range and must be less than `400`.
   *
   * @default DEFAULT_SUCCESS_STATUS (200)
   */
  outputStatus?:
    | Value<
        number,
        [
          output: unknown,
          procedure: AnyProcedure,
          path: string[],
          options: ResolvedStandardHandlerHandleOptions<T>,
        ]
      >
    | undefined

  /**
   * Mapping ORPCError Code -> HTTP Status Code
   * The status code should be in the `4xx` or `5xx` range (must be greater than or equal to `400`).
   * Codes missing from it fall back to `DEFAULT_ERROR_STATUS` (400).
   *
   * @default COMMON_ERROR_STATUSES
   */
  errorStatuses?: Record<string, number> | undefined
}

export class RPCHandlerCodec<T extends Context> implements StandardHandlerCodec<T> {
  private readonly matcher: RPCMatcher
  private readonly serializer: Public<RPCSerializer>
  private readonly errorStatuses: Exclude<RPCHandlerCodecOptions<T>['errorStatuses'], undefined>
  private readonly outputStatus: Exclude<RPCHandlerCodecOptions<T>['outputStatus'], undefined>

  constructor(router: AnyRouter, options: RPCHandlerCodecOptions<T> = {}) {
    this.matcher = new RPCMatcher(router, options)
    this.serializer = options.serializer ?? new RPCSerializer()
    this.errorStatuses = options.errorStatuses ?? COMMON_ERROR_STATUSES
    this.outputStatus = options.outputStatus ?? DEFAULT_SUCCESS_STATUS
  }

  async resolveProcedure(
    request: StandardLazyRequest,
    options: ResolvedStandardHandlerHandleOptions<T>,
  ): Promise<StandardHandlerCodecResolvedProcedure | undefined> {
    const [pathname, query] = parseStandardUrl(request.url)

    const matched = await this.matcher.match(request.method, pathname, options.prefix)
    if (!matched) {
      return undefined
    }

    return {
      procedure: matched.procedure,
      path: matched.path,
      decodeInput: async () => {
        if (request.method === 'GET') {
          const dataString = getLastDataParam(query)
          return this.serializer.deserialize(parseEmptyableJSON(dataString))
        }

        const body = await request.resolveBody()
        return this.serializer.deserialize(body)
      },
    }
  }

  encodeOutput(
    output: unknown,
    procedure: AnyProcedure,
    path: string[],
    options: ResolvedStandardHandlerHandleOptions<T>,
  ): Promisable<StandardResponse> {
    return {
      headers: {},
      status: value(this.outputStatus, output, procedure, path, options),
      body: this.serializer.serialize(output),
    }
  }

  encodeError(
    error: AnyORPCError,
    _procedure: AnyProcedure,
    _path: string[],
    _options: ResolvedStandardHandlerHandleOptions<T>,
  ): Promisable<StandardResponse> {
    const status = getOwn(this.errorStatuses, error.code) ?? DEFAULT_ERROR_STATUS

    return {
      headers: {},
      status,
      body: this.serializer.serialize(error.toJSON()),
    }
  }
}

/**
 * Same result as `new URLSearchParams(query).getAll('data').at(-1)`,
 * without the full parse for the `?data=...` query the RPC link sends.
 */
function getLastDataParam(query: string | undefined): string | undefined {
  if (query?.startsWith('?data=') && !query.includes('&')) {
    try {
      // oxlint-disable-next-line no-restricted-globals -- a throw falls through to URLSearchParams
      return decodeURIComponent(query.slice('?data='.length).replaceAll('+', ' '))
    } catch {
      // malformed percent-encoding, which URLSearchParams tolerates
    }
  }

  return new URLSearchParams(query).getAll('data').at(-1)
}
