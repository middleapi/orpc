import { OpenAPISerializer } from '../../openapi-serializer'
import { serializeBody, serializeHeaders } from './utils'

const serializer = new OpenAPISerializer()

describe('serializeBody', () => {
  const data = { a: 1, b: ['x'], date: new Date('2020-01-02T03:04:05.000Z') }
  const entries = [
    ['a', '1'],
    ['b[0]', 'x'],
    ['date', '2020-01-02T03:04:05.000Z'],
  ]

  it('encodes as FormData for the form-data hint', () => {
    const body = serializeBody(data, 'form-data', serializer)

    expect(body).toBeInstanceOf(FormData)
    expect(Array.from(body as FormData)).toEqual(entries)
  })

  it('encodes as URLSearchParams for the url-search-params hint', () => {
    const body = serializeBody(data, 'url-search-params', serializer)

    expect(body).toBeInstanceOf(URLSearchParams)
    expect(Array.from(body as URLSearchParams)).toEqual(entries)
  })

  it('leaves files out for the url-search-params hint', () => {
    const body = serializeBody(
      { a: 'x', nested: { file: new Blob(['x']) } },
      'url-search-params',
      serializer,
    )

    expect(Array.from(body as URLSearchParams)).toEqual([['a', 'x']])
  })

  it('ignores other hints', () => {
    for (const hint of [
      undefined,
      'json',
      'file',
      'octet-stream',
      'event-stream',
      'none',
    ] as const) {
      expect(serializeBody(data, hint, serializer)).toEqual(serializer.serialize(data))
    }
  })

  it.each([
    ['a', [['', 'a']]],
    [1, [['', '1']]],
    [null, []],
    [undefined, []],
    [
      ['x', 'y'],
      [
        ['0', 'x'],
        ['1', 'y'],
      ],
    ],
  ])('encodes a non-object root value: %s', (value, expected) => {
    for (const hint of ['form-data', 'url-search-params'] as const) {
      expect(Array.from(serializeBody(value, hint, serializer) as FormData)).toEqual(expected)
    }
  })

  it('keeps FormData and URLSearchParams bodies', () => {
    for (const hint of ['form-data', 'url-search-params'] as const) {
      for (const body of [new FormData(), new URLSearchParams('a=1')]) {
        expect(serializeBody(body, hint, serializer)).toBe(body)
      }
    }
  })
})

describe('serializeHeaders', () => {
  it('keeps string and string[] values as-is', () => {
    expect(
      serializeHeaders(
        {
          'x-string': 'value',
          'x-array': ['a', 'b'],
        },
        serializer,
      ),
    ).toEqual({
      'x-string': 'value',
      'x-array': ['a', 'b'],
    })
  })

  it('serializes non-string values into strings', () => {
    expect(
      serializeHeaders(
        {
          'x-number': 42,
          'x-boolean': true,
          'x-date': new Date('2020-01-02T03:04:05.000Z'),
          'x-array': ['a', 1, false, new Date('2020-01-02T03:04:05.000Z')],
        },
        serializer,
      ),
    ).toEqual({
      'x-number': '42',
      'x-boolean': 'true',
      'x-date': '2020-01-02T03:04:05.000Z',
      'x-array': ['a', '1', 'false', '2020-01-02T03:04:05.000Z'],
    })
  })

  it('serializes objects as comma-delimited key,value pairs', () => {
    expect(
      serializeHeaders(
        {
          'x-object': { enabled: true, count: 2 },
          'x-object-nested-date': { at: new Date('2020-01-02T03:04:05.000Z') },
          'x-object-skip-nullish': { keep: 'yes', skip: null, omit: undefined },
        },
        serializer,
      ),
    ).toEqual({
      'x-object': 'enabled,true,count,2',
      'x-object-nested-date': 'at,2020-01-02T03:04:05.000Z',
      'x-object-skip-nullish': 'keep,yes',
    })
  })

  it('merges values that serialize into arrays as a single comma-delimited line', () => {
    expect(
      serializeHeaders(
        {
          'x-set': new Set(['a', 'b']),
          'x-map': new Map([
            ['k1', 'v1'],
            ['k2', 'v2'],
          ]),
        },
        serializer,
      ),
    ).toEqual({
      'x-set': 'a,b',
      'x-map': 'k1,v1,k2,v2',
    })
  })

  it('treats only actual arrays as multi-value headers, array items stay a single line each', () => {
    expect(
      serializeHeaders(
        {
          'x-array': ['a', new Set(['b', 'c']), { k: 'v' }],
        },
        serializer,
      ),
    ).toEqual({
      'x-array': ['a', 'b,c', 'k,v'],
    })
  })

  it('drops undefined and null values, including array items', () => {
    const serialized = serializeHeaders(
      {
        'x-null': null,
        'x-undefined': undefined,
        'x-array': ['keep', null, undefined],
      },
      serializer,
    )

    expect(serialized).toEqual({ 'x-array': ['keep'] })
    expect(Object.keys(serialized)).toEqual(['x-array'])
  })

  it('ignores body-level serialize defaults like asFormData', () => {
    const formDataSerializer = new OpenAPISerializer({ serialize: { asFormData: true } })

    expect(
      serializeHeaders(
        {
          'x-string': 'value',
          'x-object': { enabled: true },
        },
        formDataSerializer,
      ),
    ).toEqual({
      'x-string': 'value',
      'x-object': 'enabled,true',
    })
  })

  it('prevents prototype injection via header keys', () => {
    const serialized = serializeHeaders(
      JSON.parse('{"__proto__": { "polluted": "yes" }, "constructor": "c", "toString": "t"}'),
      serializer,
    )

    expect(({} as any).polluted).toBeUndefined()

    // dangerous keys become plain own properties, not prototype-chain mutations
    expect(Object.getOwnPropertyDescriptor(serialized, '__proto__')?.value).toBe('polluted,yes')
    expect(Object.getOwnPropertyDescriptor(serialized, 'constructor')?.value).toBe('c')
    expect(Object.getOwnPropertyDescriptor(serialized, 'toString')?.value).toBe('t')
  })
})
