import { oc, ProcedureContract } from '@orpc/contract'
import { getOwn } from '@orpc/shared'
import * as z from 'zod'

import { os } from './builder'
import { ImplementedProcedure, ProcedureImplementer } from './implementer-procedure'
import { createRouterImplementer } from './implementer-router'
import { Lazy } from './lazy'
import * as MiddlewareDecoratedModule from './middleware-decorated'
import { Procedure } from './procedure'
import * as RouterHiddenModule from './router-hidden'
import { getHiddenRouterContract } from './router-hidden'
import * as RouterUtilsModule from './router-utils'

const decorateMiddlewareSpy = vi.spyOn(MiddlewareDecoratedModule, 'decorateMiddleware')
const augmentImplementedRouterSpy = vi.spyOn(RouterUtilsModule, 'augmentImplementedRouter')
const withHiddenRouterContractSpy = vi.spyOn(RouterHiddenModule, 'withHiddenRouterContract')

const contract = {
  ping: oc.input(z.object({})).output(z.object({})).errors({ INTERNAL_SERVER_ERROR: {} }),
  nested: {
    pong: oc.input(z.object({ pong: z.string() })),
  },

  // there method ensure that implementer can handle case where procedure/router conflict with method name
  use: oc.output(z.string()),
  middleware: oc.output(z.boolean()),
  router: {
    router: oc.output(z.date()),
  },
  lazy: {
    lazy: oc.output(z.iso.date()),
  },
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('createRouterImplementer', () => {
  const config = { disableInputValidation: false }

  describe('without middlewares', () => {
    const implementer = createRouterImplementer(contract, config)

    describe('router level', () => {
      it('.use', () => {
        const middleware = vi.fn()
        const applied = implementer.use(middleware)

        expect(applied.ping['~orpc'].orderedMiddlewares).toEqual([{ middleware }])
      })

      it('.middleware', () => {
        const middleware = vi.fn()
        const decorated = implementer.middleware(middleware)

        expect(decorateMiddlewareSpy).toHaveBeenCalledTimes(1)
        expect(decorateMiddlewareSpy).toHaveBeenCalledWith(middleware)

        expect(decorated).toBe(decorateMiddlewareSpy.mock.results[0]!.value)
      })

      it('.router', () => {
        const router = { nested: {} } as any
        const applied = implementer.router(router)
        expect(withHiddenRouterContractSpy).toHaveBeenCalledTimes(1)
        expect(withHiddenRouterContractSpy).toHaveBeenCalledWith(router, contract)
        expect(applied).toBe(withHiddenRouterContractSpy.mock.results[0]!.value)
      })

      it('.lazy', async () => {
        const router = { nested: {} } as any
        const loader = vi.fn(() => Promise.resolve({ default: router }))
        const lazy = implementer.lazy(loader)

        expect(lazy).toBeInstanceOf(Lazy)
        expect(lazy['~orpc'].meta).toEqual({})
        expect(loader).not.toHaveBeenCalled()

        const { default: applied } = await lazy['~orpc'].loader()

        expect(loader).toHaveBeenCalledTimes(1)
        expect(applied.nested).toBe(router.nested)
        expect(getHiddenRouterContract(applied)).toBe(contract)
      })

      it('handles router with names that conflict with router methods', () => {
        const mid = vi.fn()
        const applied = implementer.router.use(mid)

        expect(applied.router.handler(vi.fn())['~orpc'].orderedMiddlewares).toEqual([
          { middleware: mid },
        ])
      })
    })

    describe('procedure level', () => {
      it('is a procedureImplementer', () => {
        expect(implementer.ping).toBeInstanceOf(ProcedureImplementer)
        expect(implementer.ping['~orpc']).toMatchObject(contract.ping['~orpc'])
        expect(implementer.ping['~orpc'].orderedMiddlewares).toEqual([])

        expect(implementer.nested.pong).toBeInstanceOf(ProcedureImplementer)
        expect(implementer.nested.pong['~orpc']).toMatchObject(contract.nested.pong['~orpc'])
        expect(implementer.nested.pong['~orpc'].orderedMiddlewares).toEqual([])
      })

      it('handles procedures with names that conflict with router methods', () => {
        // not be a ProcedureImplementer but all it's methods/properties should be ProcedureImplementer
        expect(implementer.use).not.toBeInstanceOf(ProcedureImplementer)

        const procedure = implementer.use.handler(vi.fn())
        expect(procedure).toBeInstanceOf(ImplementedProcedure)
        expect(procedure['~orpc']).toMatchObject(contract.use['~orpc'])
        expect(procedure['~orpc'].orderedMiddlewares).toEqual([])
        expect(procedure['~orpc'].handler).toBeTypeOf('function')
      })
    })
  })

  describe('with middlewares', () => {
    const mid = vi.fn()
    const implementer = createRouterImplementer(contract, config).use(mid)

    describe('router level', () => {
      it('.use', () => {
        const middleware = vi.fn()
        const applied = implementer.use(middleware)

        expect(applied.ping['~orpc']).toEqual({
          ...config,
          ...contract.ping['~orpc'],
          orderedMiddlewares: [{ middleware: mid }, { middleware }],
        })
      })

      it('.middleware', () => {
        const middleware = vi.fn()

        const decoratedMiddleware = { use: vi.fn().mockReturnValueOnce('__MOCKED__') }
        decorateMiddlewareSpy.mockReturnValue(decoratedMiddleware as any)

        const decorated = implementer.middleware(middleware)

        expect(decorateMiddlewareSpy).toHaveBeenCalledTimes(1)
        expect(decorateMiddlewareSpy).toHaveBeenCalledWith(mid)
        expect(decoratedMiddleware.use).toHaveBeenCalledTimes(1)
        expect(decoratedMiddleware.use).toHaveBeenCalledWith(middleware)

        expect(decorated).toBe('__MOCKED__')
      })

      it('.router', () => {
        const router = { nested: {} } as any
        const applied = implementer.router(router)

        expect(augmentImplementedRouterSpy).toHaveBeenCalledTimes(1)
        expect(augmentImplementedRouterSpy).toHaveBeenCalledWith(router, {
          ...config,
          middlewares: [mid],
        })

        expect(withHiddenRouterContractSpy).toHaveBeenCalledTimes(1)
        expect(withHiddenRouterContractSpy).toHaveBeenCalledWith(
          augmentImplementedRouterSpy.mock.results[0]!.value,
          contract,
        )

        expect(applied).toBe(withHiddenRouterContractSpy.mock.results[0]!.value)
      })

      it('.lazy', async () => {
        const router = { nested: {} } as any
        const loader = () => Promise.resolve({ default: router })
        const lazy = implementer.lazy(loader)

        expect(lazy).toBeInstanceOf(Lazy)
        expect(lazy['~orpc'].meta).toEqual({})

        const { default: applied } = await lazy['~orpc'].loader()

        expect(augmentImplementedRouterSpy).toHaveBeenCalledTimes(1)
        expect(augmentImplementedRouterSpy).toHaveBeenCalledWith(router, {
          ...config,
          middlewares: [mid],
        })

        expect((applied as any).nested).toBe(
          augmentImplementedRouterSpy.mock.results[0]!.value.nested,
        )
        expect(getHiddenRouterContract(applied)).toBe(contract)
      })

      it('handles router with names that conflict with router methods', () => {
        const middleware = vi.fn()
        const applied = implementer.router.use(middleware)

        expect(applied.router.handler(vi.fn())['~orpc'].orderedMiddlewares).toEqual([
          { middleware: mid },
          { middleware },
        ])
      })
    })

    describe('procedure level', () => {
      it('is a procedureImplementer', () => {
        expect(implementer.ping).toBeInstanceOf(ProcedureImplementer)
        expect(implementer.ping['~orpc']).toEqual({
          ...config,
          ...contract.ping['~orpc'],
          orderedMiddlewares: [{ middleware: mid }],
        })

        expect(implementer.nested.pong).toBeInstanceOf(ProcedureImplementer)
        expect(implementer.nested.pong['~orpc']).toEqual({
          ...config,
          ...contract.nested.pong['~orpc'],
          orderedMiddlewares: [{ middleware: mid }],
        })
      })

      it('handles procedures with names that conflict with router methods', () => {
        // not be a ProcedureImplementer but all it's methods/properties should be ProcedureImplementer
        expect(implementer.use).not.toBeInstanceOf(ProcedureImplementer)

        const procedure = implementer.use.handler(vi.fn())
        expect(procedure).toBeInstanceOf(ImplementedProcedure)
        expect(procedure['~orpc']).toEqual({
          ...config,
          ...contract.use['~orpc'],
          orderedMiddlewares: [{ middleware: mid }],
          handler: expect.any(Function),
        })
      })
    })
  })

  describe('edge case', () => {
    it('is procedure implementer if implementer for single procedure', () => {
      const implementer = createRouterImplementer(contract.ping, config)
      expect(implementer).toBeInstanceOf(ProcedureImplementer)
      expect(implementer['~orpc']).toEqual({
        ...config,
        ...contract.ping['~orpc'],
        orderedMiddlewares: [],
      })
    })

    it('keeps __proto__ keys as own procedure implementers', () => {
      const contract = Object.fromEntries([
        ['__proto__', oc.output(z.string())],
        ['other', oc.output(z.string())],
      ])

      const implementer = createRouterImplementer(contract, config) as any

      expect(Object.getPrototypeOf(implementer)).toBe(Object.prototype)
      expect(getOwn(implementer, '__proto__')).toBeInstanceOf(ProcedureImplementer)
    })

    it('strips server procedures down to plain contracts, keeping contract-first routers as is', () => {
      const contractFirst = { ping: oc.errors({ BAD_GATEWAY: {} }) }
      const real = {
        ping: os
          .$config({
            disableInputValidation: true,
            disableErrorValidation: true,
            validateInput: vi.fn(),
            validateOutput: vi.fn(),
          })
          .input(z.string())
          .handler(() => 'REAL'),
        nested: { pong: os.handler(() => 'REAL') },
        contractFirst,
      }

      const hidden = getHiddenRouterContract(
        createRouterImplementer(real, config).router({} as any),
      ) as any

      for (const [procedure, original] of [
        [hidden.ping, real.ping],
        [hidden.nested.pong, real.nested.pong],
      ] as const) {
        expect(procedure).toBeInstanceOf(ProcedureContract)
        expect(procedure).not.toBeInstanceOf(Procedure)
        const {
          handler,
          orderedMiddlewares,
          disableInputValidation,
          disableErrorValidation,
          validateInput,
          validateOutput,
          ...contractDef
        } = original['~orpc']
        expect(procedure['~orpc']).toEqual(contractDef)
      }

      expect(hidden.contractFirst).toBe(contractFirst)
    })

    describe('implementing a server procedure', () => {
      const procedure = os
        .$config({ disableInputValidation: true, disableOutputValidation: true })
        .input(z.string())
        .handler(() => 'original')

      it('lets the implementer config win over the procedure config', () => {
        const implementer = createRouterImplementer(procedure, { disableOutputValidation: false })
        expect(implementer['~orpc'].disableInputValidation).toBeUndefined()
        expect(implementer['~orpc'].disableOutputValidation).toBe(false)

        const nested = createRouterImplementer({ procedure }, { disableInputValidation: false })
        expect(nested.procedure['~orpc'].disableInputValidation).toBe(false)
        expect(nested.procedure['~orpc'].disableOutputValidation).toBeUndefined()
      })

      it('does not copy the handler and middlewares, so an unimplemented procedure is not a procedure', () => {
        const implementer = createRouterImplementer(procedure.use(vi.fn()), config)

        expect(implementer).not.toBeInstanceOf(Procedure)
        expect(implementer['~orpc']).not.toHaveProperty('handler')
        expect(implementer['~orpc'].orderedMiddlewares).toEqual([])
        expect(implementer['~orpc'].inputSchemas).toEqual(procedure['~orpc'].inputSchemas)

        const handler = vi.fn()
        const implemented = implementer.handler(handler)
        expect(implemented).toBeInstanceOf(Procedure)
        expect(implemented['~orpc'].handler).toBe(handler)
      })
    })
  })

  it.each([undefined, null])('skips %s contract entries', (entry) => {
    const sparse = {
      ping: oc.output(z.string()),
      missing: entry,
      use: entry,
      nested: { ping: oc.output(z.string()), missing: entry },
    } as any

    const implementer = createRouterImplementer(sparse, config) as any

    expect(implementer.missing).toBeUndefined()
    expect(implementer.nested.missing).toBeUndefined()
    expect(implementer.use).toBeTypeOf('function')

    const router = implementer.router({
      ping: implementer.ping.handler(() => 'pong'),
      nested: { ping: implementer.nested.ping.handler(() => 'pong') },
    })
    const entries = vi.fn()

    RouterUtilsModule.walkProcedureContractsSync(router, entries)

    expect(entries.mock.calls.map(([, path]) => path)).toEqual([['ping'], ['nested', 'ping']])
  })
})
