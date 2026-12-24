import { createORPCClient, ORPCError } from '@orpc/client'
import { os } from '@orpc/server'
import { RethrowHandlerPlugin } from '@orpc/server/plugins'
import type { StandardHandlerPlugin } from '@orpc/server/standard'
import * as z from 'zod'

import { openapi } from '../../meta'
import { OpenAPIHandler } from './openapi-handler'
import { OpenAPILink } from './openapi-link'

describe('openapiHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('accepts context and prefix options in handle method', async () => {
    const contextHandler = new OpenAPIHandler({
      ping: os
        .$context<{ userId: string }>()
        .meta(openapi({ method: 'POST', path: '/ping/pong' }))
        .handler(({ context }) => context.userId),
    })

    const { matched, response } = await contextHandler.handle(
      new Request('https://example.com/api/v1/ping/pong', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ json: null }),
      }),
      {
        context: { userId: 'u_123' },
        prefix: '/api/v1',
      },
    )

    expect(matched).toBe(true)
    expect(response!.status).toBe(200)
    await expect(response!.text()).resolves.toContain('u_123')

    const misMatchPrefixResult = await contextHandler.handle(
      new Request('https://example.com/invalid/ping', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ json: null }),
      }),
      {
        context: { userId: 'u_123' },
        prefix: '/api/v1',
      },
    )

    expect(misMatchPrefixResult.matched).toBe(false)
    expect(misMatchPrefixResult.response).toBeUndefined()
  })

  it('routes an OpenAPILink call with a raw char to its static route, not a dynamic sibling', async () => {
    const router = {
      beta: os.meta(openapi({ method: 'GET', path: '/v1^beta/items' })).handler(() => 'beta'),
      version: os
        .meta(openapi({ method: 'GET', path: '/{version}/items' }))
        .handler(() => 'version'),
    }

    const handler = new OpenAPIHandler(router)

    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      const { matched, response } = await handler.handle(new Request(url, init), { prefix: '/api' })

      if (!matched || !response) {
        throw new Error('No procedure match')
      }

      return response
    })

    const client = createORPCClient<any>(
      new OpenAPILink(router, {
        fetch,
        origin: 'http://localhost:3000',
        url: '/api',
      }),
    )

    await expect(client.beta()).resolves.toBe('beta')
    expect(fetch).toHaveBeenCalledWith(
      'http://localhost:3000/api/v1^beta/items',
      expect.anything(),
      expect.anything(),
      ['beta'],
    )
  })

  it('supports standard handler plugins', async () => {
    const plugin: StandardHandlerPlugin<any> = {
      name: 'test',
      init(options) {
        return {
          ...options,
          routingInterceptors: [
            async () => ({
              matched: true,
              response: { status: 200, headers: {}, body: 'intercepted' },
            }),
          ],
        }
      },
    }

    const handler = new OpenAPIHandler({}, { plugins: [plugin] })

    const { matched, response } = await handler.handle(new Request('https://example.com/test'))

    expect(matched).toBe(true)
    expect(response).toBeInstanceOf(Response)
    expect(response!.status).toBe(200)
    return expect(response!.text()).resolves.toBe('"intercepted"')
  })
})

describe('openapiHandler with absent optional inputs', () => {
  it.each([
    [
      'primitive and json query styles',
      'GET',
      openapi({ method: 'GET', path: '/', queryStyles: { q: 'primitive', filter: 'json' } }),
      z.object({ q: z.string().exactOptional(), filter: z.object({}).exactOptional() }),
    ],
    [
      'detailed params and body',
      'POST',
      openapi({ method: 'POST', path: '/', inputStructure: 'detailed' }),
      z.object({ params: z.object({}).exactOptional(), body: z.object({}).exactOptional() }),
    ],
  ])('accepts an empty request: %s', async (_, method, meta, schema) => {
    const procedure = os
      .meta(meta)
      .input(schema)
      .handler(({ input }) => input)
    const handler = new OpenAPIHandler(procedure)

    const { response } = await handler.handle(new Request('https://example.com/', { method }))

    expect(response!.status).toBe(200)
    await expect(response!.json()).resolves.toEqual({})
  })
})

describe('openapiHandler with RethrowHandlerPlugin', () => {
  const ping = vi.fn()
  const handler = new OpenAPIHandler(
    { ping: os.meta(openapi({ method: 'POST', path: '/ping' })).handler(ping) },
    { plugins: [new RethrowHandlerPlugin({ filter: (error) => !(error instanceof ORPCError) })] },
  )

  it('responds 400 to a malformed body instead of rethrowing it', async () => {
    const { response } = await handler.handle(
      new Request('http://localhost/ping', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{bad',
      }),
    )

    expect(response?.status).toBe(400)
    expect(ping).not.toHaveBeenCalled()
  })
})
