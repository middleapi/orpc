import { oc } from '@orpc/contract'
import * as z from 'zod'

import { os } from './builder'
import { implement } from './implementer'
import { createRouterClient } from './router-client'
import { createRouterFromClient } from './router-from-client'

const contract = {
  ping: oc
    .input(z.object({ value: z.number().transform(String) }))
    .output(z.number().transform(String)),
  nested: {
    pong: oc.errors({ BASE: { data: z.object({ id: z.number().transform((id) => id * 2) }) } }),
  },
}

const pingHandler = vi.fn(({ input }) => Number(input.value))

const remote = implement(contract).$context<{ auth: string }>()
const client = createRouterClient(
  remote.router({
    ping: remote.ping.handler(pingHandler),
    nested: {
      pong: remote.nested.pong.handler(({ errors }) => {
        throw errors.BASE({ data: { id: 1 } })
      }),
    },
  }),
  { context: (clientContext: { auth: string }) => clientContext },
)

beforeEach(() => {
  vi.clearAllMocks()
})

describe('createRouterFromClient', () => {
  const proxied = createRouterClient(createRouterFromClient(contract, client), {
    context: { auth: 'token' },
  })

  it('forwards input, context, signal and lastEventId without validating twice', async () => {
    const controller = new AbortController()

    await expect(
      proxied.ping({ value: 1 }, { signal: controller.signal, lastEventId: '1' }),
    ).resolves.toBe('1')

    expect(pingHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        context: { auth: 'token' },
        signal: controller.signal,
        lastEventId: '1',
      }),
      { value: '1' },
    )
  })

  it('forwards errors without validating them twice', async () => {
    await expect(proxied.nested.pong()).rejects.toMatchObject({
      code: 'BASE',
      defined: true,
      data: { id: 2 },
    })
  })

  it('uses a router as contract, ignoring its handlers and middlewares', async () => {
    const middleware = vi.fn(({ next }) => next())

    const router = createRouterFromClient(
      { ping: os.use(middleware).handler(() => 'local') },
      createRouterClient({ ping: os.handler(() => 'remote') }),
    )

    await expect(createRouterClient(router).ping()).resolves.toBe('remote')
    expect(middleware).not.toHaveBeenCalled()
  })

  it('keeps non-object entries as is', () => {
    expect(createRouterFromClient({ value: 1 } as any, {} as any)).toEqual({ value: 1 })
  })
})
