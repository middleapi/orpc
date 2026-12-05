import { RPCJsonSerializer } from '@orpc/client'

import { createCacheEntry, encodeCacheKey } from './utils'

describe('encodeCacheKey', () => {
  const serializer = new RPCJsonSerializer()

  it('uses string keys verbatim', () => {
    expect(encodeCacheKey('planet:1', serializer)).toBe('planet:1')
    expect(encodeCacheKey('{', serializer)).toBe('{')
  })

  it('serializes strings shaped like a serialized key, so they never collide with one', () => {
    const encoded = encodeCacheKey({ a: 1 }, serializer)

    expect(encoded).toMatch(/^\{.*\}$/)
    expect(encodeCacheKey(encoded, serializer)).not.toBe(encoded)
    expect(encodeCacheKey('{}', serializer)).not.toBe('{}')
  })

  it('encodes structurally equal keys identically, regardless of property order', () => {
    expect(encodeCacheKey([['planet', 'find'], { b: 2, a: 1 }], serializer)).toBe(
      encodeCacheKey([['planet', 'find'], { a: 1, b: 2 }], serializer),
    )

    expect(encodeCacheKey({ date: new Date(1), big: 1n }, serializer)).toBe(
      encodeCacheKey({ big: 1n, date: new Date(1) }, serializer),
    )

    expect(encodeCacheKey({ big: 1n }, serializer)).not.toBe(
      encodeCacheKey({ big: 2n }, serializer),
    )
  })

  it('tells apart values that serialize to the same JSON', () => {
    expect(encodeCacheKey({ big: 1n }, serializer)).not.toBe(
      encodeCacheKey({ big: '1' }, serializer),
    )
  })

  it('tells apart custom types stacked in another order on one value', () => {
    class Wrapped {
      constructor(
        readonly kind: 'a' | 'b',
        readonly value: unknown,
      ) {}
    }

    const handler = (kind: Wrapped['kind']) => ({
      condition: (value: unknown) => value instanceof Wrapped && value.kind === kind,
      serialize: (value: Wrapped) => value.value,
      deserialize: (value: unknown) => new Wrapped(kind, value),
    })
    const custom = new RPCJsonSerializer({ handlers: { a: handler('a'), b: handler('b') } })

    expect(encodeCacheKey(new Wrapped('a', new Wrapped('b', 1)), custom)).not.toBe(
      encodeCacheKey(new Wrapped('b', new Wrapped('a', 1)), custom),
    )
  })

  it('throws on blobs', () => {
    expect(() => encodeCacheKey({ file: new Blob(['a']), id: 1 }, serializer)).toThrow(
      'Cache keys cannot contain Blob or File values',
    )
  })
})

describe('createCacheEntry', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1000)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('builds the entry with its lifetime', () => {
    expect(createCacheEntry('v', { tags: ['t'], ttl: 500, swr: 250 })).toEqual({
      output: 'v',
      tags: ['t'],
      expiresAt: 1500,
      evictAt: 1750,
    })
    expect(createCacheEntry('v', { ttl: 500 })).toMatchObject({ expiresAt: 1500, evictAt: 1500 })
  })

  it('never expires without a ttl, and leaves tags absent when there are none', () => {
    expect(createCacheEntry('v', { tags: [], swr: 500 })).toEqual({
      output: 'v',
      tags: undefined,
      expiresAt: undefined,
      evictAt: undefined,
    })
    expect(createCacheEntry('v', {}).tags).toBeUndefined()
  })

  it('keeps its own copy of the tags', () => {
    const tags = ['a']
    const entry = createCacheEntry('v', { tags })
    tags[0] = 'b'

    expect(entry.tags).toEqual(['a'])
  })

  it('reads an infinite ttl or swr as no limit', () => {
    expect(createCacheEntry('v', { ttl: Infinity })).toMatchObject({
      expiresAt: undefined,
      evictAt: undefined,
    })
    expect(createCacheEntry('v', { ttl: 500, swr: Infinity })).toMatchObject({
      expiresAt: 1500,
      evictAt: undefined,
    })
  })
})
