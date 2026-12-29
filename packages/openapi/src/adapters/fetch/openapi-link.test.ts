import { createORPCClient, ORPCError } from '@orpc/client'
import type { StandardLinkPlugin } from '@orpc/client/standard'
import { ResponseValidationLinkPlugin } from '@orpc/contract/plugins'
import type { AnyProcedure } from '@orpc/server'
import { os } from '@orpc/server'
import * as z from 'zod'

import { openapi } from '../../meta'
import { OpenAPIHandler } from './openapi-handler'
import { OpenAPILink } from './openapi-link'

function createRoundTripClient(router: Record<string, AnyProcedure>): any {
  const handler = new OpenAPIHandler(router)

  return createORPCClient(
    new OpenAPILink(router, {
      origin: 'http://localhost:3000',
      fetch: async (url, init) => (await handler.handle(new Request(url, init))).response!,
    }),
  )
}

describe('openapiLink', () => {
  const date = new Date('2024-01-02T03:04:05.000Z')
  const blob = new Blob(['hello'], { type: 'text/plain' })

  const router = {
    get: os.meta(openapi({ method: 'GET', path: '/ping/{pong}' })).handler(({ input }) => input),
    post: os.handler(({ input }) => input),
    query: os.meta(openapi({ method: 'QUERY', path: '/query' })).handler(({ input }) => input),
    redirect: os
      .meta(
        openapi({
          method: 'GET',
          path: '/redirect',
          successStatus: 307,
          outputStructure: 'detailed',
        }),
      )
      .handler(() => ({ headers: { location: 'https://orpc.dev' } })),
  }

  const handler = new OpenAPIHandler(router)

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('calls a GET OpenAPI endpoint through fetch transport', async () => {
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      const request = new Request(url, init)
      const { matched, response } = await handler.handle(request, {
        prefix: '/api',
      })

      if (!matched || !response) {
        throw new Error('No procedure match')
      }

      return response
    })

    const client = createORPCClient(
      new OpenAPILink(router, {
        fetch,
        origin: 'http://localhost:3000',
        url: '/api',
      }),
    ) as any

    await expect(
      client.get({
        pong: 'pong',
        a: 1,
        nested: {
          date,
          arr: [3, date],
        },
      }),
    ).resolves.toEqual({
      pong: 'pong',
      a: '1',
      nested: {
        date: date.toISOString(),
        arr: ['3', date.toISOString()],
      },
    })

    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('http://localhost:3000/api/ping/pong'),
      expect.objectContaining({
        method: 'GET',
      }),
      expect.objectContaining({ context: {} }),
      ['get'],
    )
  })

  it('calls a POST OpenAPI endpoint with JSON payloads', async () => {
    const client = createORPCClient(
      new OpenAPILink(router, {
        origin: 'http://localhost:3000',
        url: '/api',
        fetch: async (url, init) => {
          const request = new Request(url, init)
          const { matched, response } = await handler.handle(request, {
            prefix: '/api',
          })

          if (!matched || !response) {
            throw new Error('No procedure match')
          }

          return response
        },
      }),
    ) as any

    await expect(
      client.post({
        a: 1,
        b: 2,
        nested: {
          date,
          arr: [3, date],
        },
      }),
    ).resolves.toEqual({
      a: 1,
      b: 2,
      nested: {
        date: date.toISOString(),
        arr: [3, date.toISOString()],
      },
    })
  })

  it('calls a QUERY OpenAPI endpoint with body-encoded input', async () => {
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      const request = new Request(url, init)

      await expect(request.clone().json()).resolves.toEqual({ search: 'earth' })

      const { matched, response } = await handler.handle(request, {
        prefix: '/api',
      })

      if (!matched || !response) {
        throw new Error('No procedure match')
      }

      return response
    })

    const client = createORPCClient(
      new OpenAPILink(router, {
        fetch,
        origin: 'http://localhost:3000',
        url: '/api',
      }),
    ) as any

    await expect(client.query({ search: 'earth' })).resolves.toEqual({ search: 'earth' })

    expect(fetch).toHaveBeenCalledWith(
      'http://localhost:3000/api/query',
      expect.objectContaining({ method: 'QUERY' }),
      expect.objectContaining({ context: {} }),
      ['query'],
    )
  })

  it('calls a POST OpenAPI endpoint with multipart payloads', async () => {
    const client = createORPCClient(
      new OpenAPILink(router, {
        origin: 'http://localhost:3000',
        url: '/api',
        fetch: async (url, init) => {
          const request = new Request(url, init)
          const { matched, response } = await handler.handle(request, {
            prefix: '/api',
          })

          if (!matched || !response) {
            throw new Error('No procedure match')
          }

          return response
        },
      }),
    ) as any

    await expect(
      client.post({
        a: 1,
        nested: {
          date,
          arr: [3, date],
        },
        blob,
      }),
    ).resolves.toEqual({
      a: '1',
      nested: {
        date: date.toISOString(),
        arr: ['3', date.toISOString()],
      },
      blob: expect.any(File),
    })
  })

  describe.each(['form-data', 'url-search-params'] as const)('body hint %s', (hint) => {
    const body = { a: 1, b: ['x'], c: { d: date } }
    const received = { a: '1', b: ['x'], c: { d: date.toISOString() } }

    it('round-trips a compact body', async () => {
      const client = createRoundTripClient({
        echo: os
          .meta(openapi({ path: '/echo/{id}', requestBodyHint: hint, responseBodyHint: hint }))
          .handler(({ input }) => input),
      })

      await expect(client.echo({ id: '1', ...body })).resolves.toEqual({ id: '1', ...received })
    })

    it('round-trips a detailed body', async () => {
      const client = createRoundTripClient({
        echo: os
          .meta(
            openapi({
              requestBodyHint: hint,
              responseBodyHint: hint,
              inputStructure: 'detailed',
              outputStructure: 'detailed',
            }),
          )
          .handler(({ input }: { input: any }) => ({ body: input.body })),
      })

      await expect(client.echo({ body })).resolves.toMatchObject({ body: received })
    })

    it('sends an undefined request body as an empty object', async () => {
      const client = createRoundTripClient({
        ping: os.meta(openapi({ requestBodyHint: hint })).handler(({ input }) => ({ input })),
      })

      await expect(client.ping()).resolves.toEqual({ input: {} })
    })

    it('still answers an error as JSON', async () => {
      const client = createRoundTripClient({
        fail: os.meta(openapi({ responseBodyHint: hint })).handler(() => {
          throw new ORPCError('CONFLICT')
        }),
      })

      await expect(client.fail()).rejects.toMatchObject({ code: 'CONFLICT' })
    })
  })

  it('round-trips files with the form-data hint', async () => {
    const client = createRoundTripClient({
      upload: os
        .meta(openapi({ requestBodyHint: 'form-data', responseBodyHint: 'form-data' }))
        .handler(({ input }) => input),
    })

    await expect(client.upload({ name: 'a', file: blob })).resolves.toEqual({
      name: 'a',
      file: expect.any(File),
    })
  })

  it('supports standard link plugins', async () => {
    const plugin: StandardLinkPlugin<any> = {
      name: 'test',
      init() {
        return {
          transportInterceptors: [
            async () => ({
              status: 200,
              headers: {},
              resolveBody: async () => 'intercepted',
            }),
          ],
        }
      },
    }

    const client = createORPCClient(
      new OpenAPILink(router, {
        plugins: [plugin],
      }),
    ) as any

    await expect(client.post('ignored')).resolves.toBe('intercepted')
  })

  it('follows redirects by default', async () => {
    const fetch = vi.fn(
      async (_url: string, _init: RequestInit) =>
        new Response('"ok"', { headers: { 'content-type': 'application/json' } }),
    )

    const client = createORPCClient(
      new OpenAPILink(router, {
        fetch,
        origin: 'http://localhost:3000',
        url: '/api',
      }),
    ) as any

    await expect(client.get({ pong: 'pong' })).resolves.toBe('ok')

    const [url, init] = fetch.mock.calls[0]!
    expect(init).not.toHaveProperty('redirect')
    expect(new Request(url, init).redirect).toBe('follow')
  })

  it('reflects redirect responses when fetch is overridden with `redirect: manual`', async () => {
    const client = createORPCClient(
      new OpenAPILink(router, {
        origin: 'http://localhost:3000',
        url: '/api',
        fetch: async (url, init) => {
          const request = new Request(url, { ...init, redirect: 'manual' })
          expect(request.redirect).toBe('manual')

          const { matched, response } = await handler.handle(request, {
            prefix: '/api',
          })

          if (!matched || !response) {
            throw new Error('No procedure match')
          }

          return response
        },
      }),
    ) as any

    await expect(client.redirect()).resolves.toStrictEqual({
      status: 307,
      headers: expect.objectContaining({ location: 'https://orpc.dev' }),
    })
  })

  it('accepts an empty detailed response when the output body is an exact optional key', async () => {
    const router = {
      remove: os
        .meta(openapi({ successStatus: 204, outputStructure: 'detailed' }))
        .output(z.object({ body: z.object({}).exactOptional() }))
        .handler(() => ({})),
    }
    const handler = new OpenAPIHandler(router)
    const client: any = createORPCClient(
      new OpenAPILink(router, {
        origin: 'http://localhost:3000',
        fetch: async (url, init) => (await handler.handle(new Request(url, init))).response!,
        plugins: [new ResponseValidationLinkPlugin(router)],
      }),
    )

    await expect(client.remove()).resolves.toEqual({})
  })
})
