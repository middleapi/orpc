import { type } from 'arktype'
import * as z from 'zod'

import { ArkTypeToJsonSchemaConverter } from './converter'

describe('arkTypeToJsonSchemaConverter', () => {
  const converter = new ArkTypeToJsonSchemaConverter()

  describe('.condition', () => {
    it.each([
      ['arktype input schema', type({ name: 'string' }), 'input', true],
      ['arktype output schema', type('number'), 'output', true],
      ['non-arktype schema', z.string() as never, 'input', false],
      ['undefined schema', undefined, 'output', false],
    ] as const)('matches %s', (_, schema, direction, expected) => {
      expect(converter.condition(schema, direction)).toBe(expected)
    })
  })

  it('keeps converting when standard validation throws while checking optionality', () => {
    const schema = type('string')

    Object.defineProperty(schema, '~standard', {
      value: {
        ...schema['~standard'],
        validate: () => {
          throw new Error('validate failed')
        },
      },
    })

    expect(converter.convert(schema, 'input')).toEqual([{ type: 'string' }, false])
  })

  describe('optionality', () => {
    it.each([
      [
        'optional input schema',
        type('string | undefined'),
        'input',
        {
          anyOf: [{ type: 'string' }, {}],
        },
        true,
      ],
      [
        'optional output schema',
        type('string | undefined'),
        'output',
        {
          anyOf: [
            {
              type: 'string',
            },
            {},
          ],
        },
        true,
      ],
      [
        'required input schema',
        type('string'),
        'input',
        {
          type: 'string',
        },
        false,
      ],
      [
        'required output schema',
        type('string'),
        'output',
        {
          type: 'string',
        },
        false,
      ],
    ] as const)('marks %s correctly', (_, schema, direction, jsonSchema, optional) => {
      expect(converter.convert(schema, direction)).toEqual([jsonSchema, optional])
    })
  })

  describe('direction', () => {
    it.each([
      [
        'morph and default object',
        type({ a: 'string.numeric.parse', b: 'number = 5' }),
        {
          type: 'object',
          properties: {
            a: { type: 'string', pattern: expect.any(String) },
            b: { type: 'number', default: 5 },
          },
          required: ['a'],
        },
        {
          type: 'object',
          properties: {
            a: { type: 'number' },
            b: { type: 'number' },
          },
          required: ['a', 'b'],
        },
      ],
      [
        'pipe with output type',
        type('string')
          .pipe((s) => s.length)
          .to('number'),
        { type: 'string' },
        { type: 'number' },
      ],
      ['unconstrained pipe', type('string').pipe((s) => s.length), { type: 'string' }, {}],
    ] as const)('converts %s from the matching side', (_, schema, input, output) => {
      expect(converter.convert(schema, 'input')).toEqual([input, false])
      expect(converter.convert(schema, 'output')).toEqual([output, false])
    })
  })

  describe('native type extensions', () => {
    it.each([
      [
        type('bigint'),
        {
          'type': 'string',
          'x-native-type': 'bigint',
          'pattern': '^-?[0-9]+$',
        },
      ],
      [
        type('Date'),
        {
          'type': 'string',
          'x-native-type': 'date',
          'format': 'date-time',
        },
      ],
      [type('File'), { type: 'string', contentMediaType: '*/*' }],
      [type('Blob'), { type: 'string', contentMediaType: '*/*' }],
    ] as const)('extends conversion for %s', (schema, jsonSchema) => {
      expect(converter.convert(schema, 'input')).toEqual([jsonSchema, false])
    })

    it('converts files nested in objects', () => {
      expect(converter.convert(type({ avatar: 'File', name: 'string' }), 'input')).toEqual([
        {
          type: 'object',
          properties: {
            avatar: { type: 'string', contentMediaType: '*/*' },
            name: { type: 'string' },
          },
          required: ['avatar', 'name'],
        },
        false,
      ])
    })

    it.each([
      ['instanceof types', type.instanceOf(Map)],
      ['domains', type('symbol')],
    ])('leaves other %s to the fallback option', (_, schema) => {
      expect(converter.convert(schema, 'input')).toEqual([{}, false])
    })
  })

  describe('default values', () => {
    const date = new Date('2020-01-01')
    const bigint = { 'type': 'string', 'pattern': '^-?[0-9]+$', 'x-native-type': 'bigint' }

    it.each([
      ['bigint', type({ a: 'bigint = 1n' }), { ...bigint, default: '1' }],
      ['string', type({ a: 'string = "x"' }), { type: 'string', default: 'x' }],
      [
        'array',
        type({ a: ['string[]', '=', () => ['x']] }),
        { type: 'array', items: { type: 'string' }, default: ['x'] },
      ],
      [
        'Date',
        type({ a: ['Date', '=', () => date] }),
        { 'type': 'string', 'format': 'date-time', 'x-native-type': 'date', 'default': date },
      ],
    ] as const)('keeps %s defaults', (_, schema, a) => {
      expect(converter.convert(schema, 'input')).toEqual([
        { type: 'object', properties: { a } },
        false,
      ])
    })

    it.each([
      [
        'nested bigint',
        type({ a: ['bigint[]', '=', () => [1n]] }),
        { type: 'array', items: bigint },
      ],
      ['symbol', type({ a: ['symbol', '=', Symbol('x')] }), {}],
    ] as const)('omits %s defaults', (_, schema, a) => {
      const [jsonSchema] = converter.convert(schema, 'input')

      expect(jsonSchema).toStrictEqual({ type: 'object', properties: { a } })
    })

    it('supports custom fallbacks', () => {
      const schema = type({ a: 'bigint = 1n' })
      const passthrough = new ArkTypeToJsonSchemaConverter({ fallback: (ctx) => ctx.base })
      const custom = new ArkTypeToJsonSchemaConverter({
        fallback: (ctx) => (ctx.code === 'defaultValue' ? ('custom' as any) : ctx.base),
      })

      expect(passthrough.convert(schema, 'input')).toEqual([
        { type: 'object', properties: { a: { ...bigint, default: '1' } } },
        false,
      ])
      expect(custom.convert(schema, 'input')).toEqual([
        { type: 'object', properties: { a: { ...bigint, default: 'custom' } } },
        false,
      ])
    })
  })

  it('passes built-in fallback mutations through custom handlers', () => {
    const functionConverter = new ArkTypeToJsonSchemaConverter({
      fallback: (ctx) => {
        return {
          ...ctx.base,
          title: '__EXTENDED__',
        }
      },
    })

    expect(functionConverter.convert(type('bigint'), 'input')).toEqual([
      {
        'pattern': '^-?[0-9]+$',
        'title': '__EXTENDED__',
        'type': 'string',
        'x-native-type': 'bigint',
      },
      false,
    ])

    const objectConverter = new ArkTypeToJsonSchemaConverter({
      fallback: {
        date: () => ({ type: 'string', title: '__DATE__' }),
        default: (ctx) => {
          return {
            ...ctx.base,
            title: '__EXTENDED__',
          }
        },
      },
    })

    expect(objectConverter.convert(type({ a: 'Date', b: 'bigint' }), 'input')).toEqual([
      {
        properties: {
          a: {
            title: '__DATE__',
            type: 'string',
          },
          b: {
            'pattern': '^-?[0-9]+$',
            'title': '__EXTENDED__',
            'type': 'string',
            'x-native-type': 'bigint',
          },
        },
        required: ['a', 'b'],
        type: 'object',
      },
      false,
    ])
  })

  it('calls object fallbacks as methods', () => {
    const fallback = {
      title: '__TITLE__',
      default(ctx: { base?: object | undefined }) {
        return { ...ctx.base, title: this.title }
      },
    }
    const converter = new ArkTypeToJsonSchemaConverter({ fallback })

    expect(converter.convert(type('bigint'), 'input')[0]).toMatchObject({ title: '__TITLE__' })
  })

  describe('cache option', () => {
    it('reuses conversion results per schema and direction when enabled', () => {
      const converter = new ArkTypeToJsonSchemaConverter({ cache: true })
      const schema = type('string')
      // arktype interns types, so the same definition returns the same instance/spy across tests
      const toJsonSchema = vi.spyOn(schema, 'toJsonSchema')
      toJsonSchema.mockClear()

      const input = converter.convert(schema, 'input')
      expect(input).toEqual([{ type: 'string' }, false])
      expect(converter.convert(schema, 'input')).toBe(input)
      expect(toJsonSchema).toHaveBeenCalledTimes(1)

      const output = converter.convert(schema, 'output')
      expect(output).toEqual([{ type: 'string' }, false])
      expect(output).not.toBe(input)
      expect(converter.convert(schema, 'output')).toBe(output)
      expect(toJsonSchema).toHaveBeenCalledTimes(2)
    })

    it('converts on every call when disabled', () => {
      const schema = type('string')
      const toJsonSchema = vi.spyOn(schema, 'toJsonSchema')
      toJsonSchema.mockClear()

      const first = converter.convert(schema, 'input')
      const second = converter.convert(schema, 'input')

      expect(second).toEqual(first)
      expect(second).not.toBe(first)
      expect(toJsonSchema).toHaveBeenCalledTimes(2)
    })
  })
})
