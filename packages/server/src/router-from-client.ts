import type { InferClientContext } from '@orpc/client'
import type { RouterContract, RouterContractClient } from '@orpc/contract'
import { ProcedureContract } from '@orpc/contract'
import { isNonPrimitive, setOwn } from '@orpc/shared'

import type { Context } from './context'
import { implement } from './implementer'
import type { Procedure, ProcedureHandlerOptions } from './procedure'

export type RouterFromClient<
  TContract extends RouterContract,
  TInitialContext extends Context,
> = RouterFromClientInternal<TContract, TInitialContext>

export type RouterFromClientInternal<T, TInitialContext extends Context> =
  T extends ProcedureContract<infer $InputSchema, infer $OutputSchema, infer $ErrorMap>
    ? Procedure<TInitialContext, object, $InputSchema, $OutputSchema, $ErrorMap>
    : {
        [K in keyof T]: RouterFromClientInternal<T[K] & {}, TInitialContext>
      }

/**
 * Creates a router that forwards every call to a client, passing the router context as the client context.
 *
 * @see {@link https://orpc.dev/docs/client/router-from-client | Router from Client}
 */
export function createRouterFromClient<
  TContract extends RouterContract,
  TClient extends RouterContractClient<TContract, any>,
>(contract: TContract, client: TClient): RouterFromClient<TContract, InferClientContext<TClient>> {
  // the client validates, and schemas that transform values cannot be validated twice
  const implementer = implement(contract, {
    disableInputValidation: true,
    disableOutputValidation: true,
    disableErrorValidation: true,
  })

  return forward(contract, implementer, client)
}

function forward(contract: RouterContract, implementer: any, client: any): any {
  if (contract instanceof ProcedureContract) {
    return implementer.handler(
      ({ input, context, signal, lastEventId }: ProcedureHandlerOptions<Context, unknown, any>) =>
        client(input, { context, signal, lastEventId }),
    )
  }

  if (!isNonPrimitive(contract)) {
    return contract
  }

  const router: Record<string, any> = {}

  for (const [key, child] of Object.entries(contract)) {
    setOwn(router, key, forward(child, implementer[key], client[key]))
  }

  return router
}
