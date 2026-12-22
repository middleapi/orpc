import { builtInRPCSupportDataTypes } from '../../../tests/rpc/__shared__/built-in-support-data-types'
import type { RPCJsonSerialization } from './rpc-json-serializer'
import { RPCJsonSerializer } from './rpc-json-serializer'

class Person {
  constructor(
    public name: string,
    public date: Date,
  ) {}

  toJSON() {
    return {
      name: this.name,
      date: this.date,
    }
  }
}

class Person2 {
  constructor(
    public name: string,
    public data: any,
  ) {}

  toJSON() {
    return {
      name: this.name,
      data: this.data,
    }
  }
}

const customSupportedDataTypes: { name: string; value: unknown; expected: unknown }[] = [
  {
    name: 'person - 1',
    value: new Person('dinwwwh', new Date('2023-01-01')),
    expected: new Person('dinwwwh', new Date('2023-01-01')),
  },
  {
    name: 'person - 2',
    value: new Person2('dinwwwh - 2', [
      { nested: new Date('2023-01-02') },
      new URL('https://orpc.dev'),
    ]),
    expected: new Person2('dinwwwh - 2', [
      { nested: new Date('2023-01-02') },
      new URL('https://orpc.dev'),
    ]),
  },
  {
    name: 'should not resolve toJSON',
    value: { value: { toJSON: () => 'hello' } },
    expected: { value: {} },
  },
  {
    name: 'should resolve invalid toJSON',
    value: { value: { toJSON: 'hello' } },
    expected: { value: { toJSON: 'hello' } },
  },
]

/**
 * Simulates the real transport: json/meta/maps travel as JSON text,
 * blobs travel as separate binary parts.
 */
function roundTripThroughWire(serializer: RPCJsonSerializer, value: unknown): unknown {
  const { json, meta, maps, blobs } = serializer.serializeJson(value)
  const wire = JSON.parse(JSON.stringify({ json, meta, maps }))
  return serializer.deserializeJson({ ...wire, blobs })
}

describe.each([...builtInRPCSupportDataTypes, ...customSupportedDataTypes])(
  'rpcJsonSerializer: $name',
  ({ value, expected }) => {
    const serializer = new RPCJsonSerializer({
      handlers: {
        person: {
          condition: (data) => data instanceof Person,
          serialize: (data) => data.toJSON(),
          deserialize: (data: any) => new Person(data.name, data.date),
        },
        person2: {
          condition: (data) => data instanceof Person2,
          serialize: (data) => data.toJSON(),
          deserialize: (data: any) => new Person2(data.name, data.data),
        },
      },
    })

    function assert(value: unknown, expected: unknown) {
      expect(roundTripThroughWire(serializer, value)).toEqual(expected)
    }

    it('flat', () => {
      assert(value, expected)
    })

    it('nested object', () => {
      assert(
        {
          data: value,
          nested: {
            data: value,
          },
        },
        {
          data: expected,
          nested: {
            data: expected,
          },
        },
      )
    })

    it('nested array', () => {
      assert([value, [value]], [expected, [expected]])
    })

    it('complex', () => {
      assert(
        {
          'date': new Date('2023-01-01'),
          'url': new URL('https://dinwwwh.com'),
          '!@#$%^^&()[]>?<~_<:"~+!_': value,
          'list': [value],
          'map': new Map([[value, value]]),
          'set': new Set([value]),
          'nested': {
            nested: value,
          },
        },
        {
          'date': new Date('2023-01-01'),
          'url': new URL('https://dinwwwh.com'),
          '!@#$%^^&()[]>?<~_<:"~+!_': expected,
          'list': [expected],
          'map': new Map([[expected, expected]]),
          'set': new Set([expected]),
          'nested': {
            nested: expected,
          },
        },
      )
    })
  },
)

describe('rpcJsonSerializer: wire format', () => {
  const serializer = new RPCJsonSerializer()

  it('produces plain JSON values plus meta describing how to restore them', () => {
    const { json, meta } = serializer.serializeJson({
      id: 7n,
      createdAt: new Date('2023-01-01T00:00:00.000Z'),
      tags: new Set(['a']),
      scores: new Map([['x', 1]]),
      homepage: new URL('https://orpc.dev'),
      missing: Number.NaN,
      max: Number.POSITIVE_INFINITY,
      min: Number.NEGATIVE_INFINITY,
    })

    expect(json).toEqual({
      id: '7',
      createdAt: '2023-01-01T00:00:00.000Z',
      tags: ['a'],
      scores: [['x', 1]],
      homepage: 'https://orpc.dev/',
      missing: null,
      max: 'Infinity',
      min: '-Infinity',
    })

    expect(meta).toEqual(
      expect.arrayContaining([
        ['bigint', 'id'],
        ['date', 'createdAt'],
        ['set', 'tags'],
        ['map', 'scores'],
        ['url', 'homepage'],
        ['nan', 'missing'],
        ['infinity', 'max'],
        ['infinity', 'min'],
      ]),
    )
    expect(meta).toHaveLength(8)
  })

  it('omits meta entirely for pure JSON payloads', () => {
    const serialized = serializer.serializeJson({ name: 'test', items: [1, 'two', true, null] })
    expect(serialized.meta).toBeUndefined()
    expect(serialized.maps).toBeUndefined()
    expect(serialized.blobs).toBeUndefined()
  })

  it('collects nested files into maps and blobs', () => {
    const file = new File(['hello'], 'hello.txt', { type: 'text/plain' })
    const { maps, blobs } = serializer.serializeJson({ upload: { doc: file }, note: 'x' })

    expect(maps).toEqual([['upload', 'doc']])
    expect(blobs).toEqual([file])
  })
})

describe('rpcJsonSerializer: edge cases', () => {
  const serializer = new RPCJsonSerializer()

  it('round-trips undefined inside arrays', () => {
    expect(roundTripThroughWire(serializer, [undefined, 1, undefined])).toEqual([
      undefined,
      1,
      undefined,
    ])
  })

  it('round-trips undefined inside sets and maps', () => {
    expect(roundTripThroughWire(serializer, new Set([undefined, 1]))).toEqual(
      new Set([undefined, 1]),
    )
    expect(roundTripThroughWire(serializer, new Map([[undefined, undefined]]))).toEqual(
      new Map([[undefined, undefined]]),
    )
  })

  it('omits undefined object properties by default', () => {
    const serialized = serializer.serializeJson({ a: 1, b: undefined })
    expect(serialized.json).toEqual({ a: 1 })
    expect(serialized.meta).toBeUndefined()
  })

  it('preserves undefined object properties when omitUndefinedProperties is false', () => {
    const custom = new RPCJsonSerializer({ omitUndefinedProperties: false })

    const serialized = custom.serializeJson({ a: 1, b: undefined })
    expect(serialized.json).toEqual({ a: 1, b: null })
    expect(serialized.meta).toEqual([['undefined', 'b']])

    expect(roundTripThroughWire(custom, { a: 1, b: undefined })).toEqual({ a: 1, b: undefined })
  })

  it('round-trips empty containers', () => {
    expect(roundTripThroughWire(serializer, {})).toEqual({})
    expect(roundTripThroughWire(serializer, [])).toEqual([])
    expect(roundTripThroughWire(serializer, new Set())).toEqual(new Set())
    expect(roundTripThroughWire(serializer, new Map())).toEqual(new Map())
    expect(roundTripThroughWire(serializer, '')).toBe('')
  })

  it('round-trips empty and numeric-looking object keys', () => {
    const value = { '': 'empty', '0': 'zero', '00': 'padded', 'ключ': 'unicode' }
    expect(roundTripThroughWire(serializer, value)).toEqual(value)
  })

  it('round-trips deeply nested structures', () => {
    let value: any = new Date('2023-01-01')
    let expected: any = new Date('2023-01-01')
    for (let i = 0; i < 100; i++) {
      value = { nested: value, list: [i] }
      expected = { nested: expected, list: [i] }
    }

    expect(roundTripThroughWire(serializer, value)).toEqual(expected)
  })

  it('passes through values no handler understands', () => {
    const symbol = Symbol('sym')
    expect(serializer.serializeJson(symbol).json).toBe(symbol)

    const fn = () => 'x'
    expect(serializer.serializeJson(fn).json).toBe(fn)
  })
})

describe('rpcJsonSerializer: serialized output', () => {
  const serializer = new RPCJsonSerializer()

  it.each([
    0,
    -1,
    999,
    951782400000, // leap day
    -62167219200000, // year 0
    -62167219200001,
    253402300799999, // end of year 9999
    253402300800000,
    8.64e15,
    -8.64e15,
  ])('formats dates exactly like toISOString: %s', (time) => {
    const date = new Date(time)
    expect(serializer.serializeJson(date).json).toBe(date.toISOString())
  })

  it('respects an overridden toISOString', () => {
    class CustomDate extends Date {
      override toISOString() {
        return '2020-01-01T00:00:00.000+02:00'
      }
    }

    const own = new Date(0)
    own.toISOString = () => 'own'

    expect(serializer.serializeJson([new CustomDate(0), own]).json).toEqual([
      '2020-01-01T00:00:00.000+02:00',
      'own',
    ])
  })

  it('keeps serialized values and key order when a later key is omitted', () => {
    const input = { at: new Date(0), skip: undefined, toJSON: () => 'x', id: 1n, name: 'a' }
    const { json, meta } = serializer.serializeJson(input)

    expect(JSON.stringify(json)).toBe('{"at":"1970-01-01T00:00:00.000Z","id":"1","name":"a"}')
    expect(Object.keys(json as object)).toEqual(['at', 'id', 'name'])
    expect(meta).toEqual([
      ['date', 'at'],
      ['bigint', 'id'],
    ])
  })

  it('never shares containers with the input', () => {
    const input = { list: [{ a: 1 }], nested: { b: 'x' } }
    const json = serializer.serializeJson(input).json as typeof input

    expect(json).toEqual(input)
    expect(json).not.toBe(input)
    expect(json.list).not.toBe(input.list)
    expect(json.list[0]).not.toBe(input.list[0])
    expect(json.nested).not.toBe(input.nested)
  })

  it('reads each getter once', () => {
    const getter = vi.fn(() => new Date(0))
    const input = Object.defineProperty({}, 'at', { enumerable: true, get: getter })

    expect(serializer.serializeJson(input)).toEqual({
      json: { at: '1970-01-01T00:00:00.000Z' },
      meta: [['date', 'at']],
    })
    expect(getter).toHaveBeenCalledTimes(1)
  })
})

describe('rpcJsonSerializer: custom handlers', () => {
  it('supports overriding default handlers', () => {
    const serializer = new RPCJsonSerializer({
      handlers: {
        date: {
          condition: (data) => data instanceof Date,
          serialize: (value: Date) => `___TEST___${value.getTime()}`,
          deserialize: (value: string) => new Date(Number(value.slice(10))),
        },
      },
    })

    const date = new Date('2023-01-01')
    const serialized = serializer.serializeJson({ value: date })
    expect(serialized.json).toEqual({ value: `___TEST___${date.getTime()}` })
    expect(serialized.meta).toEqual([['date', 'value']])

    expect(roundTripThroughWire(serializer, { value: date })).toEqual({ value: date })
  })

  it('serializes like the defaults when no custom handler is set', () => {
    const serializer = new RPCJsonSerializer({
      handlers: {
        unused: undefined,
      },
    })

    const date = new Date('2023-01-01')
    const data = { value: date, list: [undefined], text: 'a' }
    expect(serializer.serializeJson(data)).toEqual(new RPCJsonSerializer().serializeJson(data))
    expect(roundTripThroughWire(serializer, data)).toEqual(data)
  })

  it('supports disabling default handlers', () => {
    const serializer = new RPCJsonSerializer({
      handlers: {
        date: undefined,
      },
    })

    const date = new Date('2023-01-01')
    const serialized = serializer.serializeJson({ value: date, list: [undefined] })
    expect(serialized.json).toEqual({ value: date, list: [null] })
    expect(serialized.meta).toEqual([['undefined', 'list', 0]])
  })

  it('keeps serializing non-terminal handler results, so nested values are restored too', () => {
    const serializer = new RPCJsonSerializer({
      handlers: {
        person: {
          condition: (data) => data instanceof Person,
          serialize: (data: Person) => data.toJSON(),
          deserialize: (data: any) => new Person(data.name, data.date),
        },
      },
    })

    const person = new Person('dinwwwh', new Date('2023-01-01'))
    const restored = roundTripThroughWire(serializer, { person }) as any

    expect(restored.person).toBeInstanceOf(Person)
    expect(restored.person.date).toBeInstanceOf(Date)
    expect(restored.person).toEqual(person)
  })

  it('treats terminal handler results as final, without further serialization', () => {
    const serializer = new RPCJsonSerializer({
      handlers: {
        person: {
          condition: (data) => data instanceof Person,
          serialize: (data: Person) => data.toJSON(),
          deserialize: (data) => data,
          isTerminal: true,
        },
      },
    })

    const date = new Date('2023-01-01')
    const serialized = serializer.serializeJson({ person: new Person('dinwwwh', date) })

    // the nested Date stays untouched because the terminal result is not walked
    expect((serialized.json as any).person.date).toBe(date)
    expect(serialized.meta).toEqual([['person', 'person']])
  })

  it('keeps every built-in type working when any built-in handler is customized', () => {
    // customizing a built-in key switches to the generic handler scan; every default handler must still work there
    const serializer = new RPCJsonSerializer({
      handlers: {
        undefined: {
          condition: (data) => data === undefined,
          serialize: () => null,
          deserialize: () => undefined,
          isTerminal: true,
        },
      },
    })

    const value = {
      date: new Date('2023-01-01'),
      invalidDate: new Date('Invalid'),
      nan: Number.NaN,
      infinity: Number.POSITIVE_INFINITY,
      negativeInfinity: Number.NEGATIVE_INFINITY,
      url: new URL('https://orpc.dev'),
      set: new Set([1, 2]),
      map: new Map([['a', 1]]),
      bigint: 123n,
      list: [undefined],
      plain: 'text',
    }

    expect(roundTripThroughWire(serializer, value)).toEqual(value)
  })

  it('collects blobs returned by terminal custom handlers', () => {
    class BlobContainer {
      constructor(public blob: Blob) {}
    }

    const serializer = new RPCJsonSerializer({
      handlers: {
        blobContainer: {
          condition: (data) => data instanceof BlobContainer,
          serialize: (data: BlobContainer) => data.blob,
          deserialize: (blob: Blob) => new BlobContainer(blob),
          isTerminal: true,
        },
      },
    })

    const blob = new Blob(['hello'], { type: 'text/plain' })
    const serialized = serializer.serializeJson({ file: new BlobContainer(blob) })

    expect(serialized.meta).toEqual([['blobContainer', 'file']])
    expect(serialized.maps).toEqual([['file']])
    expect(serialized.blobs).toEqual([blob])

    const deserialized = serializer.deserializeJson(serialized) as any
    expect(deserialized.file).toBeInstanceOf(BlobContainer)
    expect(deserialized.file.blob).toBe(blob)
  })
})

describe.each([
  ['built-in handlers kept', {}],
  ['a built-in handler overridden', { url: undefined }],
] as const)('rpcJsonSerializer: custom primitive handlers with %s', (_, extraHandlers) => {
  const serializer = new RPCJsonSerializer({
    handlers: {
      ...extraHandlers,
      negZero: {
        condition: (data) => Object.is(data, -0),
        serialize: () => '-0',
        deserialize: () => -0,
        isTerminal: true,
      },
      secret: {
        condition: (data) => typeof data === 'string' && data.startsWith('secret:'),
        serialize: (data: string) => data.slice(7),
        deserialize: (data: string) => `secret:${data}`,
        isTerminal: true,
      },
      flag: {
        condition: (data) => typeof data === 'boolean',
        serialize: (data: boolean) => (data ? 1 : 0),
        deserialize: (data: number) => data === 1,
        isTerminal: true,
      },
      nil: {
        condition: (data) => data === null,
        serialize: () => 'null',
        deserialize: () => null,
        isTerminal: true,
      },
    },
  })

  it('runs custom handlers for strings, booleans, finite numbers and null', () => {
    const value = { zero: -0, text: 'secret:abc', flag: true, nil: null }
    const serialized = serializer.serializeJson(value)

    expect(serialized.json).toEqual({ zero: '-0', text: 'abc', flag: 1, nil: 'null' })
    expect(serialized.meta).toEqual([
      ['negZero', 'zero'],
      ['secret', 'text'],
      ['flag', 'flag'],
      ['nil', 'nil'],
    ])

    const restored = roundTripThroughWire(serializer, value) as any
    expect(Object.is(restored.zero, -0)).toBe(true)
    expect(restored).toEqual(value)
  })

  it('leaves primitives no custom handler matches untouched', () => {
    const serialized = serializer.serializeJson({ zero: 0, num: 1.5, text: 'plain' })

    expect(serialized.json).toEqual({ zero: 0, num: 1.5, text: 'plain' })
    expect(serialized.meta).toBeUndefined()
  })

  it('still gives built-in handlers precedence over custom handlers', () => {
    const numbers = new RPCJsonSerializer({
      handlers: {
        ...extraHandlers,
        number: {
          condition: (data) => typeof data === 'number',
          serialize: (data: number) => `n${data}`,
          deserialize: (data: string) => Number(data.slice(1)),
          isTerminal: true,
        },
      },
    })

    const serialized = numbers.serializeJson([1, Number.NaN, Number.POSITIVE_INFINITY])

    expect(serialized.json).toEqual(['n1', null, 'Infinity'])
    expect(serialized.meta).toEqual([
      ['number', 0],
      ['nan', 1],
      ['infinity', 2],
    ])
  })
})

describe('rpcJsonSerializer: unknown types', () => {
  const serializer = new RPCJsonSerializer({ handlers: { url: undefined } })

  it('leaves their values in serialized form, still restoring known values inside', () => {
    expect(
      serializer.deserializeJson({
        json: {
          person: { name: 'dinwwwh', date: '2023-01-01T00:00:00.000Z' },
          url: 'https://orpc.dev/',
        },
        meta: [
          ['date', 'person', 'date'],
          ['person', 'person'],
          ['url', 'url'],
        ],
      }),
    ).toEqual({
      person: { name: 'dinwwwh', date: new Date('2023-01-01') },
      url: 'https://orpc.dev/',
    })
  })

  it('skips their entries without walking the path', () => {
    expect(
      serializer.deserializeJson({
        json: { a: { b: { x: '1', y: '2', z: '3' } }, v: '4' },
        meta: [
          ['bigint', 'a', 'b', 'x'],
          ['unknown', 'a', 'b', 'y'],
          ['bigint', 'a', 'b', 'z'],
          ['unknown', 'missing', 'deep'],
          ['bigint', 'v'],
          ['unknown', 'v', 'x'],
        ],
      }),
    ).toEqual({ a: { b: { x: 1n, y: '2', z: 3n } }, v: 4n })
  })
})

describe('rpcJsonSerializer: deserialize', () => {
  const serializer = new RPCJsonSerializer()

  it.each([
    [
      'json',
      {
        count: 10n,
        list: [
          { tags: new Set(['a']), nested: [new Date('2023-01-01'), new URL('https://orpc.dev')] },
        ],
      },
    ],
    ['blobs', { files: [new Blob(['hello'])], map: new Map([[1n, new Set(['a'])]]) }],
  ])('does not mutate the input and can deserialize repeatedly: %s', (_, value) => {
    // https://github.com/middleapi/orpc/issues/2053
    const payload = serializer.serializeJson(value)
    const snapshot = JSON.stringify(payload)

    expect(serializer.deserializeJson(payload)).toEqual(value)
    expect(serializer.deserializeJson(payload)).toEqual(value)
    expect(JSON.stringify(payload)).toBe(snapshot)
  })

  it('restores entries that share, leave and return to a path prefix', () => {
    const payload: RPCJsonSerialization = {
      json: { a: { b: { x: '1', y: '2' }, z: '3' }, c: ['4', { w: '5', v: '6' }] },
      meta: [
        ['bigint', 'a', 'b', 'x'],
        ['bigint', 'a', 'z'],
        ['bigint', 'a', 'b', 'y'],
        ['bigint', 'c', 1, 'w'],
        ['bigint', 'c', '1', 'v'],
        ['bigint', 'c', 0],
      ],
    }
    const snapshot = JSON.stringify(payload)

    expect(serializer.deserializeJson(payload)).toEqual({
      a: { b: { x: 1n, y: 2n }, z: 3n },
      c: [4n, { w: 5n, v: 6n }],
    })
    expect(JSON.stringify(payload)).toBe(snapshot)
  })

  it('rejects walking into a container shared by several slots', () => {
    const shared = { x: '1', y: '2', f: null }

    expect(() =>
      serializer.deserializeJson({
        json: [shared, shared],
        meta: [
          ['bigint', 0, 'x'],
          ['bigint', 1, 'y'],
        ],
      }),
    ).toThrow('Invalid RPC serialized data: segment "1" cannot be walked into.')

    expect(() =>
      serializer.deserializeJson({
        json: [shared, shared],
        maps: [
          [0, 'f'],
          [1, 'f'],
        ],
        blobs: [new Blob(['a']), new Blob(['b'])],
      }),
    ).toThrow('Invalid RPC serialized data: segment "1" cannot be walked into.')

    expect(shared).toEqual({ x: '1', y: '2', f: null })
  })

  it('rejects walking into a cycle', () => {
    const cyclic: any = { id: '1' }
    cyclic.self = cyclic

    expect(() =>
      serializer.deserializeJson({ json: cyclic, meta: [['bigint', 'self', 'id']] }),
    ).toThrow('Invalid RPC serialized data: segment "self" cannot be walked into.')
  })

  it('still restores through one slot of a shared container', () => {
    const shared = { x: '1' }

    const result = serializer.deserializeJson({
      json: [shared, shared],
      meta: [['bigint', 0, 'x']],
    }) as any[]

    expect(result).toEqual([{ x: 1n }, { x: '1' }])
    expect(shared).toEqual({ x: '1' })
  })
})

describe('rpcJsonSerializer: security', () => {
  const serializer = new RPCJsonSerializer()

  afterEach(() => {
    expect(({} as any).polluted).toBeUndefined()
    expect((Object.prototype as any).polluted).toBeUndefined()
  })

  it.each(['doesNotExist', '__proto__', 'constructor', 'prototype'])(
    'throws when a meta or blob path references the non-own segment "%s"',
    (segment) => {
      const error = `Invalid RPC serialized data: segment "${segment}" does not exist.`

      expect(() =>
        serializer.deserializeJson({ json: { o: {} }, meta: [['date', segment]] }),
      ).toThrow(error)

      expect(() =>
        serializer.deserializeJson({ json: { o: {} }, meta: [['date', 'o', segment]] }),
      ).toThrow(error)

      expect(() =>
        serializer.deserializeJson({ json: { o: {} }, meta: [['date', segment, 'o']] }),
      ).toThrow(error)

      expect(() =>
        serializer.deserializeJson({ json: { o: {} }, blobs: [new Blob()], maps: [[segment]] }),
      ).toThrow(error)

      expect(() =>
        serializer.deserializeJson({
          json: { o: {} },
          blobs: [new Blob()],
          maps: [['o', segment]],
        }),
      ).toThrow(error)

      expect(() =>
        serializer.deserializeJson({
          json: { o: {} },
          blobs: [new Blob()],
          maps: [[segment, 'o']],
        }),
      ).toThrow(error)
    },
  )

  it('throws when a blobs entry is not a Blob', () => {
    for (const value of [4294967295, 'text', null, {}, []]) {
      expect(() =>
        serializer.deserializeJson({ json: [null], blobs: [value as any], maps: [[0]] }),
      ).toThrow('Invalid RPC serialized data: blob 0 is not a Blob.')
    }

    expect(() =>
      serializer.deserializeJson({ json: [null, null], blobs: [new Blob()], maps: [[0], [1]] }),
    ).toThrow('Invalid RPC serialized data: blob 1 is not a Blob.')
  })

  it.each([
    'nonexistent',
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'hasOwnProperty',
    'valueOf',
  ])('never resolves the meta type "%s" through the prototype chain', (type) => {
    expect(serializer.deserializeJson({ json: 1, meta: [[type]] })).toBe(1)
  })

  it('throws instead of producing garbage for corrupted built-in payloads', () => {
    expect(() => serializer.deserializeJson({ json: 'not-a-bigint', meta: [['bigint']] })).toThrow()
  })

  it.each([
    ['undefined', 'null', ['text', 1, true, [], {}]],
    ['nan', 'null', ['text', 1, true, [], {}]],
    ['infinity', '"Infinity" or "-Infinity"', [null, 'text', 'infinity', 1, true, [], {}]],
    ['bigint', 'a string', [null, 1, true, [], {}]],
    ['url', 'a string', [null, 1, true, [], {}]],
    ['date', 'a string or null', [1, true, [], {}]],
    ['set', 'an array', [null, 'text', 1, true, {}]],
    ['map', 'an array', [null, 'text', 1, true, {}]],
  ])('%s rejects mistyped serialized values', (type, expected, rejected) => {
    for (const value of rejected) {
      expect(() =>
        serializer.deserializeJson({ json: { value }, meta: [[type, 'value']] }),
      ).toThrow(`Invalid RPC serialized data: type "${type}" expects ${expected}.`)
    }
  })

  it('bigint rejects non-canonical strings and more than 4300 digits', () => {
    expect(serializer.deserializeJson({ json: '9'.repeat(4300), meta: [['bigint']] })).toBe(
      BigInt('9'.repeat(4300)),
    )

    for (const bad of ['9'.repeat(4301), '0x10', ' 1 ']) {
      expect(() => serializer.deserializeJson({ json: bad, meta: [['bigint']] })).toThrow(
        'Invalid RPC serialized data: type "bigint" expects a decimal integer string of at most 4300 digits.',
      )
    }
  })

  it('rejects a value already restored by an earlier meta entry', () => {
    expect(() =>
      serializer.deserializeJson({
        json: { value: '1' },
        meta: [
          ['bigint', 'value'],
          ['url', 'value'],
        ],
      }),
    ).toThrow('Invalid RPC serialized data: type "url" expects a string.')
  })

  it('serializes own __proto__ keys as plain data', () => {
    // JSON.parse creates own __proto__ properties, exactly like a real request body
    const input = JSON.parse('{"__proto__": {"polluted": true}}')

    const restored = roundTripThroughWire(serializer, input) as any

    expect(Object.hasOwn(restored, '__proto__')).toBe(true)
    expect(restored.__proto__).toEqual({ polluted: true })
    expect(restored.polluted).toBeUndefined()
  })

  it('restores values behind own __proto__ keys without touching prototypes', () => {
    const restored = serializer.deserializeJson({
      json: JSON.parse('{"__proto__": {"when": "2023-01-01T00:00:00.000Z"}}'),
      meta: [['date', '__proto__', 'when']],
    }) as any

    expect(Object.hasOwn(restored, '__proto__')).toBe(true)
    expect(restored.__proto__.when).toBeInstanceOf(Date)
  })

  it('restores a value stored directly under an own __proto__ key', () => {
    const restored = serializer.deserializeJson({
      json: JSON.parse('{"__proto__": "2023-01-01T00:00:00.000Z"}'),
      meta: [['date', '__proto__']],
    }) as any

    expect(Object.hasOwn(restored, '__proto__')).toBe(true)
    expect(restored.__proto__).toBeInstanceOf(Date)
  })

  it('walks an own constructor/prototype chain without reaching the real Object.prototype', () => {
    const blob = new Blob(['x'])

    const restored = serializer.deserializeJson({
      json: JSON.parse(
        '{"constructor": {"prototype": {"when": "2023-01-01T00:00:00.000Z", "polluted": null}}}',
      ),
      meta: [['date', 'constructor', 'prototype', 'when']],
      maps: [['constructor', 'prototype', 'polluted']],
      blobs: [blob],
    }) as any

    expect(restored.constructor.prototype.when).toBeInstanceOf(Date)
    expect(restored.constructor.prototype.polluted).toBe(blob)
  })

  it('restores a blob stored directly under an own __proto__ key', () => {
    const blob = new Blob(['x'])

    const restored = serializer.deserializeJson({
      json: JSON.parse('{"__proto__": null}'),
      maps: [['__proto__']],
      blobs: [blob],
    }) as any

    expect(Object.hasOwn(restored, '__proto__')).toBe(true)
    expect(restored.__proto__).toBe(blob)
    expect(Object.getPrototypeOf(restored)).toBe(Object.prototype)
  })
})

describe('rpcJsonSerializer: meta cannot descend into restored values', () => {
  class Human {
    constructor(
      public name: string,
      public age: number,
    ) {}
  }

  const serializer = new RPCJsonSerializer({
    handlers: {
      human: {
        condition: (v) => v instanceof Human,
        serialize: (v: Human) => ({ name: v.name, age: v.age }),
        deserialize: (v: any) => {
          if (typeof v?.name !== 'string' || typeof v?.age !== 'number')
            throw new TypeError('invalid human')
          return new Human(v.name, v.age)
        },
      },
      identity: {
        // returns the very object it validated
        condition: () => false,
        serialize: (v) => v,
        deserialize: (v: any) => {
          if (typeof v?.name !== 'string') throw new TypeError('invalid')
          return v
        },
      },
      list: {
        // returns the very array it validated
        condition: () => false,
        serialize: (v) => v,
        deserialize: (v: any) => {
          if (!Array.isArray(v) || !v.every((item) => typeof item === 'string'))
            throw new TypeError('invalid list')
          return v
        },
      },
      bytes: {
        // returns the very non-JSON value it validated
        condition: () => false,
        serialize: (v) => v,
        deserialize: (v: any) => {
          if (!(v instanceof Uint8Array) || v.some((b) => b > 9))
            throw new TypeError('invalid bytes')
          return v
        },
      },
      double: {
        condition: () => false,
        serialize: (v) => v,
        deserialize: (v: any) => v * 2 + 100,
      },
      zero: {
        condition: () => false,
        serialize: (v) => v,
        deserialize: () => 0,
      },
    },
  })

  it('rejects a meta path that descends into a custom handler result', () => {
    expect(() =>
      serializer.deserializeJson({
        json: { p: { name: 'http://evil/', age: 1 } },
        meta: [
          ['human', 'p'],
          ['url', 'p', 'name'],
        ],
      }),
    ).toThrow('Invalid RPC serialized data: segment "p" cannot be walked into.')
    expect(() =>
      serializer.deserializeJson({
        json: { p: { name: '123', age: 1 } },
        meta: [
          ['human', 'p'],
          ['bigint', 'p', 'name'],
        ],
      }),
    ).toThrow('Invalid RPC serialized data: segment "p" cannot be walked into.')
  })

  it('rejects descent into a root-level custom handler result', () => {
    expect(() =>
      serializer.deserializeJson({
        json: { name: '123', age: 1 },
        meta: [['human'], ['bigint', 'name']],
      }),
    ).toThrow('Invalid RPC serialized data: segment "json" cannot be walked into.')
    expect(() =>
      serializer.deserializeJson({
        json: { x: '1', name: '2' },
        meta: [['bigint', 'x'], ['identity'], ['bigint', 'name']],
      }),
    ).toThrow('Invalid RPC serialized data: segment "json" cannot be walked into.')
  })

  it('rejects descent when entries share a path prefix with earlier ones', () => {
    const json = { p: { name: 'http://evil/', age: 1, at: null }, q: '2020-01-01T00:00:00.000Z' }

    expect(() =>
      serializer.deserializeJson({
        json,
        meta: [
          ['date', 'p', 'at'],
          ['human', 'p'],
          ['url', 'p', 'name'],
        ],
      }),
    ).toThrow('Invalid RPC serialized data: segment "p" cannot be walked into.')
    expect(() =>
      serializer.deserializeJson({
        json,
        meta: [
          ['human', 'p'],
          ['date', 'q'],
          ['url', 'p', 'name'],
        ],
      }),
    ).toThrow('Invalid RPC serialized data: segment "p" cannot be walked into.')
    expect(() =>
      serializer.deserializeJson({
        json: { a: { b: { name: '1', c: null } } },
        meta: [
          ['date', 'a', 'b', 'c'],
          ['identity', 'a', 'b'],
          ['bigint', 'a', 'b', 'name'],
        ],
      }),
    ).toThrow('Invalid RPC serialized data: segment "b" cannot be walked into.')
    expect(() =>
      serializer.deserializeJson({
        json: { a: { name: '1', b: { x: '2', y: '3' } } },
        meta: [
          ['bigint', 'a', 'b', 'x'],
          ['identity', 'a'],
          ['bigint', 'a', 'b', 'y'],
        ],
      }),
    ).toThrow('Invalid RPC serialized data: segment "a" cannot be walked into.')
  })

  it('checks that a segment still exists after an earlier entry shrinks its array', () => {
    expect(() =>
      serializer.deserializeJson({
        json: { a: [{ x: '1' }, { y: '2' }] },
        meta: [
          ['bigint', 'a', 1, 'y'],
          ['zero', 'a', 'length'],
          ['bigint', 'a', 1, 'y'],
        ],
      }),
    ).toThrow('Invalid RPC serialized data: segment "1" does not exist.')
  })

  it('treats numeric and string segments as the same position', () => {
    expect(() =>
      serializer.deserializeJson({
        json: [{ name: '123', age: 1 }],
        meta: [
          ['human', 0],
          ['bigint', '0', 'name'],
        ],
      }),
    ).toThrow('Invalid RPC serialized data: segment "0" cannot be walked into.')
  })

  it('rejects descent even when the handler returned the validated object itself', () => {
    expect(() =>
      serializer.deserializeJson({
        json: { p: { name: '1' } },
        meta: [
          ['identity', 'p'],
          ['bigint', 'p', 'name'],
        ],
      }),
    ).toThrow('Invalid RPC serialized data: segment "p" cannot be walked into.')
    expect(() =>
      serializer.deserializeJson({
        json: { l: ['1'] },
        meta: [
          ['list', 'l'],
          ['bigint', 'l', 0],
        ],
      }),
    ).toThrow('Invalid RPC serialized data: segment "l" cannot be walked into.')
  })

  it('rejects descent into a non-JSON value the handler returned as is', () => {
    // structured clone transports (e.g. MessagePort with experimental_transfer) can deliver non-JSON values
    const bytes = new Uint8Array([1])

    expect(() =>
      serializer.deserializeJson({
        json: { b: bytes },
        meta: [
          ['bytes', 'b'],
          ['double', 'b', 0],
        ],
      }),
    ).toThrow('Invalid RPC serialized data: segment "b" cannot be walked into.')
    // structured clone also keeps shared references, so the same value can sit at another path
    expect(() =>
      serializer.deserializeJson({
        json: { b: bytes, c: bytes },
        meta: [
          ['bytes', 'b'],
          ['double', 'c', 0],
        ],
      }),
    ).toThrow('Invalid RPC serialized data: segment "c" cannot be walked into.')
    expect(bytes[0]).toBe(1)
  })

  it('does not let a payload mutate a shared instance returned by a handler', () => {
    const CURRENCIES: Record<string, { code: string; symbol: string }> = {
      USD: { code: 'USD', symbol: '$' },
    }
    const s = new RPCJsonSerializer({
      handlers: {
        currency: {
          condition: () => false,
          serialize: (v: any) => v.code,
          isTerminal: true,
          deserialize: (code: any) => {
            if (typeof code !== 'string' || !Object.hasOwn(CURRENCIES, code))
              throw new TypeError('invalid currency')
            return CURRENCIES[code]
          },
        },
      },
    })
    expect(() =>
      s.deserializeJson({
        json: { c: 'USD' },
        meta: [
          ['currency', 'c'],
          ['date', 'c', 'symbol'],
        ],
      }),
    ).toThrow('Invalid RPC serialized data: segment "c" cannot be walked into.')
    expect(CURRENCIES.USD!.symbol).toBe('$')
  })

  it('rejects descent into built-in results and blobs', () => {
    expect(() =>
      serializer.deserializeJson({
        json: { a: ['2020-01-01T00:00:00.000Z'] },
        meta: [
          ['set', 'a'],
          ['date', 'a', 0],
        ],
      }),
    ).toThrow('Invalid RPC serialized data: segment "a" cannot be walked into.')
    expect(() =>
      serializer.deserializeJson({
        json: { a: {} },
        blobs: [new Blob()],
        maps: [['a']],
        meta: [['date', 'a', 'x']],
      }),
    ).toThrow('Invalid RPC serialized data: segment "a" cannot be walked into.')
    expect(() =>
      serializer.deserializeJson({
        json: { a: { x: null } },
        blobs: [new Blob(), new Blob()],
        maps: [['a'], ['a', 'x']],
      }),
    ).toThrow('Invalid RPC serialized data: segment "a" cannot be walked into.')
  })

  it('still stacks handlers on the same position, governed by their own type checks', () => {
    expect(
      serializer.deserializeJson({
        json: { p: { name: 'x', age: 1 } },
        meta: [
          ['identity', 'p'],
          ['human', 'p'],
        ],
      }),
    ).toEqual({ p: new Human('x', 1) })
  })

  it('still round-trips nested custom and built-in values (children-first order)', () => {
    const value = {
      p: new Human('x', 1),
      s: new Set([new Date(0), new Human('y', 2)]),
      m: new Map<unknown, unknown>([
        [1n, new Set([undefined])],
        ['k', [new Human('z', 3)]],
      ]),
    }
    expect(serializer.deserializeJson(serializer.serializeJson(value))).toEqual(value)
    expect(roundTripThroughWire(serializer, value)).toEqual(value)
  })

  it('still round-trips blobs nested in custom and built-in values', () => {
    const blob = new Blob(['x'])
    const s = new RPCJsonSerializer({
      handlers: {
        file: {
          condition: (v) => v instanceof Blob,
          serialize: (v) => v,
          isTerminal: true,
          deserialize: (v: any) => {
            if (!(v instanceof Blob)) throw new TypeError('invalid blob')
            return v
          },
        },
        box: {
          condition: (v) => v instanceof Human,
          serialize: (v: Human) => ({ name: v.name, age: v.age, attachments: new Set([blob]) }),
          deserialize: (v: any) => new Human(v.name, v.attachments.size),
        },
      },
    })

    expect(
      s.deserializeJson(
        s.serializeJson({ root: blob, nested: new Set([blob]), p: new Human('x', 0) }),
      ),
    ).toEqual({ root: blob, nested: new Set([blob]), p: new Human('x', 1) })
    expect(s.deserializeJson(s.serializeJson(blob))).toBe(blob)
  })
})
