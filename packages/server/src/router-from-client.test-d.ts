import type { InitialInputSchema, InitialOutputSchema, RouterContractClient } from '@orpc/contract'
import { oc } from '@orpc/contract'
import * as z from 'zod'

import type { Procedure } from './procedure'
import { createRouterFromClient } from './router-from-client'

const inputSchema = z.object({ value: z.number().transform(String) })
const outputSchema = z.number().transform(String)
const errorMap = { BASE: { data: z.object({ id: z.number() }) } }

const contract = {
  ping: oc.input(inputSchema).output(outputSchema),
  nested: {
    pong: oc.errors(errorMap),
  },
}

const client = {} as RouterContractClient<typeof contract>
const clientWithContext = {} as RouterContractClient<typeof contract, { auth: string }>

describe('createRouterFromClient', () => {
  it('returns a router matching the contract', () => {
    const router = createRouterFromClient(contract, client)

    expectTypeOf(router.ping).toEqualTypeOf<
      Procedure<object, object, typeof inputSchema, typeof outputSchema, {}>
    >()
    expectTypeOf(router.nested.pong).toEqualTypeOf<
      Procedure<object, object, InitialInputSchema, InitialOutputSchema, typeof errorMap>
    >()
  })

  it('uses the client context as initial context', () => {
    const router = createRouterFromClient(contract, clientWithContext)

    expectTypeOf(router.ping).toEqualTypeOf<
      Procedure<{ auth: string }, object, typeof inputSchema, typeof outputSchema, {}>
    >()
  })

  it('requires a client matching the contract', () => {
    // @ts-expect-error missing procedure
    createRouterFromClient(contract, { ping: client.ping })
    // @ts-expect-error mismatched procedure
    createRouterFromClient(contract, { ping: client.nested.pong, nested: client.nested })
  })
})
