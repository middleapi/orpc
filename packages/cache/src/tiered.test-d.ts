import { MemoryCacheStore } from './adapters/memory'
import { TieredCacheStore } from './tiered'

it('requires a ttl cap on every tier but the last', () => {
  const store = new MemoryCacheStore()

  void new TieredCacheStore([{ store }])
  void new TieredCacheStore([{ store, ttl: 5000 }, { store }])
  void new TieredCacheStore([{ store, ttl: 5000 }, { store, ttl: 60_000 }, { store }])

  // @ts-expect-error - a front tier needs a ttl cap
  void new TieredCacheStore([{ store }, { store }])

  // @ts-expect-error - at least one tier
  void new TieredCacheStore([])
})
