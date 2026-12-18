import { Readable } from 'node:stream'

import type { ArgumentsHost, CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common'
import * as NestCommon from '@nestjs/common'
import {
  applyDecorators,
  Catch,
  Delete,
  Get,
  Head,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  IntrinsicException,
  Logger,
  Optional,
  Options,
  Patch,
  Post,
  Put,
  StreamableFile,
  UseInterceptors,
} from '@nestjs/common'
import { BaseExceptionFilter, HttpAdapterHost } from '@nestjs/core'
import type { NodeRequest, NodeResponse } from '@nestjs/platform-node'
import type { AnyProcedureContract, RouterContract } from '@orpc/contract'
import { getPathMeta, ProcedureContract } from '@orpc/contract'
import { DEFAULT_OPENAPI_METHOD, getDynamicPathParams, getOpenAPIMeta } from '@orpc/openapi'
import { OpenAPIHandlerCodecCore } from '@orpc/openapi/standard'
import type { AnyProcedure, Context, ContractedRouter, DefaultInitialContext } from '@orpc/server'
import {
  COMMON_ERROR_STATUSES,
  DEFAULT_SUCCESS_STATUS,
  getRouter,
  ORPCError,
  Procedure,
  unlazy,
} from '@orpc/server'
import type {
  ResolvedStandardHandlerHandleOptions,
  StandardHandlerCodec,
  StandardHandlerCodecResolvedProcedure,
} from '@orpc/server/standard'
import { StandardHandler } from '@orpc/server/standard'
import type { AnyFunction, Promisable } from '@orpc/shared'
import {
  isAsyncIteratorObject,
  isNonPrimitive,
  listenAbort,
  mergeHttpPath,
  NullProtoObj,
  stringifyJSON,
  toArray,
  value,
} from '@orpc/shared'
import type {
  StandardBodyHint,
  StandardHeaders,
  StandardLazyRequest,
  StandardResponse,
} from '@standard-server/core'
import {
  flattenStandardHeader,
  generateContentDisposition,
  getRequiredStandardBodyHint,
} from '@standard-server/core'
import { toEventStream, toStandardLazyRequest } from '@standard-server/node'
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express'
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { Observable } from 'rxjs'
import { mergeMap } from 'rxjs'

import { ORPC_MODULE_CONFIG_SYMBOL } from './constants'
import type { NestStandardLazyRequest, ORPCModuleConfig } from './module'

// Namespace access so NestJS < 11.2 (no QueryMethod export) loads without a SyntaxError
const QueryMethod = NestCommon.QueryMethod as typeof NestCommon.QueryMethod | undefined

const MethodDecoratorMap = {
  HEAD: Head,
  GET: Get,
  POST: Post,
  PUT: Put,
  PATCH: Patch,
  DELETE: Delete,
  OPTIONS: Options,
}

// Nest appends to these keys across decorators, while any other metadata is replaced
const ACCUMULATED_METADATA_KEYS = new Set([
  '__guards__',
  '__interceptors__',
  '__pipes__',
  '__exceptionFilters__',
  '__headers__',
])

/**
 * Decorator that implements an oRPC contract (procedure or router contract)
 * on a NestJS controller method. It registers the corresponding NestJS routes
 * and handles request decoding and response encoding for you.
 *
 * @remarks
 * **Note**: Every procedure contract must define an `openapi.path` meta;
 * use `populateRouterContractOpenAPIPaths` from `@orpc/openapi` to fill in missing paths.
 * **Note**: The HTTP `QUERY` method requires NestJS v11.2+ (`QueryMethod`). Older NestJS versions throw; use `GET` instead.
 *
 * @see {@link https://orpc.dev/docs/integrations/nest#implement-your-contract | Implement oRPC contract with NestJS - Implement Your Contract}
 */
export function Implement<T extends RouterContract>(
  contract: T,
  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters
): <U extends Promisable<ContractedRouter<T, DefaultInitialContext>>>(
  target: Record<PropertyKey, any>,
  propertyKey: string,
  descriptor: TypedPropertyDescriptor<(...args: any[]) => U>,
) => void {
  if (contract instanceof ProcedureContract) {
    return (target, propertyKey, descriptor) => {
      applyDecorators(toNestRouteDecorator(contract), UseInterceptors(ImplementInterceptor))(
        target,
        propertyKey,
        descriptor,
      )
    }
  }

  return (target, propertyKey, descriptor) => {
    // applied at the decorated method level so interceptor order follows decorator order,
    // and synthesized methods inherit the full ordered list through the prototype chain
    UseInterceptors(ImplementInterceptor)(target, propertyKey, descriptor)

    implementRouterContract(contract, target, propertyKey, descriptor)
  }
}

/**
 * Returns the NestJS route path `@Implement` registers for a procedure contract,
 * including its `openapi.prefix`, e.g. `/files/{+path}` becomes `/files/*`.
 *
 * @remarks
 * **Note**: Controller prefixes, the global prefix and versioning are not included.
 *
 * @see {@link https://orpc.dev/docs/integrations/nest#route-path | Implement oRPC contract with NestJS - Route Path}
 */
export function toNestPath(contract: AnyProcedureContract): `/${string}` {
  const path = toNestDecoratorPath(contract)

  // NestJS strips one trailing slash from non-root paths when registering routes
  return path !== '/' && path.endsWith('/') ? (path.slice(0, -1) as `/${string}`) : path
}

function toNestDecoratorPath(contract: AnyProcedureContract): `/${string}` {
  const meta = getOpenAPIMeta(contract)

  if (meta?.path === undefined) {
    throw new TypeError(`
      NestJS routing requires contract to have a 'openapi.path' meta.
      Please define one using '.meta(openapi({ path: '/example' }))'.
      Or use "populateRouterContractOpenAPIPaths" from "@orpc/openapi" utility to automatically fill in any missing paths.
    `)
  }

  return toNestPattern(meta.prefix ? mergeHttpPath(meta.prefix, meta.path) : meta.path)
}

function toNestRouteDecorator(contract: AnyProcedureContract): MethodDecorator {
  const meta = getOpenAPIMeta(contract)
  const path = toNestDecoratorPath(contract)
  const method = meta?.method ?? DEFAULT_OPENAPI_METHOD
  const successStatus = meta?.successStatus ?? DEFAULT_SUCCESS_STATUS

  if (method === 'QUERY') {
    if (!QueryMethod) {
      throw new TypeError(`
        @Implement decorator does not support the 'QUERY' HTTP method because the installed version of NestJS does not support it.
        The 'QUERY' HTTP method requires NestJS v11.2 or later. Alternatively, use 'GET' method.
      `)
    }

    return applyDecorators(QueryMethod(path), HttpCode(successStatus))
  }

  return applyDecorators(MethodDecoratorMap[method](path), HttpCode(successStatus))
}

function implementRouterContract(
  contract: RouterContract,
  target: Record<PropertyKey, any>,
  propertyKey: string,
  descriptor: TypedPropertyDescriptor<(...args: any[]) => any>,
): void {
  const originalMethod = descriptor.value!

  for (const [key, childContract] of Object.entries(contract)) {
    if (!isNonPrimitive(childContract)) {
      continue
    }

    let methodName = `${propertyKey}_${key}`

    let i = 0
    while (methodName in target) {
      methodName = `${propertyKey}_${key}_${i++}`
    }

    target[methodName] = async function (...args: any[]) {
      const router = await target[propertyKey].apply(this, args)
      return getRouter(router, [key])
    }

    const childDescriptor = Object.getOwnPropertyDescriptor(target, methodName)!

    queueMicrotask(() => {
      inheritFunctionMetadata(childDescriptor.value, originalMethod, target[propertyKey])

      for (const p of Reflect.getOwnMetadataKeys(target, propertyKey)) {
        Reflect.defineMetadata(
          p,
          Reflect.getOwnMetadata(p, target, propertyKey),
          target,
          methodName,
        )
      }

      for (const p of Reflect.getOwnMetadataKeys(target.constructor, propertyKey)) {
        Reflect.defineMetadata(
          p,
          Reflect.getOwnMetadata(p, target.constructor, propertyKey),
          target.constructor,
          methodName,
        )
      }
    })

    if (childContract instanceof ProcedureContract) {
      const routeDecorator = toNestRouteDecorator(childContract)

      // applied after the deferred metadata copies so route metadata cannot be overridden
      queueMicrotask(() => {
        routeDecorator(target, methodName, childDescriptor)
      })
    } else {
      implementRouterContract(childContract as RouterContract, target, methodName, childDescriptor)
    }
  }
}

function inheritFunctionMetadata(
  method: AnyFunction,
  originalMethod: AnyFunction,
  finalMethod: AnyFunction,
): void {
  Object.setPrototypeOf(method, finalMethod)

  if (finalMethod === originalMethod) {
    return
  }

  // a replacement that does not copy metadata leaves it only on the original function
  for (const key of Reflect.getMetadataKeys(originalMethod)) {
    const originalValue = Reflect.getMetadata(key, originalMethod)

    if (!Reflect.hasMetadata(key, finalMethod)) {
      Reflect.defineMetadata(key, originalValue, method)
    } else if (ACCUMULATED_METADATA_KEYS.has(key)) {
      const originalItems: unknown[] = toArray(originalValue)
      const finalItems: unknown[] = toArray(Reflect.getMetadata(key, finalMethod))
      Reflect.defineMetadata(
        key,
        [...originalItems.filter((item) => !finalItems.includes(item)), ...finalItems],
        method,
      )
    }
  }
}

@Injectable()
export class ImplementInterceptor implements NestInterceptor {
  private readonly config: ORPCModuleConfig
  private readonly codec: NestHandlerCodec<DefaultInitialContext>
  private readonly handler: StandardHandler<DefaultInitialContext>
  private readonly toNestStandardLazyRequest: Exclude<
    ORPCModuleConfig['toNestStandardLazyRequest'],
    undefined
  >
  private readonly httpAdapterHost: HttpAdapterHost

  constructor(
    @Inject(ORPC_MODULE_CONFIG_SYMBOL) @Optional() config: ORPCModuleConfig | undefined,
    @Inject(HttpAdapterHost) httpAdapterHost: HttpAdapterHost,
  ) {
    // @Optional() does not allow set default value so we need to do it here
    this.config = config ?? ({} as ORPCModuleConfig)
    this.httpAdapterHost = httpAdapterHost

    this.codec = new NestHandlerCodec(this.config)
    this.handler = new StandardHandler(this.codec, this.config)
    this.toNestStandardLazyRequest =
      this.config.toNestStandardLazyRequest ??
      ((
        req: ExpressRequest | FastifyRequest | NodeRequest,
        res: ExpressResponse | FastifyReply | NodeResponse,
      ) => {
        const standardRequest: NestStandardLazyRequest = toStandardLazyRequest(
          'raw' in req ? req.raw : req,
          'raw' in res ? res.raw : res,
        )

        // if body already parsed by NestJS
        if (req.body !== undefined) {
          standardRequest.resolveBody = () => Promise.resolve(req.body)
        }

        standardRequest.params = req.params as NestStandardLazyRequest['params']

        return standardRequest
      })
  }

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<any> {
    return next.handle().pipe(
      mergeMap(async (impl: unknown) => {
        const { default: procedure } = await unlazy(impl)

        if (!(procedure instanceof Procedure)) {
          throw new TypeError(`
            The return value of the @Implement controller handler must be a corresponding implemented router or procedure.
          `)
        }

        const req: ExpressRequest | FastifyRequest | NodeRequest = ctx.switchToHttp().getRequest()
        const res: ExpressResponse | FastifyReply | NodeResponse = ctx.switchToHttp().getResponse()

        const standardRequest = this.toNestStandardLazyRequest(req, res)

        const context = await value(this.config.context ?? ({} as DefaultInitialContext), ctx)

        const result = await this.handler.handle(standardRequest, {
          context: this.codec.withMatch(context, { procedure, params: standardRequest.params }),
        })

        if (!result.matched) {
          throw new TypeError(
            'oRPC NestJS handler returned an unmatched result, which should never happen. Please check your plugins/interceptors or report a bug.',
          )
        }

        const nestBody = prepareNestResponse(
          this.httpAdapterHost.httpAdapter,
          res,
          result.response,
          standardRequest.signal,
          this.config.toNestResponse,
        )

        if (nestBody instanceof ORPCHttpException) {
          throw nestBody
        }

        return nestBody
      }),
    )
  }
}

/**
 * The `HttpException` oRPC throws to let NestJS send an error response.
 * Exception filters can use it to tell oRPC error responses apart from other exceptions.
 *
 * @see {@link https://orpc.dev/docs/integrations/nest#error-handling | Implement oRPC contract with NestJS - Error Handling}
 */
export class ORPCHttpException extends HttpException {}

/**
 * Exception filter that sends exceptions thrown outside oRPC, like by guards, body parsing or unmatched routes,
 * as oRPC error responses, using the error options from `ORPCModule`.
 * Unknown exceptions are sent as `INTERNAL_SERVER_ERROR` and logged.
 *
 * @see {@link https://orpc.dev/docs/integrations/nest#exception-filter | Implement oRPC contract with NestJS - Exception Filter}
 */
@Catch()
@Injectable()
export class experimental_ORPCExceptionFilter extends BaseExceptionFilter {
  private static readonly errorLogger = new Logger('ExceptionsHandler')

  private readonly config: ORPCModuleConfig
  private readonly codec: OpenAPIHandlerCodecCore<DefaultInitialContext>

  constructor(@Inject(ORPC_MODULE_CONFIG_SYMBOL) @Optional() config?: ORPCModuleConfig) {
    super()
    this.config = config ?? ({} as ORPCModuleConfig)
    this.codec = new OpenAPIHandlerCodecCore(this.config)
  }

  override catch(exception: unknown, host: ArgumentsHost): void {
    // returning nothing leaves other transports, like microservices, to their own handler
    if (host.getType() !== 'http') {
      return
    }

    const httpAdapter = this.httpAdapterHost!.httpAdapter
    const res = host.switchToHttp().getResponse()

    if (exception instanceof ORPCHttpException || httpAdapter.isHeadersSent(res)) {
      super.catch(exception, host)
      return
    }

    let response: StandardResponse

    if (exception instanceof ORPCError) {
      response = this.codec.encodeError(exception)
    } else if (exception instanceof HttpException) {
      const body = exception.getResponse()
      // e.g. ValidationPipe sends its messages as an array
      const message =
        isNonPrimitive(body) && Array.isArray(body.message)
          ? body.message.join(', ')
          : exception.message
      response = this.encodeStatusError(exception.getStatus(), message, exception)
    } else if (this.isHttpError(exception)) {
      // e.g. Express body-parser errors, which NestJS < 12.3 does not map to HttpException
      const message = exception.expose === false ? undefined : exception.message
      response = this.encodeStatusError(exception.statusCode, message, exception)
    } else {
      if (!(exception instanceof IntrinsicException)) {
        experimental_ORPCExceptionFilter.errorLogger.error(exception)
      }

      response = this.codec.encodeError(
        new ORPCError('INTERNAL_SERVER_ERROR', { cause: exception }),
      )
    }

    const nestBody = prepareNestResponse(
      httpAdapter,
      res,
      response,
      undefined,
      this.config.toNestResponse,
    )

    if (nestBody instanceof ORPCHttpException) {
      super.catch(nestBody, host)
      return
    }

    httpAdapter.reply(res, nestBody, response.status)
  }

  private encodeStatusError(
    status: number,
    message: string | undefined,
    cause: unknown,
  ): StandardResponse {
    const errorStatuses = this.config.errorStatuses ?? COMMON_ERROR_STATUSES
    const code =
      Object.entries(errorStatuses).find(([, codeStatus]) => codeStatus === status)?.[0] ??
      HttpStatus[status] ??
      String(status)

    return { ...this.codec.encodeError(new ORPCError(code, { message, cause })), status }
  }
}

function prepareNestResponse(
  httpAdapter: HttpAdapterHost['httpAdapter'],
  res: unknown,
  response: StandardResponse,
  signal: AbortSignal | undefined,
  options: ORPCModuleConfig['toNestResponse'],
): unknown {
  const [nestBody, headers] = toNestHttpBody(response, signal, options)

  httpAdapter.status(res, response.status)

  for (const key of Object.keys(headers)) {
    toArray(headers[key]).forEach((value, index) => {
      if (index === 0) {
        httpAdapter.setHeader(res, key, value)
      } else {
        httpAdapter.appendHeader(res, key, value)
      }
    })
  }

  return nestBody
}

/**
 * Mirrors `toNodeHttpBody` from `@standard-server/node`, but returns a body NestJS can respond with.
 */
function toNestHttpBody(
  response: StandardResponse,
  signal: AbortSignal | undefined,
  options: ORPCModuleConfig['toNestResponse'],
): [body: unknown, headers: StandardHeaders] {
  const { status, body } = response
  const headers = { ...response.headers }

  if (body instanceof ReadableStream) {
    headers['standard-server'] ??= 'octet-stream' satisfies StandardBodyHint
    headers['content-type'] ??= 'application/octet-stream'
    return [toStreamableFile(Readable.fromWeb(body), headers, signal), headers]
  }

  if (body instanceof Blob) {
    headers['standard-server'] ??= 'file' satisfies StandardBodyHint
    headers['content-type'] ??= body.type
    headers['content-disposition'] ??= generateContentDisposition(
      body instanceof File ? body.name : 'blob',
    )

    // BunS3 can use NaN for the size
    if (Number.isFinite(body.size)) {
      headers['content-length'] = body.size.toString()
    }

    return [toStreamableFile(Readable.fromWeb(body.stream()), headers, signal), headers]
  }

  headers['standard-server'] = undefined
  headers['content-length'] = undefined

  if (body === undefined) {
    headers['content-type'] = undefined
    return [undefined, headers]
  }

  if (body instanceof FormData) {
    const response = new Response(body)
    headers['content-type'] = response.headers.get('content-type')!
    return [toStreamableFile(Readable.fromWeb(response.body!), headers, signal), headers]
  }

  if (body instanceof URLSearchParams) {
    headers['content-type'] ??= 'application/x-www-form-urlencoded'
    headers['standard-server'] = getRequiredStandardBodyHint('url-search-params', headers)
    return [body.toString(), headers]
  }

  if (isAsyncIteratorObject(body)) {
    headers['content-type'] ??= 'text/event-stream'
    headers['standard-server'] = getRequiredStandardBodyHint('event-stream', headers)
    return [toStreamableFile(toEventStream(body, options?.eventStream), headers, signal), headers]
  }

  // Prefer throwing an HttpException for more native error handling in NestJS.
  if (status >= 300 && typeof body === 'object' && body !== null && !Array.isArray(body)) {
    if (headers['content-type'] !== undefined) {
      headers['standard-server'] = getRequiredStandardBodyHint('json', headers)
    }

    return [new ORPCHttpException(body, status), headers]
  }

  headers['content-type'] ??= 'application/json'
  headers['standard-server'] = getRequiredStandardBodyHint('json', headers)
  return [
    typeof body === 'string' || body === null || headers['standard-server'] !== undefined
      ? stringifyJSON(body)
      : body,
    headers,
  ]
}

interface NestHandlerCodecMatch {
  procedure: AnyProcedure
  params: NestStandardLazyRequest['params']
}

class NestHandlerCodec<T extends Context>
  extends OpenAPIHandlerCodecCore<T>
  implements StandardHandlerCodec<T>
{
  private readonly CONTEXT_SYMBOL = Symbol('ORPC_NEST_HANDLER_CODEC_CONTEXT')

  withMatch(context: T, match: NestHandlerCodecMatch): T {
    return { ...context, [this.CONTEXT_SYMBOL]: match }
  }

  resolveProcedure(
    request: StandardLazyRequest,
    options: ResolvedStandardHandlerHandleOptions<T>,
  ): StandardHandlerCodecResolvedProcedure | undefined {
    const match = options.context[this.CONTEXT_SYMBOL] as NestHandlerCodecMatch | undefined

    if (!match) {
      return undefined
    }

    const { procedure, params } = match

    return {
      path: getPathMeta(procedure) ?? [],
      procedure,
      decodeInput: () =>
        this.decodeInput(
          {
            procedure,
            params: toORPCOpenAPIParams(procedure, params),
          },
          request,
        ),
    }
  }
}

/**
 * Destroys the stream once the request is aborted, because Nest's Express adapter only pipes a StreamableFile
 * and never destroys it on client disconnect, which would leave the underlying event iterator or stream uncanceled.
 */
function toStreamableFile(
  stream: Readable,
  headers: StandardHeaders,
  signal: AbortSignal | undefined,
): StreamableFile {
  const type = flattenStandardHeader(headers['content-type'])
  headers['content-type'] = undefined

  listenAbort(signal, () => stream.destroy())

  return new StreamableFile(stream, { type })
}

function flattenParamValue(value: string | string[]): string {
  return Array.isArray(value) ? value.join('/') : value
}

function toORPCOpenAPIParams(
  contract: AnyProcedureContract,
  params: NestStandardLazyRequest['params'],
): undefined | Record<string, string> {
  const meta = getOpenAPIMeta(contract)

  if (!params || meta?.path === undefined || Object.keys(params).length === 0) {
    return undefined
  }

  // NullProtoObj prevents prototype injection when a param is named like `__proto__`
  const orpcParams: Record<string, string> = new NullProtoObj()
  // express and node use `path` while fastify uses `*` for rest matching
  const restKey = Object.hasOwn(params, '*') ? '*' : 'path'

  for (const [key, value] of Object.entries(params)) {
    if (key === restKey) {
      const restParams = getDynamicPathParams(
        meta.prefix ? mergeHttpPath(meta.prefix, meta.path) : meta.path,
      )?.filter((c) => c.allowsSlash)

      if (restParams?.length) {
        for (const c of restParams) {
          orpcParams[c.parameterName] = flattenParamValue(value)
        }

        continue
      }
    }

    orpcParams[key] = flattenParamValue(value)
  }

  return orpcParams
}

function toNestPattern(path: `/${string}`): `/${string}` {
  const params = getDynamicPathParams(path)

  if (!params?.length) {
    return path
  }

  let pattern = path

  for (let i = params.length - 1; i >= 0; i--) {
    const param = params[i]!
    const next = path[param.startIndex + param.segment.length]

    if (
      param.allowsSlash &&
      (path[param.startIndex - 1] !== '/' || (next !== undefined && next !== '/'))
    ) {
      throw new TypeError(
        `NestJS can't route the OpenAPI path "${path}": a catch-all param ({+name}) must fill its whole segment.`,
      )
    }

    // NestJS platforms read a letter, digit or `:` right after a param as part of its name
    if (!param.allowsSlash && next !== undefined && next !== '/' && next !== '.' && next !== '-') {
      throw new TypeError(
        `NestJS can't route the OpenAPI path "${path}": a param must be followed by "/", "." or "-", or end the path.`,
      )
    }

    pattern =
      `${pattern.slice(0, param.startIndex)}${param.allowsSlash ? '*' : `:${param.parameterName}`}${pattern.slice(param.startIndex + param.segment.length)}` as `/${string}`
  }

  return pattern
}
