import { getOwn, isNonPrimitive, setOwn } from '@orpc/shared'

import type { ErrorMap } from './error'
import type { MergedErrorMap } from './error-utils'
import { mergeErrorMap } from './error-utils'
import type { AnyMetaPlugin, Meta } from './meta'
import { resolveMetaPlugins } from './meta-utils'
import type { AnyProcedureContract } from './procedure'
import { ProcedureContract } from './procedure'
import type { RouterContract } from './router'

export type AugmentedRouterContract<
  T extends RouterContract,
  TErrorMap extends ErrorMap,
> = AugmentedRouterContractInternal<T, TErrorMap>

export type AugmentedRouterContractInternal<T, TErrorMap extends ErrorMap> =
  T extends ProcedureContract<infer $InputSchema, infer $OutputSchema, infer $Errors>
    ? ProcedureContract<$InputSchema, $OutputSchema, MergedErrorMap<TErrorMap, $Errors>>
    : {
        [K in keyof T]: AugmentedRouterContractInternal<T[K] & {}, TErrorMap>
      }

export interface AugmentRouterContractOptions<TErrorMap extends ErrorMap> {
  meta: Meta
  metaPlugins?: AnyMetaPlugin[] | undefined
  errorMap: TErrorMap
}

/**
 * Add capabilities without changing identity of the router contract
 */
export function augmentRouterContract<T extends RouterContract, TErrorMap extends ErrorMap>(
  router: T,
  options: AugmentRouterContractOptions<TErrorMap>,
): AugmentedRouterContract<T, TErrorMap> {
  if (router instanceof ProcedureContract) {
    const [meta, metaPlugins] = resolveMetaPlugins(
      options.meta,
      options.metaPlugins,
      router['~orpc'].metaPlugins,
    )

    const enhanced = new ProcedureContract({
      ...router['~orpc'],
      errorMap: mergeErrorMap(options.errorMap, router['~orpc'].errorMap),
      meta,
      metaPlugins,
    })

    return enhanced as any
  }

  if (!isNonPrimitive(router)) {
    return router as any
  }

  const enhanced: Record<string, any> = {}

  for (const key of Object.keys(router)) {
    setOwn(enhanced, key, augmentRouterContract(router[key]!, options))
  }

  return enhanced as any
}

export function getRouterContract(
  router: RouterContract,
  path: readonly string[],
): RouterContract | undefined {
  let current: RouterContract | undefined = router

  for (let i = 0; i < path.length; i++) {
    const segment = path[i]!

    if (!isNonPrimitive(current)) {
      return undefined
    }

    if (current instanceof ProcedureContract) {
      return undefined
    }

    current = getOwn(current, segment)
  }

  if (!isNonPrimitive(current)) {
    return undefined
  }

  return current
}

export function getProcedureContractOrThrow(
  router: RouterContract,
  path: readonly string[],
): AnyProcedureContract {
  const procedure = getRouterContract(router, path)

  if (!(procedure instanceof ProcedureContract)) {
    throw new TypeError(
      `No valid procedure found at path "${path.join('.')}", this may happen when the router contract is not properly configured.`,
    )
  }

  return procedure
}

/**
 * Minifies a router contract for the client by stripping schemas, error definitions,
 * and handlers.
 *
 * @remarks
 * **Note**: All metadata is kept, including your own. Do not put secrets in metadata you ship to clients.
 *
 * @see {@link https://orpc.dev/docs/contract/router | Router Contract}
 */
export function minifyRouterContract(router: RouterContract): RouterContract {
  if (router instanceof ProcedureContract) {
    const procedure: AnyProcedureContract = {
      '~orpc': {
        errorMap: {},
        meta: router['~orpc'].meta,
      },
    }

    return procedure
  }

  if (!isNonPrimitive(router)) {
    return router
  }

  const json: Record<string, RouterContract> = {}

  for (const [key, child] of Object.entries(router)) {
    setOwn(json, key, minifyRouterContract(child))
  }

  return json
}
