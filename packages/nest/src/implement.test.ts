import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'

import FastifyCookie from '@fastify/cookie'
import type {
  ArgumentsHost,
  CallHandler,
  CanActivate,
  ExceptionFilter,
  ExecutionContext,
  NestInterceptor,
} from '@nestjs/common'
import {
  BadRequestException,
  Catch,
  Controller,
  Get,
  HttpException,
  IntrinsicException,
  Logger,
  Req,
  Res,
  SetMetadata,
  StreamableFile,
  UseFilters,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common'
import { APP_FILTER, BaseExceptionFilter, Reflector } from '@nestjs/core'
import { FastifyAdapter } from '@nestjs/platform-fastify'
import { NodeAdapter } from '@nestjs/platform-node'
import { Test } from '@nestjs/testing'
import { meta, oc } from '@orpc/contract'
import { openapi } from '@orpc/openapi'
import { implement, ORPCError, os, Procedure } from '@orpc/server'
import { RequestLimitHandlerPlugin } from '@orpc/server/plugins'
import { AsyncIteratorClass, getOrBind } from '@orpc/shared'
import type { Request as ExpressRequest } from 'express'
import type { FastifyReply } from 'fastify'
import { catchError, tap } from 'rxjs'
import supertest from 'supertest'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import {
  experimental_ORPCExceptionFilter as ORPCExceptionFilter,
  Implement,
  ORPCHttpException,
  toNestPath,
} from './implement'
import type { NestStandardLazyRequest } from './module'
import { ORPCModule } from './module'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('requirements', () => {
  it('should throw if @Implement is used on a non-path contract', () => {
    const contract = oc.meta(
      openapi({
        method: 'GET',
      }),
    )

    expect(() => {
      @Controller()
      class ImplController {
        @Implement(contract)
        nonPath() {
          return implement(contract).handler(() => {})
        }
      }
    }).toThrow(/openapi\.path/)
  })

  it.each([
    ['/files/{name}json', 'a param must be followed by "/", "." or "-", or end the path.'],
    ['/apps/{id}:publish', 'a param must be followed by "/", "." or "-", or end the path.'],
    ['/files/x{+path}', 'a catch-all param ({+name}) must fill its whole segment.'],
    ['/files/{+path}.json', 'a catch-all param ({+name}) must fill its whole segment.'],
  ] as const)('should throw for %s, which NestJS cannot route', (path, reason) => {
    const contract = oc.meta(openapi({ method: 'GET', path }))

    expect(() => {
      @Controller()
      class ImplController {
        @Implement(contract)
        procedure() {
          return implement(contract).handler(() => {})
        }
      }

      void ImplController
    }).toThrow(`NestJS can't route the OpenAPI path "${path}": ${reason}`)
  })

  it('should throw if @Implement uses the QUERY HTTP method when QueryMethod is not available (NestJS < 11.2)', async () => {
    vi.resetModules()
    vi.doMock('@nestjs/common', async (importOriginal) => {
      const actual = await importOriginal<typeof import('@nestjs/common')>()

      // Namespace imports resolve a missing CJS export to undefined (unlike a static named import,
      // which throws SyntaxError at link time). Explicit undefined matches that runtime behavior.
      return {
        ...actual,
        QueryMethod: undefined,
      }
    })

    try {
      const { Implement: ImplementWithoutQueryMethod } = await import('./implement')

      const contract = oc.meta(
        openapi({
          path: '/procedure',
          method: 'QUERY',
        }),
      )

      expect(() => {
        @Controller()
        class ImplController {
          @ImplementWithoutQueryMethod(contract)
          procedure() {
            return implement(contract).handler(() => {})
          }
        }

        void ImplController
      }).toThrow(/does not support the 'QUERY' HTTP method/)
    } finally {
      vi.doUnmock('@nestjs/common')
      vi.resetModules()
    }
  })

  it.each([
    ['express adapter', undefined],
    ['node adapter', new NodeAdapter()],
  ] as const)(
    'should support the QUERY HTTP method when QueryMethod is available (NestJS 11.2+) with %s',
    async (_, adapter) => {
      const contract = oc
        .meta(
          openapi({
            path: '/query-route',
            method: 'QUERY',
          }),
        )
        .input(z.object({ search: z.string() }))

      @Controller()
      class QueryController {
        @Implement(contract)
        queryRoute() {
          return implement(contract).handler(({ input }) => `query: ${input.search}`)
        }
      }

      const moduleRef = await Test.createTestingModule({
        controllers: [QueryController],
      }).compile()

      const app = moduleRef.createNestApplication(adapter as any)
      await app.init()
      await app.listen(0)

      try {
        const server = app.getHttpServer()
        const port = (server.address() as { port: number }).port
        const payload = JSON.stringify({ search: 'earth' })

        const res = await new Promise<{ statusCode: number; body: unknown }>((resolve, reject) => {
          const req = httpRequest(
            {
              hostname: '127.0.0.1',
              port,
              path: '/query-route',
              method: 'QUERY',
              headers: {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
              },
            },
            (response) => {
              let data = ''
              response.on('data', (chunk: Buffer) => {
                data += chunk
              })
              response.on('end', () =>
                resolve({ statusCode: response.statusCode!, body: JSON.parse(data) }),
              )
            },
          )

          req.on('error', reject)
          req.write(payload)
          req.end()
        })

        expect(res.statusCode).toEqual(200)
        expect(res.body).toEqual('query: earth')
      } finally {
        await app.close()
      }
    },
  )

  it('should support the QUERY HTTP method with the Fastify adapter', async () => {
    const contract = oc
      .meta(
        openapi({
          path: '/query-route',
          method: 'QUERY',
        }),
      )
      .input(z.object({ search: z.string() }))

    @Controller()
    class QueryController {
      @Implement(contract)
      queryRoute() {
        return implement(contract).handler(({ input }) => `query: ${input.search}`)
      }
    }

    const moduleRef = await Test.createTestingModule({
      controllers: [QueryController],
    }).compile()

    const app = moduleRef.createNestApplication(new FastifyAdapter())
    await app.init()
    await app.getHttpAdapter().getInstance().ready()

    try {
      const res = await app
        .getHttpAdapter()
        .getInstance()
        .inject({
          method: 'QUERY',
          url: '/query-route',
          headers: { 'content-type': 'application/json' },
          payload: { search: 'earth' },
        })

      expect(res.statusCode).toEqual(200)
      expect(JSON.parse(res.body)).toEqual('query: earth')
    } finally {
      await app.close()
    }
  })

  it('should error if implemented method return invalid procedure', async () => {
    const contract = oc.meta(
      openapi({
        path: '/procedure',
      }),
    )

    @Controller()
    class ImplController {
      @Implement(contract)
      procedure() {
        return 'invalid' as any
      }
    }

    const moduleRef = await Test.createTestingModule({
      controllers: [ImplController],
    }).compile()

    const app = moduleRef.createNestApplication()
    await app.init()

    const res = await supertest(app.getHttpServer()).post('/procedure')
    expect(res.status).toBe(500)
  })

  it('should error if nestjs handler return mismatch result', async () => {
    const routingInterceptor = vi.fn(({ next }) => next())
    const contract = oc.meta(
      openapi({
        path: '/procedure',
      }),
    )

    @Controller()
    class ImplController {
      @Implement(contract)
      procedure() {
        return implement(contract).handler(() => {})
      }
    }

    const moduleRef = await Test.createTestingModule({
      controllers: [ImplController],
      imports: [
        ORPCModule.forRoot({
          routingInterceptors: [routingInterceptor],
        }),
      ],
    }).compile()

    const app = moduleRef.createNestApplication()
    await app.init()

    routingInterceptor.mockResolvedValueOnce({ matched: false })
    const res = await supertest(app.getHttpServer()).post('/procedure')
    expect(res.status).toBe(500)
  })

  it('should error if a routing interceptor replaces the context without spreading it', async () => {
    const handler = vi.fn()
    const contract = oc.meta(
      openapi({
        path: '/procedure',
      }),
    )

    @Controller()
    class ImplController {
      @Implement(contract)
      procedure() {
        return implement(contract).handler(handler)
      }
    }

    const moduleRef = await Test.createTestingModule({
      controllers: [ImplController],
      imports: [
        ORPCModule.forRoot({
          routingInterceptors: [({ next, ...options }) => next({ ...options, context: {} })],
        }),
      ],
    }).compile()

    const app = moduleRef.createNestApplication()
    await app.init()

    const res = await supertest(app.getHttpServer()).post('/procedure')
    expect(res.status).toBe(500)
    expect(handler).not.toHaveBeenCalled()
  })
})

describe('toNestPath', () => {
  it.each([
    ['/planets', undefined, '/planets'],
    ['/planets/{id}', undefined, '/planets/:id'],
    ['/files/{+path}', undefined, '/files/*'],
    ['/files/{name}.json', undefined, '/files/:name.json'],
    ['/planets/{id}', '/api/{version}', '/api/:version/planets/:id'],
    ['/', undefined, '/'],
    ['/planets/', undefined, '/planets'],
    ['/', '/api', '/api'],
    ['/planets//', undefined, '/planets/'],
  ] as const)('converts %s with prefix %s to %s', (path, prefix, expected) => {
    expect(toNestPath(oc.meta(openapi({ path, prefix })))).toBe(expected)
  })

  it('throws if the contract has no openapi.path', () => {
    expect(() => toNestPath(oc.meta(openapi({ method: 'GET' })))).toThrow(/openapi\.path/)
  })
})

describe('routing', () => {
  const contract = {
    staticPath: oc.meta(
      openapi({
        path: '/static/path',
        method: 'GET',
      }),
    ),

    dynamicPath: oc
      .meta(
        openapi({
          path: '/dynamic/{param}',
          method: 'GET',
        }),
      )
      .input(z.object({ param: z.string() })),

    restPath: oc
      .meta(
        openapi({
          path: '/rest/{+rest}',
          method: 'GET',
        }),
      )
      .input(z.object({ rest: z.string() })),

    segmentPath: oc
      .meta(
        openapi({
          path: '/files/{name}.json',
          method: 'GET',
        }),
      )
      .input(z.object({ name: z.string() })),

    prefixedPath: oc.meta(
      openapi({
        path: '/static',
        prefix: '/prefix',
      }),
    ),

    dynamicPrefix: oc
      .meta(
        openapi({
          path: '/static',
          prefix: '/dynamic-prefix/{prefix}',
        }),
      )
      .input(z.object({ prefix: z.string() })),

    styledParams: oc
      .meta(
        openapi({
          path: '/{params}',
          paramsStyles: {
            params: 'comma-delimited-array',
          },
        }),
      )
      .input(z.object({ params: z.array(z.string()) })),

    mixed201Path: oc
      .meta(
        openapi({
          path: '/{param}/{+rest}',
          prefix: '/mixed/{prefixes}',
          successStatus: 201,
          paramsStyles: {
            prefixes: 'comma-delimited-array',
          },
        }),
      )
      .input(z.object({ prefixes: z.array(z.string()), param: z.string(), rest: z.string() })),
  }

  @Controller()
  class ProcedureController {
    @Implement(contract.staticPath)
    staticPath() {
      return implement(contract.staticPath).handler(() => 'static')
    }

    @Implement(contract.dynamicPath)
    dynamicPath() {
      return implement(contract.dynamicPath).handler(({ input }) => `param: ${input.param}`)
    }

    @Implement(contract.restPath)
    restPath() {
      return implement(contract.restPath).handler(({ input }) => `rest: ${input.rest}`)
    }

    @Implement(contract.segmentPath)
    segmentPath() {
      return implement(contract.segmentPath).handler(({ input }) => `name: ${input.name}`)
    }

    @Implement(contract.prefixedPath)
    prefixedPath() {
      return implement(contract.prefixedPath).handler(({ input }) => `prefixed path`)
    }

    @Implement(contract.dynamicPrefix)
    dynamicPrefix() {
      return implement(contract.dynamicPrefix).handler(({ input }) => `prefix: ${input.prefix}`)
    }

    @Implement(contract.styledParams)
    styledParams() {
      return implement(contract.styledParams).handler(
        ({ input }) => `params: ${String(input.params)}`,
      )
    }

    @Implement(contract.mixed201Path)
    mixed201Path() {
      return implement(contract.mixed201Path).handler(
        ({ input }) =>
          `prefixes: ${String(input.prefixes)} param: ${input.param}, rest: ${input.rest}`,
      )
    }
  }

  @Controller()
  class RouterController {
    @Implement(contract)
    router() {
      return {
        staticPath: implement(contract.staticPath).handler(() => 'static'),
        dynamicPath: implement(contract.dynamicPath).handler(
          ({ input }) => `param: ${input.param}`,
        ),
        restPath: implement(contract.restPath).handler(({ input }) => `rest: ${input.rest}`),
        segmentPath: implement(contract.segmentPath).handler(({ input }) => `name: ${input.name}`),
        prefixedPath: implement(contract.prefixedPath).handler(() => `prefixed path`),
        dynamicPrefix: implement(contract.dynamicPrefix).handler(
          ({ input }) => `prefix: ${input.prefix}`,
        ),
        styledParams: implement(contract.styledParams).handler(
          ({ input }) => `params: ${String(input.params)}`,
        ),
        mixed201Path: implement(contract.mixed201Path).handler(
          ({ input }) =>
            `prefixes: ${String(input.prefixes)} param: ${input.param}, rest: ${input.rest}`,
        ),
      }
    }
  }

  describe.each([
    ['procedure-based implementation controller', ProcedureController],
    ['router-based implementation controller', RouterController],
  ] as const)('with %s', (_, Controller) => {
    describe.each([
      ['express adapter', undefined],
      ['fastify adapter', new FastifyAdapter()],
      ['node adapter', new NodeAdapter()],
    ] as const)('with %s', async (_, adapter) => {
      const moduleRef = await Test.createTestingModule({
        controllers: [Controller],
      }).compile()

      const app = moduleRef.createNestApplication(adapter as any)
      await app.init()

      if (adapter instanceof FastifyAdapter) {
        await app.getHttpAdapter().getInstance().ready()
      }

      const httpServer = app.getHttpServer()

      it('should handle static path', async () => {
        const res = await supertest(httpServer).get('/static/path')

        expect(res.statusCode).toEqual(200)
        expect(res.body).toEqual('static')
      })

      it('should handle dynamic path', async () => {
        const res = await supertest(httpServer).get('/dynamic/value')

        expect(res.statusCode).toEqual(200)
        expect(res.body).toEqual('param: value')
      })

      it('should handle rest path', async () => {
        const res = await supertest(httpServer).get('/rest/some/long/path')

        expect(res.statusCode).toEqual(200)
        expect(res.body).toEqual('rest: some/long/path')
      })

      it('should handle a param with literal text around it in a segment', async () => {
        const res = await supertest(httpServer).get('/files/report.json')

        expect(res.statusCode).toEqual(200)
        expect(res.body).toEqual('name: report')
      })

      it('should handle prefixed path', async () => {
        const res = await supertest(httpServer).post('/prefix/static')

        expect(res.statusCode).toEqual(200)
        expect(res.body).toEqual('prefixed path')
      })

      it('should handle dynamic prefix path', async () => {
        const res = await supertest(httpServer).post('/dynamic-prefix/value/static')

        expect(res.statusCode).toEqual(200)
        expect(res.body).toEqual('prefix: value')
      })

      it('should handle styled params path', async () => {
        const res = await supertest(httpServer).post('/a,b,c')

        expect(res.statusCode).toEqual(200)
        expect(res.body).toEqual('params: a,b,c')
      })

      it('should handle mixed 201 path', async () => {
        const res = await supertest(httpServer).post('/mixed/a,b/value/some/long/path')

        expect(res.statusCode).toEqual(201)
        expect(res.body).toEqual('prefixes: a,b param: value, rest: some/long/path')
      })

      it('should decode percent-encoded characters in path parameters', async () => {
        const res = await supertest(httpServer).post('/mixed/a%2F,b/value%2F/some/long%2Fpath')

        expect(res.statusCode).toEqual(201)
        expect(res.body).toEqual('prefixes: a/,b param: value/, rest: some/long/path')
      })

      it('should return 404 for unknown path', async () => {
        const res = await supertest(httpServer).get('/unknown/path')

        expect(res.statusCode).toEqual(404)
      })
    })
  })

  describe.each([
    ['express adapter', undefined],
    ['fastify adapter', new FastifyAdapter()],
    ['node adapter', new NodeAdapter()],
  ] as const)('params edge cases with %s', async (_, adapter) => {
    const contract = {
      staticPath: oc
        .meta(
          openapi({
            path: '/static',
            method: 'GET',
          }),
        )
        .input(z.object({ tenant: z.string() })),

      dynamicPath: oc
        .meta(
          openapi({
            path: '/dynamic/{id}',
            method: 'GET',
          }),
        )
        .input(z.object({ tenant: z.string(), id: z.string() })),

      restPath: oc
        .meta(
          openapi({
            path: '/rest/{+rest}',
            method: 'GET',
          }),
        )
        .input(z.object({ tenant: z.string(), rest: z.string() })),

      pathNamedParam: oc
        .meta(
          openapi({
            path: '/files/{path}',
            method: 'GET',
          }),
        )
        .input(z.object({ tenant: z.string(), path: z.string() })),
    }

    @Controller('/:tenant')
    class TenantController {
      @Implement(contract.staticPath)
      staticPath() {
        return implement(contract.staticPath).handler(({ input }) => input)
      }

      @Implement(contract.dynamicPath)
      dynamicPath() {
        return implement(contract.dynamicPath).handler(({ input }) => input)
      }

      @Implement(contract.restPath)
      restPath() {
        return implement(contract.restPath).handler(({ input }) => input)
      }

      @Implement(contract.pathNamedParam)
      pathNamedParam() {
        return implement(contract.pathNamedParam).handler(({ input }) => input)
      }
    }

    const protoContract = oc.meta(
      openapi({
        path: '/proto/{+__proto__}',
        inputStructure: 'detailed',
      }),
    )

    @Controller()
    class ProtoController {
      @Implement(protoContract)
      proto() {
        return implement(protoContract).handler(({ input }) => {
          const params = (input as any).params

          return {
            entries: Object.entries(params),
            constructor: typeof params.constructor,
          }
        })
      }
    }

    const moduleRef = await Test.createTestingModule({
      controllers: [TenantController, ProtoController],
    }).compile()

    const app = moduleRef.createNestApplication(adapter as any)
    await app.init()

    if (adapter instanceof FastifyAdapter) {
      await app.getHttpAdapter().getInstance().ready()
    }

    const httpServer = app.getHttpServer()

    it('should keep dynamic controller prefix params when the contract path has none', async () => {
      const res = await supertest(httpServer).get('/acme/static')

      expect(res.statusCode).toEqual(200)
      expect(res.body).toEqual({ tenant: 'acme' })
    })

    it('should keep dynamic controller prefix params alongside contract params', async () => {
      const res = await supertest(httpServer).get('/acme/dynamic/123')

      expect(res.statusCode).toEqual(200)
      expect(res.body).toEqual({ tenant: 'acme', id: '123' })
    })

    it('should keep dynamic controller prefix params alongside contract rest params', async () => {
      const res = await supertest(httpServer).get('/acme/rest/some/long/path')

      expect(res.statusCode).toEqual(200)
      expect(res.body).toEqual({ tenant: 'acme', rest: 'some/long/path' })
    })

    it('should keep a non-rest param literally named `path`', async () => {
      const res = await supertest(httpServer).get('/acme/files/xxx')

      expect(res.statusCode).toEqual(200)
      expect(res.body).toEqual({ tenant: 'acme', path: 'xxx' })
    })

    it('should treat params named like `__proto__` as own properties without polluting the prototype', async () => {
      const res = await supertest(httpServer).post('/proto/some/value')

      expect(res.statusCode).toEqual(200)
      expect(res.body).toEqual({
        entries: [['__proto__', 'some/value']],
        constructor: 'undefined',
      })
    })
  })
})

describe('response status, headers and body should follow standard-server', () => {
  const contract = oc.meta(openapi({ outputStructure: 'detailed', path: '/response' }))

  const handler = vi.fn((_options: { signal?: AbortSignal }) => ({}))

  @Controller()
  class ImplController {
    @Implement(contract)
    response() {
      return implement(contract).handler(handler)
    }
  }

  function createPendingStream(cancel: () => void) {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('first chunk'))
      },
      cancel,
    })
  }

  // like a publisher subscription that never publishes
  function createPendingIterator(cleanup: () => Promise<void>) {
    return new AsyncIteratorClass(() => new Promise<never>(() => {}), cleanup)
  }

  describe.each([
    ['express adapter', undefined],
    ['fastify adapter', new FastifyAdapter()],
    ['node adapter', new NodeAdapter()],
  ] as const)('with %s', async (_, adapter) => {
    const routingInterceptor = vi.fn(({ next }) => next())
    const moduleRef = await Test.createTestingModule({
      controllers: [ImplController],
      imports: [ORPCModule.forRoot({ routingInterceptors: [routingInterceptor] })],
    }).compile()

    const returnedValueSPy = vi.fn()
    const app = moduleRef.createNestApplication(adapter as any)
    app.useGlobalInterceptors(
      new (class implements NestInterceptor {
        intercept(ctx: ExecutionContext, next: CallHandler) {
          return next.handle().pipe(tap((value) => returnedValueSPy(value)))
        }
      })(),
    )
    await app.listen(0, '127.0.0.1')

    afterAll(async () => {
      await app.close()
    })

    const httpServer = app.getHttpServer()

    // express and fastify append a charset to a content-type set by the response, the node adapter sends it as is
    const charset = adapter instanceof NodeAdapter ? '' : '; charset=utf-8'

    it('should response with output status', async () => {
      handler.mockResolvedValueOnce({ status: 202 }).mockResolvedValueOnce({ status: 203 })

      await expect(supertest(httpServer).post('/response')).resolves.toSatisfy((res) => {
        expect(res.statusCode).toEqual(202)
        return true
      })

      await expect(supertest(httpServer).post('/response')).resolves.toSatisfy((res) => {
        expect(res.statusCode).toEqual(203)
        return true
      })
    })

    it('should response with output headers', async () => {
      handler.mockResolvedValueOnce({
        headers: {
          'x-custom': 'value',
          'set-cookie': ['cookie1=value1', 'cookie2=value2'],
          'x-undefined': undefined,
        },
      })

      await expect(supertest(httpServer).post('/response')).resolves.toSatisfy((res) => {
        expect(res.statusCode).toEqual(200)
        expect(res.headers['x-custom']).toEqual('value')
        expect(res.headers['set-cookie']).toEqual(['cookie1=value1', 'cookie2=value2'])
        expect(res.headers['x-undefined']).toBeUndefined()

        return true
      })
    })

    describe('response body', () => {
      it('should handle undefined body as empty', async () => {
        handler.mockResolvedValueOnce({})

        await expect(supertest(httpServer).post('/response')).resolves.toSatisfy((res) => {
          expect(res.statusCode).toEqual(200)
          expect(res.headers['standard-server']).toBeUndefined()
          expect(res.headers['content-length']).toEqual('0')
          expect(res.headers['content-type']).toBeUndefined()
          expect(res.text).toEqual('')

          expect(returnedValueSPy).toHaveBeenCalledWith(undefined)

          return true
        })
      })

      it('should handle primitive, array and object as JSON and do not stringify if possible', async () => {
        handler.mockResolvedValueOnce({ body: 'string' })
        await expect(supertest(httpServer).post('/response')).resolves.toSatisfy((res) => {
          expect(res.statusCode).toEqual(200)
          expect(res.headers['standard-server']).toBeUndefined()
          expect(res.headers['content-type']).toEqual(`application/json${charset}`)
          expect(res.text).toEqual('"string"')

          return true
        })

        handler.mockResolvedValueOnce({ body: null })
        await expect(supertest(httpServer).post('/response')).resolves.toSatisfy((res) => {
          expect(res.statusCode).toEqual(200)
          expect(res.headers['standard-server']).toBeUndefined()
          expect(res.headers['content-type']).toEqual(`application/json${charset}`)
          expect(res.text).toEqual('null')

          return true
        })

        handler.mockResolvedValueOnce({ body: true })
        await expect(supertest(httpServer).post('/response')).resolves.toSatisfy((res) => {
          expect(res.statusCode).toEqual(200)
          expect(res.headers['standard-server']).toBeUndefined()
          expect(res.headers['content-type']).toEqual(`application/json${charset}`)
          expect(res.text).toEqual('true')

          // do not stringify if possible
          expect(returnedValueSPy).toHaveBeenCalledWith(true)

          return true
        })

        handler.mockResolvedValueOnce({ body: 123 })
        await expect(supertest(httpServer).post('/response')).resolves.toSatisfy((res) => {
          expect(res.statusCode).toEqual(200)
          expect(res.headers['standard-server']).toBeUndefined()
          expect(res.headers['content-type']).toEqual(`application/json${charset}`)
          expect(res.text).toEqual('123')

          // do not stringify if possible
          expect(returnedValueSPy).toHaveBeenCalledWith(123)

          return true
        })

        handler.mockResolvedValueOnce({ body: [1, 2, 3] })
        await expect(supertest(httpServer).post('/response')).resolves.toSatisfy((res) => {
          expect(res.statusCode).toEqual(200)
          expect(res.headers['standard-server']).toBeUndefined()
          expect(res.headers['content-type']).toEqual(`application/json${charset}`)
          expect(res.text).toEqual('[1,2,3]')

          // do not stringify if possible
          expect(returnedValueSPy).toHaveBeenCalledWith([1, 2, 3])

          return true
        })

        handler.mockResolvedValueOnce({ body: { a: 1, b: 2 } })
        await expect(supertest(httpServer).post('/response')).resolves.toSatisfy((res) => {
          expect(res.statusCode).toEqual(200)
          expect(res.headers['standard-server']).toBeUndefined()
          expect(res.headers['content-type']).toEqual(`application/json${charset}`)
          expect(res.text).toEqual('{"a":1,"b":2}')

          // do not stringify if possible
          expect(returnedValueSPy).toHaveBeenCalledWith({ a: 1, b: 2 })

          return true
        })
      })

      it('should handle Blob and File as StreamableFile and can override auto-generated content-disposition', async () => {
        const blob = new Blob(['blob content'], { type: 'application/pdf' })
        const file = new File(['file content'], 'test.pdf', { type: 'application/pdf' })

        handler.mockResolvedValueOnce({ body: blob })
        await expect(supertest(httpServer).post('/response')).resolves.toSatisfy((res) => {
          expect(res.statusCode).toEqual(200)
          expect(res.headers['standard-server']).toEqual('file')
          expect(res.headers['content-type']).toEqual('application/pdf')
          expect(res.header['content-length']).toEqual(blob.size.toString())
          expect(res.headers['content-disposition']).toContain('blob') // auto-gen
          expect(res.body).toEqual(Buffer.from('blob content'))

          expect(returnedValueSPy).toHaveBeenCalledWith(expect.any(StreamableFile))

          return true
        })

        handler.mockResolvedValueOnce({ body: file })
        await expect(supertest(httpServer).post('/response')).resolves.toSatisfy((res) => {
          expect(res.statusCode).toEqual(200)
          expect(res.headers['standard-server']).toEqual('file')
          expect(res.headers['content-type']).toEqual('application/pdf')
          expect(res.header['content-length']).toEqual(file.size.toString())
          expect(res.headers['content-disposition']).toContain('test.pdf') // auto-gen
          expect(res.body).toEqual(Buffer.from('file content'))

          expect(returnedValueSPy).toHaveBeenCalledWith(expect.any(StreamableFile))

          return true
        })

        handler.mockResolvedValueOnce({
          body: file,
          headers: { 'content-disposition': 'attachment; filename="custom.pdf"' },
        })
        await expect(supertest(httpServer).post('/response')).resolves.toSatisfy((res) => {
          expect(res.statusCode).toEqual(200)
          expect(res.headers['standard-server']).toEqual('file')
          expect(res.headers['content-type']).toEqual('application/pdf')
          expect(res.header['content-length']).toEqual(file.size.toString())
          expect(res.headers['content-disposition']).toBe('attachment; filename="custom.pdf"') // overridden
          expect(res.body).toEqual(Buffer.from('file content'))

          expect(returnedValueSPy).toHaveBeenCalledWith(expect.any(StreamableFile))

          return true
        })

        const blobWithoutSize = new Proxy(blob, {
          get(target, p) {
            if (p === 'size') {
              return Number.NaN
            }

            return getOrBind(target, p)
          },
        })
        handler.mockResolvedValueOnce({ body: blobWithoutSize })
        await expect(supertest(httpServer).post('/response')).resolves.toSatisfy((res) => {
          expect(res.statusCode).toEqual(200)
          expect(res.headers['standard-server']).toEqual('file')
          expect(res.headers['content-type']).toEqual('application/pdf')
          expect(res.header['content-length']).toBeUndefined()
          expect(res.headers['content-disposition']).toContain('blob') // aut-gen
          expect(res.body).toEqual(Buffer.from('blob content'))

          expect(returnedValueSPy).toHaveBeenCalledWith(expect.any(StreamableFile))

          return true
        })
      })

      it('should handle URLSearchParams as text application/x-www-form-urlencoded', async () => {
        routingInterceptor.mockResolvedValueOnce({
          matched: true,
          response: { status: 200, headers: {}, body: new URLSearchParams('a=4') },
        })

        await expect(supertest(httpServer).post('/response')).resolves.toSatisfy((res) => {
          expect(res.statusCode).toEqual(200)
          expect(res.headers['standard-server']).toBeUndefined()
          expect(res.headers['content-type']).toContain('application/x-www-form-urlencoded')
          expect(res.text).toEqual('a=4')

          expect(returnedValueSPy).toHaveBeenCalledWith('a=4')

          return true
        })
      })

      it('should handle FormData as StreamableFile multipart/form-data', async () => {
        handler.mockResolvedValueOnce({ body: { number: 1, blob: new Blob(['blob']) } })

        const res = await supertest(httpServer).post('/response').responseType('blob')

        expect(res.statusCode).toEqual(200)
        expect(res.headers['standard-server']).toBeUndefined()
        expect(res.headers['content-type']).toMatch(/^multipart\/form-data; /)
        expect(res.body).toSatisfy(Buffer.isBuffer)

        const _res = new Response(res.body, {
          headers: { 'Content-Type': res.headers['content-type'] },
        })
        const form = await _res.formData()

        expect(form.get('number')).toEqual('1')
        expect(await (form.get('blob') as Blob).text()).toEqual('blob')

        expect(returnedValueSPy).toHaveBeenCalledWith(expect.any(StreamableFile))
      })

      it('should stream ReadableStream and can override content-type', async () => {
        handler.mockResolvedValueOnce({
          body: new ReadableStream({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode('chunk1'))
              controller.enqueue(new TextEncoder().encode(' chunk2'))
              controller.enqueue(new TextEncoder().encode(' chunk3'))
              controller.close()
            },
          }),
        })

        await expect(supertest(httpServer).post('/response')).resolves.toSatisfy((res) => {
          expect(res.statusCode).toEqual(200)
          expect(res.headers['standard-server']).toEqual('octet-stream')
          expect(res.headers['content-type']).toEqual('application/octet-stream')
          expect(res.header['content-length']).toBeUndefined()
          expect(res.body).toEqual(Buffer.from('chunk1 chunk2 chunk3'))

          expect(returnedValueSPy).toHaveBeenCalledWith(expect.any(StreamableFile))

          return true
        })

        handler.mockResolvedValueOnce({
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('chunk1'))
              controller.enqueue(new TextEncoder().encode(' chunk2'))
              controller.enqueue(new TextEncoder().encode(' chunk3'))
              controller.close()
            },
          }),
          headers: {
            'content-type': 'application/pdf',
          },
        })

        await expect(supertest(httpServer).post('/response')).resolves.toSatisfy((res) => {
          expect(res.statusCode).toEqual(200)
          expect(res.headers['standard-server']).toEqual('octet-stream')
          expect(res.headers['content-type']).toEqual('application/pdf') // overrided
          expect(res.header['content-length']).toBeUndefined()
          expect(res.body).toEqual(Buffer.from('chunk1 chunk2 chunk3'))

          expect(returnedValueSPy).toHaveBeenCalledWith(expect.any(StreamableFile))

          return true
        })
      })

      it('should stream event stream', async () => {
        handler.mockResolvedValueOnce({
          body: (async function* () {
            yield 'chunk1'
            yield 'chunk2'
            yield 'chunk3'
          })(),
        })

        const res = await supertest(httpServer).post('/response').responseType('blob')

        expect(res.statusCode).toEqual(200)
        expect(res.headers['standard-server']).toBeUndefined()
        expect(res.headers['content-type']).toEqual('text/event-stream')
        expect(res.header['content-length']).toBeUndefined()

        expect(res.body).toSatisfy(Buffer.isBuffer)
        expect(res.body.toString()).toContain('chunk1')
        expect(res.body.toString()).toContain('chunk2')
        expect(res.body.toString()).toContain('chunk3')

        expect(returnedValueSPy).toHaveBeenCalledWith(expect.any(StreamableFile))
      })
    })

    describe('respects or overrides headers the same way standard-server does', () => {
      const headers = {
        'standard-server': 'json',
        'content-type': 'text/plain',
        'content-length': '999',
        'content-disposition': 'inline',
      }

      it.each([
        {
          name: 'ReadableStream',
          response: () => ({
            headers: { ...headers, 'content-length': '6' },
            body: new Blob(['chunk1']).stream(),
          }),
          expected: {
            'standard-server': 'json',
            'content-type': 'text/plain',
            'content-length': '6',
          },
          text: 'chunk1',
        },
        {
          name: 'Blob',
          response: () => ({
            headers,
            body: new Blob(['blob content'], { type: 'application/pdf' }),
          }),
          expected: {
            'standard-server': 'json',
            'content-type': 'text/plain',
            'content-length': '12',
          },
          text: 'blob content',
        },
        {
          name: 'undefined',
          response: () => ({ headers, body: undefined }),
          expected: {
            'standard-server': undefined,
            'content-type': undefined,
            'content-length': '0',
          },
          text: '',
        },
        {
          name: 'JSON',
          response: () => ({ headers, body: { a: 1 } }),
          expected: {
            'standard-server': 'json',
            'content-type': expect.stringMatching(/^text\/plain/),
            'content-length': '7',
          },
          text: '{"a":1}',
        },
        {
          name: 'JSON with a JSON content-type',
          response: () => ({
            headers: { ...headers, 'content-type': 'application/json' },
            body: { a: 1 },
          }),
          expected: {
            'standard-server': undefined,
            'content-type': `application/json${charset}`,
            'content-length': '7',
          },
          text: '{"a":1}',
        },
        {
          name: 'URLSearchParams',
          response: () => ({ headers, body: new URLSearchParams('a=4') }),
          expected: {
            'standard-server': 'url-search-params',
            'content-type': expect.stringMatching(/^text\/plain/),
            'content-length': '3',
          },
          text: 'a=4',
        },
        {
          name: 'FormData',
          response: () => {
            const form = new FormData()
            form.set('number', '1')
            return { headers, body: form }
          },
          expected: {
            'standard-server': undefined,
            'content-type': expect.stringMatching(/^multipart\/form-data; /),
            'content-length': undefined,
          },
          text: expect.stringContaining('name="number"'),
        },
        {
          name: 'event stream',
          response: () => ({
            headers,
            body: (async function* () {
              yield 'chunk1'
            })(),
          }),
          expected: {
            'standard-server': 'event-stream',
            'content-type': 'text/plain',
            'content-length': undefined,
          },
          text: expect.stringContaining('chunk1'),
        },
      ])('for $name body', async ({ response, expected, text }) => {
        routingInterceptor.mockResolvedValueOnce({
          matched: true,
          response: { status: 200, ...response() },
        })

        const res = await supertest(httpServer).post('/response').responseType('blob')

        expect(res.statusCode).toEqual(200)
        expect({
          'standard-server': res.headers['standard-server'],
          'content-type': res.headers['content-type'],
          'content-length': res.headers['content-length'],
          'content-disposition': res.headers['content-disposition'],
        }).toEqual({ ...expected, 'content-disposition': 'inline' })
        expect(res.body.toString()).toEqual(text)
      })
    })

    describe('streaming response body is canceled when the client disconnects', () => {
      function sendRequest() {
        const port = (httpServer.address() as { port: number }).port
        const req = httpRequest({ hostname: '127.0.0.1', port, path: '/response', method: 'POST' })
        req.on('error', () => {})
        req.end()
        return req
      }

      async function readFirstChunkThenDisconnect() {
        const req = sendRequest()
        const [res] = await once(req, 'response')
        res.on('error', () => {})
        await once(res, 'data')
        req.destroy()
      }

      it('event iterator', async () => {
        const cleanup = vi.fn()
        handler.mockResolvedValueOnce({ body: createPendingIterator(cleanup) })

        await readFirstChunkThenDisconnect()
        await vi.waitFor(() => expect(cleanup).toHaveBeenCalledWith({ kind: 'cancelled' }))
      })

      it('readableStream', async () => {
        const cancel = vi.fn()
        handler.mockResolvedValueOnce({ body: createPendingStream(cancel) })

        await readFirstChunkThenDisconnect()
        await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1))
      })

      it('when the client disconnects before the handler returns', async () => {
        const cleanup = vi.fn()
        handler.mockImplementationOnce(async ({ signal }) => {
          await new Promise((resolve) => signal?.addEventListener('abort', resolve, { once: true }))
          return { body: createPendingIterator(cleanup) }
        })

        const req = sendRequest()
        await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1))
        req.destroy()

        await vi.waitFor(() => expect(cleanup).toHaveBeenCalledWith({ kind: 'cancelled' }))
      })
    })
  })
})

describe('error handling', () => {
  const contract = oc.meta(
    openapi({
      path: '/error',
    }),
  )

  const handler = vi.fn()

  @Controller()
  class ImplController {
    @Implement(contract)
    error() {
      return implement(contract).handler(handler)
    }
  }

  describe.each([
    ['express adapter', undefined],
    ['fastify adapter', new FastifyAdapter()],
    ['node adapter', new NodeAdapter()],
  ] as const)('with %s', async (_, adapter) => {
    const routingInterceptor = vi.fn(({ next }) => next())
    const moduleRef = await Test.createTestingModule({
      controllers: [ImplController],
      imports: [
        ORPCModule.forRoot({
          routingInterceptors: [routingInterceptor],
        }),
      ],
    }).compile()

    const catchErrorSpy = vi.fn((error) => {
      throw error
    })
    const app = moduleRef.createNestApplication(adapter as any)
    app.useGlobalInterceptors(
      new (class implements NestInterceptor {
        intercept(ctx: ExecutionContext, next: CallHandler) {
          return next.handle().pipe(catchError((error) => catchErrorSpy(error)))
        }
      })(),
    )
    await app.init()

    if (adapter instanceof FastifyAdapter) {
      await app.getHttpAdapter().getInstance().ready()
    }

    const httpServer = app.getHttpServer()

    // express and fastify append a charset to a content-type set by the response, the node adapter sends it as is
    const charset = adapter instanceof NodeAdapter ? '' : '; charset=utf-8'

    it('should throw ORPCHttpException for regular errors', async () => {
      const error = new ORPCError('NOT_FOUND', { data: 'test data' })
      handler.mockRejectedValueOnce(error)

      const res = await supertest(httpServer).post('/error')

      expect(res.statusCode).toEqual(404)
      expect(res.body).toEqual(error.toJSON())

      expect(catchErrorSpy).toHaveBeenCalledTimes(1)
      expect(catchErrorSpy).toHaveBeenCalledWith(new ORPCHttpException(error.toJSON(), 404))
      expect(catchErrorSpy.mock.calls[0]![0]).toBeInstanceOf(ORPCHttpException)
      expect(catchErrorSpy.mock.calls[0]![0]).toBeInstanceOf(HttpException)
    })

    it('should throw INTERNAL_SERVER_ERROR for non-ORPCError', async () => {
      const error = new Error('test error')
      handler.mockRejectedValueOnce(error)

      const res = await supertest(httpServer).post('/error')

      const expectedError = new ORPCError('INTERNAL_SERVER_ERROR')
      expect(res.statusCode).toEqual(500)
      expect(res.body).toEqual(expectedError.toJSON())

      expect(catchErrorSpy).toHaveBeenCalledTimes(1)
      expect(catchErrorSpy).toHaveBeenCalledWith(new ORPCHttpException(expectedError.toJSON(), 500))
    })

    it.each([
      {
        name: 'without',
        headers: {},
        expected: {
          'standard-server': undefined,
          'content-type': 'application/json; charset=utf-8',
        },
      },
      {
        name: 'with',
        headers: { 'content-type': 'application/problem+json' },
        expected: {
          'standard-server': 'json',
          'content-type': `application/problem+json${charset}`,
        },
      },
    ])(
      'should respect or override response headers of ORPCHttpException $name a content-type',
      async ({ headers, expected }) => {
        routingInterceptor.mockResolvedValueOnce({
          matched: true,
          response: {
            status: 400,
            headers: {
              'x-custom': 'value',
              'standard-server': 'file',
              'content-length': '999',
              ...headers,
            },
            body: { code: 'BAD_REQUEST' },
          },
        })

        const res = await supertest(httpServer).post('/error')

        expect(res.statusCode).toEqual(400)
        expect(res.headers['x-custom']).toEqual('value')
        expect(res.headers['standard-server']).toEqual(expected['standard-server'])
        expect(res.headers['content-type']).toEqual(expected['content-type'])
        expect(res.headers['content-length']).toEqual('22')
        expect(res.body).toEqual({ code: 'BAD_REQUEST' })

        expect(catchErrorSpy).toHaveBeenCalledWith(
          new ORPCHttpException({ code: 'BAD_REQUEST' }, 400),
        )
      },
    )

    it('should not throw for special responses because HttpException only accepts JSON objects', async () => {
      routingInterceptor
        .mockResolvedValueOnce({
          matched: true,
          response: {
            status: 502,
            headers: {},
            body: new Blob(['test'], { type: 'text/plain' }),
          },
        })
        .mockResolvedValueOnce({
          matched: true,
          response: {
            status: 502,
            headers: {},
            body: 'text',
          },
        })

      await expect(supertest(httpServer).post('/error')).resolves.toSatisfy((res) => {
        expect(res.statusCode).toEqual(502)
        expect(res.text).toEqual('test')
        expect(res.headers['content-type']).toEqual('text/plain')

        return true
      })

      await expect(supertest(httpServer).post('/error')).resolves.toSatisfy((res) => {
        expect(res.statusCode).toEqual(502)
        expect(res.text).toEqual('"text"')
        expect(res.headers['content-type']).toEqual(`application/json${charset}`)

        return true
      })

      expect(catchErrorSpy).toHaveBeenCalledTimes(0)
    })
  })
})

describe('compatibility', () => {
  it('procedure-based implementation controller can access injected dependencies', async () => {
    const contract = oc.meta(
      openapi({
        path: '/injection',
      }),
    )

    let req: ExpressRequest

    @Controller()
    class ImplController {
      @Implement(contract)
      injection(@Req() request: any) {
        return implement(contract).handler(() => {
          req = request
        })
      }
    }

    const moduleRef = await Test.createTestingModule({
      controllers: [ImplController],
    }).compile()

    const app = moduleRef.createNestApplication()
    await app.init()

    const res = await supertest(app.getHttpServer()).post('/injection')
    expect(res.status).toBe(200)

    expect(req!.method).toBe('POST')
    expect(req!.url).toBe('/injection')
  })

  it('router-based implementation controller can access injected dependencies', async () => {
    const contract = oc.meta(
      openapi({
        path: '/injection',
      }),
    )

    let req: ExpressRequest

    @Controller()
    class ImplController {
      @Implement({ contract })
      injection(@Req() request: any) {
        return {
          contract: implement(contract).handler(() => {
            req = request
          }),
        }
      }
    }

    const moduleRef = await Test.createTestingModule({
      controllers: [ImplController],
    }).compile()

    const app = moduleRef.createNestApplication()
    await app.init()

    const res = await supertest(app.getHttpServer()).post('/injection')
    expect(res.status).toBe(200)

    expect(req!.method).toBe('POST')
    expect(req!.url).toBe('/injection')
  })

  it('router-based implementation skips null and undefined contract entries', async () => {
    const ping = oc.meta(openapi({ path: '/ping' }))
    const nestedPing = oc.meta(openapi({ path: '/nested/ping' }))
    const contract: any = {
      ping,
      missing: undefined,
      empty: null,
      nested: { ping: nestedPing, missing: undefined, empty: null },
    }

    @Controller()
    class ImplController {
      @Implement(contract)
      sparse() {
        return {
          ping: implement(ping).handler(() => 'pong'),
          nested: { ping: implement(nestedPing).handler(() => 'nested pong') },
        }
      }
    }

    expect(Object.getOwnPropertyNames(ImplController.prototype)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/_(missing|empty)/)]),
    )

    const moduleRef = await Test.createTestingModule({
      controllers: [ImplController],
    }).compile()

    const app = moduleRef.createNestApplication()
    await app.init()

    const res = await supertest(app.getHttpServer()).post('/ping')
    expect(res.status).toBe(200)
    expect(res.text).toContain('pong')

    const nestedRes = await supertest(app.getHttpServer()).post('/nested/ping')
    expect(nestedRes.status).toBe(200)
    expect(nestedRes.text).toContain('nested pong')
  })

  it('router-based implementation controller can handle conflict method names and reflect all metadata on new methods regardless of decorator order', async () => {
    const contract = {
      ping: oc.meta(openapi({ path: '/ping' })),
      pong: oc.meta(openapi({ path: '/pong' })),
    }

    // custom decorator metadata keyed by method name, like some third-party decorators use
    const Meta =
      (key: string): MethodDecorator =>
      (target, propertyKey) => {
        Reflect.defineMetadata(key, 'value', target, propertyKey)
      }

    const handlerMeta = vi.fn()

    class MetaGuard implements CanActivate {
      canActivate(ctx: ExecutionContext) {
        const reflector = new Reflector()
        handlerMeta(
          reflector.get('above', ctx.getHandler()),
          reflector.get('below', ctx.getHandler()),
        )
        return true
      }
    }

    @Controller()
    @UseGuards(MetaGuard)
    class ImplController {
      @SetMetadata('above', 'above-value')
      @Meta('orpc:above')
      @Implement(contract)
      @Meta('orpc:below')
      @SetMetadata('below', 'below-value')
      router(@Req() req: ExpressRequest) {
        return {
          ping: implement(contract.ping).handler(() => `ping:${req.url}`),
          pong: implement(contract.pong).handler(() => `pong:${req.url}`),
        }
      }

      // conflict method names happens
      router_ping() {}
      router_ping_0() {}
      router_ping_1() {}
    }

    const moduleRef = await Test.createTestingModule({
      controllers: [ImplController],
    }).compile()

    const app = moduleRef.createNestApplication()
    await app.init()

    const pingRes = await supertest(app.getHttpServer()).post('/ping')
    expect(pingRes.status).toBe(200)
    expect(pingRes.body).toEqual('ping:/ping')

    const pongRes = await supertest(app.getHttpServer()).post('/pong')
    expect(pongRes.status).toBe(200)
    expect(pongRes.body).toEqual('pong:/pong')

    // @SetMetadata from both sides of @Implement is visible on the runtime handlers
    expect(handlerMeta).toHaveBeenCalledTimes(2)
    expect(handlerMeta).toHaveBeenNthCalledWith(1, 'above-value', 'below-value')
    expect(handlerMeta).toHaveBeenNthCalledWith(2, 'above-value', 'below-value')

    const controller = app.get(ImplController)

    for (const key of ['orpc:above', 'orpc:below']) {
      expect(Reflect.getMetadata(key, controller, 'router_ping_2')).toEqual('value')
      expect(Reflect.getMetadata(key, controller, 'router_pong')).toEqual('value')
    }
  })

  describe('router-based implementation applies method-level guards to synthesized methods', () => {
    const contract = {
      ping: oc.meta(openapi({ path: '/guarded/ping' })),
      nested: {
        pong: oc.meta(openapi({ path: '/guarded/pong' })),
      },
    }

    const canActivate = vi.fn((ctx: ExecutionContext) => {
      return ctx.switchToHttp().getRequest().headers.authorization === 'valid-token'
    })

    class AuthGuard implements CanActivate {
      canActivate = canActivate
    }

    const router = () => ({
      ping: implement(contract.ping).handler(() => {}),
      nested: {
        pong: implement(contract.nested.pong).handler(() => {}),
      },
    })

    @Controller()
    class GuardAboveController {
      @UseGuards(AuthGuard)
      @Implement(contract)
      router() {
        return router()
      }
    }

    @Controller()
    class GuardBelowController {
      @Implement(contract)
      @UseGuards(AuthGuard)
      router() {
        return router()
      }
    }

    describe.each([
      [GuardAboveController, '@UseGuards above @Implement'],
      [GuardBelowController, '@UseGuards below @Implement'],
    ] as const)('order: $1', async (Controller, _) => {
      const moduleRef = await Test.createTestingModule({
        controllers: [Controller],
      }).compile()

      const app = moduleRef.createNestApplication()
      await app.init()

      it('rejects or allows based on the request header', async () => {
        expect((await supertest(app.getHttpServer()).post('/guarded/ping')).status).toBe(403)
        expect((await supertest(app.getHttpServer()).post('/guarded/pong')).status).toBe(403)

        expect(
          (
            await supertest(app.getHttpServer())
              .post('/guarded/ping')
              .set('authorization', 'valid-token')
          ).status,
        ).toBe(200)
        expect(
          (
            await supertest(app.getHttpServer())
              .post('/guarded/pong')
              .set('authorization', 'valid-token')
          ).status,
        ).toBe(200)

        expect(canActivate).toHaveBeenCalledTimes(4)
      })
    })
  })

  describe('@Implement keeps decorators around a method-replacing decorator', () => {
    const contract = {
      ping: oc.meta(openapi({ path: '/wrapped/ping' })),
      nested: {
        pong: oc.meta(openapi({ path: '/wrapped/pong' })),
      },
    }

    const router = () => ({
      ping: implement(contract.ping).handler(() => 'ping'),
      nested: {
        pong: implement(contract.nested.pong).handler(() => 'pong'),
      },
    })

    const paths = ['/wrapped/ping', '/wrapped/pong']

    const wrapperCalled = vi.fn()

    const wrapMethod = (original: any, copyMetadata: boolean): any => {
      const wrapped = function (this: unknown, ...args: unknown[]) {
        wrapperCalled()
        return original.apply(this, args)
      }

      if (copyMetadata) {
        for (const key of Reflect.getOwnMetadataKeys(original)) {
          Reflect.defineMetadata(key, Reflect.getOwnMetadata(key, original), wrapped)
        }
      }

      return wrapped
    }

    const InPlaceWrap = (): MethodDecorator => (_target, _key, descriptor) => {
      descriptor.value = wrapMethod(descriptor.value, true)
    }

    const NewDescriptorWrap = (): MethodDecorator => (_target, _key, descriptor) => {
      return { ...descriptor, value: wrapMethod(descriptor.value, true) }
    }

    const NonCopyingWrap = (): MethodDecorator => (_target, _key, descriptor) => {
      descriptor.value = wrapMethod(descriptor.value, false)
    }

    const guardCalls = vi.fn()

    const recordingGuard = (name: string): CanActivate => ({
      canActivate() {
        guardCalls(name)
        return true
      },
    })

    class DenyGuard implements CanActivate {
      canActivate() {
        return false
      }
    }

    const handlerMeta = vi.fn()

    class MetaGuard implements CanActivate {
      canActivate(ctx: ExecutionContext) {
        const reflector = new Reflector()
        handlerMeta(
          reflector.get('above', ctx.getHandler()),
          reflector.get('below', ctx.getHandler()),
          reflector.get('roles', ctx.getHandler()),
          reflector.get('cleared', ctx.getHandler()),
        )
        return true
      }
    }

    const createServer = async (controller: new () => unknown) => {
      const moduleRef = await Test.createTestingModule({
        controllers: [controller],
      }).compile()

      const app = moduleRef.createNestApplication()
      await app.init()

      return app.getHttpServer()
    }

    describe.each([
      ['a wrapper mutating the descriptor', InPlaceWrap],
      ['a wrapper returning a new descriptor', NewDescriptorWrap],
      ['a wrapper that does not copy metadata', NonCopyingWrap],
    ] as const)('with %s', (_, Wrap) => {
      it('runs guards from both sides of the wrapper in decorator order', async () => {
        @Controller()
        class ImplController {
          @UseGuards(recordingGuard('above'))
          @Wrap()
          @UseGuards(recordingGuard('below'))
          @Implement(contract)
          router() {
            return router()
          }
        }

        const server = await createServer(ImplController)

        for (const path of paths) {
          guardCalls.mockClear()

          expect((await supertest(server).post(path)).status).toBe(200)
          expect(guardCalls.mock.calls).toEqual([['below'], ['above']])
        }
      })

      it('exposes @SetMetadata from both sides of the wrapper and lets the outermost value win', async () => {
        @Controller()
        @UseGuards(MetaGuard)
        class ImplController {
          @SetMetadata('above', 'above-value')
          @SetMetadata('roles', ['admin'])
          @SetMetadata('cleared', undefined)
          @Wrap()
          @SetMetadata('cleared', 'below-value')
          @SetMetadata('roles', ['user'])
          @SetMetadata('below', 'below-value')
          @Implement(contract)
          router() {
            return router()
          }
        }

        const server = await createServer(ImplController)

        for (const path of paths) {
          handlerMeta.mockClear()

          expect((await supertest(server).post(path)).status).toBe(200)
          expect(handlerMeta).toHaveBeenCalledExactlyOnceWith(
            'above-value',
            'below-value',
            ['admin'],
            undefined,
          )
        }
      })

      it('keeps guards when their metadata key is set to undefined on the other side of the wrapper', async () => {
        @Controller()
        class ImplController {
          @SetMetadata('__guards__', undefined)
          @Wrap()
          @UseGuards(recordingGuard('below'))
          @Implement(contract)
          router() {
            return router()
          }
        }

        const server = await createServer(ImplController)

        for (const path of paths) {
          guardCalls.mockClear()

          expect((await supertest(server).post(path)).status).toBe(200)
          expect(guardCalls.mock.calls).toEqual([['below']])
        }
      })

      it('calls the wrapper and returns the procedure output on every route', async () => {
        @Controller()
        class ImplController {
          @Wrap()
          @Implement(contract)
          router() {
            return router()
          }
        }

        const server = await createServer(ImplController)

        const pingRes = await supertest(server).post('/wrapped/ping')
        expect(pingRes.status).toBe(200)
        expect(pingRes.body).toEqual('ping')
        expect(wrapperCalled).toHaveBeenCalledTimes(1)

        const pongRes = await supertest(server).post('/wrapped/pong')
        expect(pongRes.status).toBe(200)
        expect(pongRes.body).toEqual('pong')
        expect(wrapperCalled).toHaveBeenCalledTimes(2)
      })
    })

    it.each([
      ['a wrapper mutating the descriptor', InPlaceWrap],
      ['a wrapper returning a new descriptor', NewDescriptorWrap],
    ] as const)('procedure-based implementation applies a guard above %s', async (_, Wrap) => {
      @Controller()
      class ImplController {
        @UseGuards(DenyGuard)
        @Wrap()
        @Implement(contract.ping)
        ping() {
          return router().ping
        }
      }

      const server = await createServer(ImplController)

      expect((await supertest(server).post('/wrapped/ping')).status).toBe(403)
    })
  })

  describe('router-based implementation applies method-level interceptors to synthesized methods', () => {
    const contract = {
      ping: oc.meta(openapi({ path: '/intercepted/ping' })),
      nested: {
        pong: oc.meta(openapi({ path: '/intercepted/pong' })),
      },
    }

    const intercepted: unknown[] = []

    beforeEach(() => {
      intercepted.length = 0
    })

    const intercept = vi.fn((ctx: ExecutionContext, next: CallHandler) => {
      return next.handle().pipe(tap((value) => intercepted.push(value)))
    })

    class SpyInterceptor implements NestInterceptor {
      intercept = intercept
    }

    const router = () => ({
      ping: implement(contract.ping).handler(() => 'pong'),
      nested: {
        pong: implement(contract.nested.pong).handler(() => 'peng'),
      },
    })

    @Controller()
    class InterceptorAboveController {
      @UseInterceptors(SpyInterceptor)
      @Implement(contract)
      router() {
        return router()
      }
    }

    @Controller()
    class InterceptorBelowController {
      @Implement(contract)
      @UseInterceptors(SpyInterceptor)
      router() {
        return router()
      }
    }

    describe.each([
      [InterceptorAboveController, '@UseInterceptors above @Implement'],
      [InterceptorBelowController, '@UseInterceptors below @Implement'],
    ] as const)('order: $1', async (Controller, order) => {
      const moduleRef = await Test.createTestingModule({
        controllers: [Controller],
      }).compile()

      const app = moduleRef.createNestApplication()
      await app.init()

      it('runs the interceptor on synthesized methods following decorator order', async () => {
        const pingRes = await supertest(app.getHttpServer()).post('/intercepted/ping')
        expect(pingRes.status).toBe(200)
        expect(pingRes.body).toEqual('pong')

        const pongRes = await supertest(app.getHttpServer()).post('/intercepted/pong')
        expect(pongRes.status).toBe(200)
        expect(pongRes.body).toEqual('peng')

        expect(intercept).toHaveBeenCalledTimes(2)

        if (order === '@UseInterceptors above @Implement') {
          // evaluates after @Implement, so it runs inside ImplementInterceptor and observes the raw procedures
          expect(intercepted).toHaveLength(2)
          intercepted.forEach((value) => expect(value).toBeInstanceOf(Procedure))
        } else {
          // evaluates before @Implement, so it runs outside ImplementInterceptor and observes the encoded responses
          expect(intercepted).toEqual(['"pong"', '"peng"'])
        }
      })
    })
  })

  describe('procedure-based implementation applies method-level interceptors following decorator order', () => {
    const contract = oc.meta(openapi({ path: '/intercepted/procedure' }))

    const intercepted: unknown[] = []

    beforeEach(() => {
      intercepted.length = 0
    })

    const intercept = vi.fn((ctx: ExecutionContext, next: CallHandler) => {
      return next.handle().pipe(tap((value) => intercepted.push(value)))
    })

    class SpyInterceptor implements NestInterceptor {
      intercept = intercept
    }

    @Controller()
    class InterceptorAboveController {
      @UseInterceptors(SpyInterceptor)
      @Implement(contract)
      procedure() {
        return implement(contract).handler(() => 'pong')
      }
    }

    @Controller()
    class InterceptorBelowController {
      @Implement(contract)
      @UseInterceptors(SpyInterceptor)
      procedure() {
        return implement(contract).handler(() => 'pong')
      }
    }

    describe.each([
      [InterceptorAboveController, '@UseInterceptors above @Implement'],
      [InterceptorBelowController, '@UseInterceptors below @Implement'],
    ] as const)('order: $1', async (Controller, order) => {
      const moduleRef = await Test.createTestingModule({
        controllers: [Controller],
      }).compile()

      const app = moduleRef.createNestApplication()
      await app.init()

      it('runs the interceptor following decorator order', async () => {
        const res = await supertest(app.getHttpServer()).post('/intercepted/procedure')
        expect(res.status).toBe(200)
        expect(res.body).toEqual('pong')

        expect(intercept).toHaveBeenCalledTimes(1)

        if (order === '@UseInterceptors above @Implement') {
          // evaluates after @Implement, so it runs inside ImplementInterceptor and observes the raw procedure
          expect(intercepted).toHaveLength(1)
          expect(intercepted[0]).toBeInstanceOf(Procedure)
        } else {
          // evaluates before @Implement, so it runs outside ImplementInterceptor and observes the encoded response
          expect(intercepted).toEqual(['"pong"'])
        }
      })
    })
  })

  it('should support lazy router/procedure in router-based implementation controller', async () => {
    const contract = oc.meta(
      openapi({
        path: '/lazy',
      }),
    )

    @Controller()
    class ImplController {
      @Implement({ lazy: { contract } })
      injection() {
        return {
          lazy: os.lazy(async () => ({
            default: {
              contract: os.lazy(() =>
                Promise.resolve({
                  default: implement(contract).handler(() => {}),
                }),
              ),
            },
          })),
        }
      }
    }

    const moduleRef = await Test.createTestingModule({
      controllers: [ImplController],
    }).compile()

    const app = moduleRef.createNestApplication()
    await app.init()

    const res = await supertest(app.getHttpServer()).post('/lazy')
    expect(res.status).toBe(200)
  })

  it('can custom request parser with toNestStandardLazyRequest option', async () => {
    const contract = oc.meta(
      openapi({
        path: '/parser/{param}',
        inputStructure: 'detailed',
      }),
    )

    const handler = vi.fn(({ input }) => input)

    @Controller()
    class ImplController {
      @Implement(contract)
      moduleConfig() {
        return implement(contract).handler(handler)
      }
    }

    const toNestStandardLazyRequest = vi.fn(
      () =>
        ({
          url: '/test',
          method: 'POST',
          headers: {},
          resolveBody: async () => '__OVERRIDED__',
          params: { param: '__PARAM__' },
        }) satisfies NestStandardLazyRequest,
    )

    const moduleRef = await Test.createTestingModule({
      controllers: [ImplController],
      imports: [
        ORPCModule.forRoot({
          toNestStandardLazyRequest,
        }),
      ],
    }).compile()

    const app = moduleRef.createNestApplication()
    await app.init()

    const res = await supertest(app.getHttpServer()).post('/parser/value')

    expect(res.statusCode).toEqual(200)
    expect(res.body).toMatchObject({
      body: '__OVERRIDED__',
      params: {
        param: '__PARAM__',
      },
    })

    expect(toNestStandardLazyRequest).toHaveBeenCalledTimes(1)
    expect(toNestStandardLazyRequest).toHaveBeenCalledWith(
      expect.objectContaining({ url: '/parser/value' }),
      expect.objectContaining({ end: expect.any(Function) }),
    )
  })

  it('ignores contract rest params when custom request parser provides no wildcard param', async () => {
    const contract = oc.meta(
      openapi({
        path: '/parser-rest/{+rest}',
        inputStructure: 'detailed',
      }),
    )

    @Controller()
    class ImplController {
      @Implement(contract)
      parserRest() {
        return implement(contract).handler(({ input }) => (input as any).params)
      }
    }

    const moduleRef = await Test.createTestingModule({
      controllers: [ImplController],
      imports: [
        ORPCModule.forRoot({
          toNestStandardLazyRequest: () =>
            ({
              url: '/parser-rest/value',
              method: 'POST',
              headers: {},
              resolveBody: async () => undefined,
              params: { other: '__OTHER__' },
            }) satisfies NestStandardLazyRequest,
        }),
      ],
    }).compile()

    const app = moduleRef.createNestApplication()
    await app.init()

    const res = await supertest(app.getHttpServer()).post('/parser-rest/some/value')

    expect(res.statusCode).toEqual(200)
    expect(res.body).toEqual({ other: '__OTHER__' })
  })

  it('procedure path[] should use meta.path or fall back to empty', async () => {
    const contract = {
      without: oc.meta(
        openapi({
          path: '/path/without',
        }),
      ),
      with: oc
        .meta(
          openapi({
            path: '/path/with',
          }),
        )
        .meta(meta.path(['use', 'this', 'path'])),
    }

    @Controller()
    class ImplController {
      @Implement(contract)
      path() {
        return {
          without: implement(contract.without).handler(({ path }) => path),
          with: implement(contract.with).handler(({ path }) => path),
        }
      }
    }

    const interceptor = vi.fn(({ next }) => next())

    const moduleRef = await Test.createTestingModule({
      controllers: [ImplController],
      imports: [
        ORPCModule.forRoot({
          interceptors: [interceptor],
        }),
      ],
    }).compile()

    const app = moduleRef.createNestApplication()
    await app.init()

    const res1 = await supertest(app.getHttpServer()).post('/path/without')
    expect(res1.status).toEqual(200)
    expect(res1.body).toEqual([])

    const res2 = await supertest(app.getHttpServer()).post('/path/with')
    expect(res2.status).toEqual(200)
    expect(res2.body).toEqual(['use', 'this', 'path'])

    expect(interceptor).toHaveBeenCalledTimes(2)
    expect(interceptor).toHaveBeenNthCalledWith(1, expect.objectContaining({ path: [] }))
    expect(interceptor).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ path: ['use', 'this', 'path'] }),
    )
  })

  it('should work with Fastify cookie plugin', async () => {
    const contract = oc
      .meta(
        openapi({
          path: '/cookie',
          outputStructure: 'detailed',
        }),
      )
      .input(z.object({ cookie: z.string() }))

    @Controller()
    class ImplController {
      @Implement(contract)
      cookie(@Res({ passthrough: true }) reply: FastifyReply) {
        return implement(contract).handler(({ input }) => {
          reply.setCookie('cookie', input.cookie)

          return {
            headers: {
              'x-input-cookie': input.cookie,
            },
          }
        })
      }
    }

    const moduleRef = await Test.createTestingModule({
      controllers: [ImplController],
    }).compile()

    const adapter = new FastifyAdapter()
    adapter.register(FastifyCookie as any)
    const app = moduleRef.createNestApplication(adapter)
    await app.init()
    await app.getHttpAdapter().getInstance().ready()

    const res = await supertest(app.getHttpServer()).post('/cookie').send({ cookie: 'test' })
    expect(res.status).toBe(200)
    expect(res.headers['set-cookie']).toBeDefined()
    expect(res.headers['set-cookie']![0]).toContain('cookie=test')
    expect(res.headers['x-input-cookie']).toBe('test')

    await app.close()
  })

  describe('handler plugins from ORPCModule take effect during input decoding', () => {
    const contract = oc
      .meta(openapi({ method: 'POST', path: '/request-limit' }))
      .input(z.object({ value: z.string() }))

    @Controller()
    class ImplController {
      @Implement(contract)
      requestLimit() {
        return implement(contract).handler(({ input }) => input.value)
      }
    }

    describe.each([
      ['express adapter', undefined],
      ['fastify adapter', new FastifyAdapter()],
      ['node adapter', new NodeAdapter()],
    ] as const)('with %s', async (_, adapter) => {
      const moduleRef = await Test.createTestingModule({
        controllers: [ImplController],
        imports: [
          ORPCModule.forRoot({
            plugins: [new RequestLimitHandlerPlugin({ maxBodySize: 10 })],
          }),
        ],
      }).compile()

      const app = moduleRef.createNestApplication(adapter as any)
      await app.init()

      if (adapter instanceof FastifyAdapter) {
        await app.getHttpAdapter().getInstance().ready()
      }

      it('rejects a request whose content length exceeds the limit', async () => {
        const res = await supertest(app.getHttpServer())
          .post('/request-limit')
          .send({ value: 'over limit' })

        expect(res.statusCode).toEqual(413)
        expect(res.body).toMatchObject({ code: 'PAYLOAD_TOO_LARGE' })
      })
    })
  })
})

describe('catch-all exception filter', () => {
  const contract = oc.meta(openapi({ path: '/catch-all' }))

  const handler = vi.fn()

  @Controller()
  class ImplController {
    @Implement(contract)
    error() {
      return implement(contract).handler(handler)
    }
  }

  @Catch()
  class CatchEverythingFilter extends BaseExceptionFilter {
    override catch(exception: unknown, host: ArgumentsHost) {
      if (exception instanceof ORPCHttpException) {
        super.catch(exception, host)
        return
      }

      this.applicationRef!.reply(host.switchToHttp().getResponse(), { custom: true }, 500)
    }
  }

  describe.each([
    ['express adapter', undefined],
    ['fastify adapter', new FastifyAdapter()],
    ['node adapter', new NodeAdapter()],
  ] as const)('with %s', async (_, adapter) => {
    const routingInterceptor = vi.fn(({ next }) => next())
    const moduleRef = await Test.createTestingModule({
      controllers: [ImplController],
      imports: [ORPCModule.forRoot({ routingInterceptors: [routingInterceptor] })],
    }).compile()

    const app = moduleRef.createNestApplication(adapter as any)
    app.useGlobalFilters(new CatchEverythingFilter(app.getHttpAdapter()))
    await app.init()

    if (adapter instanceof FastifyAdapter) {
      await app.getHttpAdapter().getInstance().ready()
    }

    afterAll(async () => {
      await app.close()
    })

    it('can pass ORPCHttpException through to keep the oRPC error response', async () => {
      const error = new ORPCError('NOT_FOUND', { data: 'test data' })
      handler.mockRejectedValueOnce(error)

      const res = await supertest(app.getHttpServer()).post('/catch-all')

      expect(res.statusCode).toEqual(404)
      expect(res.body).toEqual(error.toJSON())
    })

    it('still handles other exceptions', async () => {
      routingInterceptor.mockRejectedValueOnce(new Error('not an oRPC error response'))

      const res = await supertest(app.getHttpServer()).post('/catch-all')

      expect(res.statusCode).toEqual(500)
      expect(res.body).toEqual({ custom: true })
    })
  })
})

describe('oRPCExceptionFilter', () => {
  const contract = oc
    .meta(openapi({ method: 'POST', path: '/exception-filter' }))
    .input(z.object({ value: z.string() }))

  const handler = vi.fn(() => 'ok')
  const canActivate = vi.fn((_ctx: ExecutionContext): boolean => true)
  const loggerError = vi.spyOn(Logger.prototype, 'error')

  beforeEach(() => {
    loggerError.mockReset().mockImplementation(() => {})
  })

  afterAll(() => {
    loggerError.mockRestore()
  })

  class TestGuard implements CanActivate {
    canActivate(ctx: ExecutionContext) {
      return canActivate(ctx)
    }
  }

  @Controller()
  class ImplController {
    @UseGuards(TestGuard)
    @Implement(contract)
    exceptionFilter() {
      return implement(contract).handler(handler)
    }
  }

  describe.each([
    ['express adapter', undefined],
    ['fastify adapter', new FastifyAdapter({ bodyLimit: 30 })],
    ['node adapter', new NodeAdapter()],
  ] as const)('with %s', async (_, adapter) => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ImplController],
      imports: [ORPCModule.forRoot({})],
      providers: [{ provide: APP_FILTER, useClass: ORPCExceptionFilter }],
    }).compile()

    const app = moduleRef.createNestApplication(adapter as any)

    if (!(adapter instanceof FastifyAdapter)) {
      ;(app as any).useBodyParser('json', { limit: 30 })
    }

    await app.init()

    if (adapter instanceof FastifyAdapter) {
      await app.getHttpAdapter().getInstance().ready()
    }

    afterAll(async () => {
      await app.close()
    })

    it('encodes an HttpException thrown by a guard', async () => {
      canActivate.mockReturnValueOnce(false)

      const res = await supertest(app.getHttpServer())
        .post('/exception-filter')
        .send({ value: 'test' })

      expect(res.statusCode).toEqual(403)
      expect(res.body).toEqual({
        defined: false,
        code: 'FORBIDDEN',
        message: 'Forbidden resource',
      })
      expect(loggerError).not.toHaveBeenCalled()
    })

    it('encodes an ORPCError thrown by a guard', async () => {
      const error = new ORPCError('UNAUTHORIZED', { data: { reason: 'test' } })
      canActivate.mockImplementationOnce(() => {
        throw error
      })

      const res = await supertest(app.getHttpServer())
        .post('/exception-filter')
        .send({ value: 'test' })

      expect(res.statusCode).toEqual(401)
      expect(res.body).toEqual(error.toJSON())
      expect(loggerError).not.toHaveBeenCalled()
    })

    it('keeps the status of an HttpException without a matching code', async () => {
      canActivate.mockImplementationOnce(() => {
        throw new HttpException('teapot', 418)
      })

      const res = await supertest(app.getHttpServer())
        .post('/exception-filter')
        .send({ value: 'test' })

      expect(res.statusCode).toEqual(418)
      expect(res.body).toEqual({ defined: false, code: 'I_AM_A_TEAPOT', message: 'teapot' })

      canActivate.mockImplementationOnce(() => {
        throw new HttpException('unnamed', 599)
      })

      const res2 = await supertest(app.getHttpServer())
        .post('/exception-filter')
        .send({ value: 'test' })

      expect(res2.statusCode).toEqual(599)
      expect(res2.body).toEqual({ defined: false, code: '599', message: 'unnamed' })
    })

    it('joins the message array of an HttpException', async () => {
      canActivate.mockImplementationOnce(() => {
        throw new BadRequestException(['value is invalid', 'other is required'])
      })

      const res = await supertest(app.getHttpServer())
        .post('/exception-filter')
        .send({ value: 'test' })

      expect(res.statusCode).toEqual(400)
      expect(res.body).toEqual({
        defined: false,
        code: 'BAD_REQUEST',
        message: 'value is invalid, other is required',
      })
    })

    it('encodes a 4xx http-errors error', async () => {
      canActivate.mockImplementationOnce(() => {
        throw Object.assign(new Error('too large'), { status: 413, statusCode: 413, expose: true })
      })

      const res = await supertest(app.getHttpServer())
        .post('/exception-filter')
        .send({ value: 'test' })

      expect(res.statusCode).toEqual(413)
      expect(res.body).toEqual({
        defined: false,
        code: 'PAYLOAD_TOO_LARGE',
        message: 'too large',
      })
    })

    it('hides the message of an http-errors error when expose is false', async () => {
      canActivate.mockImplementationOnce(() => {
        throw Object.assign(new Error('secret'), { status: 413, statusCode: 413, expose: false })
      })

      const res = await supertest(app.getHttpServer())
        .post('/exception-filter')
        .send({ value: 'test' })

      expect(res.statusCode).toEqual(413)
      expect(res.body).toEqual({
        defined: false,
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Payload Too Large',
      })
    })

    it('leaves the response to NestJS once headers are sent', async () => {
      canActivate.mockImplementationOnce((ctx) => {
        const response = ctx.switchToHttp().getResponse()
        const raw = response.raw ?? response
        raw.writeHead(200, { 'content-type': 'text/plain' })
        raw.write('partial')
        throw new HttpException('late', 400)
      })

      const res = await supertest(app.getHttpServer())
        .post('/exception-filter')
        .send({ value: 'test' })

      expect(res.statusCode).toEqual(200)
      expect(res.text).toEqual('partial')
    })

    it('encodes and logs unknown exceptions', async () => {
      const error = new Error('secret')
      canActivate.mockImplementationOnce(() => {
        throw error
      })

      const res = await supertest(app.getHttpServer())
        .post('/exception-filter')
        .send({ value: 'test' })

      expect(res.statusCode).toEqual(500)
      expect(res.body).toEqual({
        defined: false,
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Internal Server Error',
      })
      expect(loggerError).toHaveBeenCalledWith(error)
    })

    it('does not log intrinsic exceptions', async () => {
      canActivate.mockImplementationOnce(() => {
        throw new IntrinsicException('quiet')
      })

      const res = await supertest(app.getHttpServer())
        .post('/exception-filter')
        .send({ value: 'test' })

      expect(res.statusCode).toEqual(500)
      expect(res.body).toMatchObject({ code: 'INTERNAL_SERVER_ERROR' })
      expect(loggerError).not.toHaveBeenCalled()
    })

    it('encodes body parsing errors', async () => {
      const res = await supertest(app.getHttpServer())
        .post('/exception-filter')
        .send({ value: 'x'.repeat(100) })

      expect(res.statusCode).toEqual(413)
      expect(res.body).toMatchObject({ defined: false, code: 'PAYLOAD_TOO_LARGE' })
      expect(handler).not.toHaveBeenCalled()
    })

    it('encodes unmatched routes', async () => {
      const res = await supertest(app.getHttpServer()).post('/not-found')

      expect(res.statusCode).toEqual(404)
      expect(res.body).toMatchObject({ defined: false, code: 'NOT_FOUND' })
    })

    it('passes through oRPC error responses', async () => {
      const res = await supertest(app.getHttpServer())
        .post('/exception-filter')
        .send({ value: 123 })

      expect(res.statusCode).toEqual(400)
      expect(res.body).toMatchObject({ defined: false, code: 'BAD_REQUEST' })
    })
  })

  it('uses error options from ORPCModule', async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ImplController],
      imports: [
        ORPCModule.forRoot({
          errorStatuses: { DENIED: 403, CUSTOM_UNAUTHORIZED: 401 },
          errorResponseBodyEncoder: (error) => ({ type: error.code, detail: error.message }),
          errorResponseContentType: 'application/problem+json',
        }),
      ],
      providers: [{ provide: APP_FILTER, useClass: ORPCExceptionFilter }],
    }).compile()

    const app = moduleRef.createNestApplication()
    await app.init()

    canActivate.mockReturnValueOnce(false)
    const res1 = await supertest(app.getHttpServer())
      .post('/exception-filter')
      .send({ value: 'test' })

    expect(res1.statusCode).toEqual(403)
    expect(res1.headers['content-type']).toContain('application/problem+json')
    expect(JSON.parse(res1.text)).toEqual({ type: 'DENIED', detail: 'Forbidden resource' })

    canActivate.mockImplementationOnce(() => {
      throw new ORPCError('CUSTOM_UNAUTHORIZED')
    })
    const res2 = await supertest(app.getHttpServer())
      .post('/exception-filter')
      .send({ value: 'test' })

    expect(res2.statusCode).toEqual(401)
    expect(res2.headers['content-type']).toContain('application/problem+json')
    expect(JSON.parse(res2.text)).toEqual({
      type: 'CUSTOM_UNAUTHORIZED',
      detail: 'Custom Unauthorized',
    })

    await app.close()
  })

  it('sends a non-object error body', async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ImplController],
      imports: [ORPCModule.forRoot({ errorResponseBodyEncoder: (error) => error.message })],
      providers: [{ provide: APP_FILTER, useClass: ORPCExceptionFilter }],
    }).compile()

    const app = moduleRef.createNestApplication()
    await app.init()

    canActivate.mockReturnValueOnce(false)
    const res = await supertest(app.getHttpServer())
      .post('/exception-filter')
      .send({ value: 'test' })

    expect(res.statusCode).toEqual(403)
    expect(res.body).toEqual('Forbidden resource')

    await app.close()
  })

  it('leaves non-HTTP hosts to their own handler', () => {
    const filter = new ORPCExceptionFilter()
    const host = { getType: () => 'rpc' } as ArgumentsHost

    expect(filter.catch(new ORPCError('BAD_REQUEST'), host)).toBeUndefined()
  })

  it('can be used on a controller, after which other filters run first', async () => {
    class CustomError extends Error {}

    @Catch(CustomError)
    class CustomFilter implements ExceptionFilter {
      catch(_exception: CustomError, host: ArgumentsHost) {
        host.switchToHttp().getResponse().status(422).json({ custom: true })
      }
    }

    @Controller()
    @UseFilters(ORPCExceptionFilter, CustomFilter)
    class FilteredController {
      @UseGuards(TestGuard)
      @Implement(contract)
      exceptionFilter() {
        return implement(contract).handler(handler)
      }
    }

    @Controller()
    class OtherController {
      @Get('/other')
      other() {
        throw new HttpException('other', 400)
      }
    }

    const moduleRef = await Test.createTestingModule({
      controllers: [FilteredController, OtherController],
    }).compile()

    const app = moduleRef.createNestApplication()
    await app.init()

    canActivate.mockReturnValueOnce(false)
    const res1 = await supertest(app.getHttpServer())
      .post('/exception-filter')
      .send({ value: 'test' })

    expect(res1.statusCode).toEqual(403)
    expect(res1.body).toEqual({ defined: false, code: 'FORBIDDEN', message: 'Forbidden resource' })

    const res2 = await supertest(app.getHttpServer()).get('/other')

    expect(res2.statusCode).toEqual(400)
    expect(res2.body).toEqual({ statusCode: 400, message: 'other' })

    canActivate.mockImplementationOnce(() => {
      throw new CustomError()
    })
    const res3 = await supertest(app.getHttpServer())
      .post('/exception-filter')
      .send({ value: 'test' })

    expect(res3.statusCode).toEqual(422)
    expect(res3.body).toEqual({ custom: true })

    await app.close()
  })

  it('works without ORPCModule', async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ImplController],
      providers: [{ provide: APP_FILTER, useClass: ORPCExceptionFilter }],
    }).compile()

    const app = moduleRef.createNestApplication()
    await app.init()

    canActivate.mockReturnValueOnce(false)
    const res = await supertest(app.getHttpServer())
      .post('/exception-filter')
      .send({ value: 'test' })

    expect(res.statusCode).toEqual(403)
    expect(res.body).toMatchObject({ code: 'FORBIDDEN' })

    await app.close()
  })
})
