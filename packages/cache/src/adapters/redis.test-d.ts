import { createClient, createCluster } from 'redis'

import { RedisCacheStore } from './redis'

it('accepts standalone and cluster clients', () => {
  void new RedisCacheStore(createClient())
  void new RedisCacheStore(createCluster({ rootNodes: [] }))
})
