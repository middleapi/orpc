import type { Client } from '@orpc/client'
import { createRouterUtils } from '@orpc/tanstack-query'

import { CacheRevalidationUtilsPlugin } from './tanstack-query'

const client = {} as { ping: Client<{ cache?: boolean }, string, string, Error> }

it('CacheRevalidationUtilsPlugin infers the client', () => {
  createRouterUtils(client, { plugins: [new CacheRevalidationUtilsPlugin()] })
})

it('a CacheRevalidationUtilsPlugin built ahead fits any client', () => {
  const plugin = new CacheRevalidationUtilsPlugin()

  createRouterUtils(client, { plugins: [plugin] })
})
