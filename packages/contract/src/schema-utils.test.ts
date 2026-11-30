import * as arktype from 'arktype'
import * as v from 'valibot'
import * as z from 'zod'

import { isSchemaIssue, toPublicSchemaIssue, type } from './schema-utils'

describe('type', async () => {
  it('without map', async () => {
    const schema = type()
    const val = {}
    expect(((await schema['~standard'].validate(val)) as any).value).toBe(val)
  })

  it('with map', async () => {
    const val = {}
    const check = vi.fn().mockReturnValueOnce('__mapped__')
    const schema = type(check)
    expect(((await schema['~standard'].validate(val)) as any).value).toBe('__mapped__')
    expect(check).toHaveBeenCalledWith(val)
  })
})

describe('isSchemaIssue', async () => {
  it('works', () => {
    expect(isSchemaIssue({ message: 'hi' })).toBe(true)
    expect(isSchemaIssue({ message: 'hi', path: [] })).toBe(true)
    expect(isSchemaIssue({ message: 'hi', path: ['a', 1] })).toBe(true)
    expect(isSchemaIssue({ message: 'hi', path: [{ key: 'a' }, { key: 1 }] })).toBe(true)
    expect(isSchemaIssue({ message: 'hi', path: [{ key: 'a' }, 'b'] })).toBe(true)

    expect(isSchemaIssue({})).toBe(false)
    expect(isSchemaIssue({ message: 123 })).toBe(false)
    expect(isSchemaIssue({ message: 'hi', path: 'invalid' })).toBe(false)
    expect(isSchemaIssue({ message: 'hi', path: [{}] })).toBe(false)
  })

  it.each([
    ['zod', z.object({ a: z.number() })],
    ['valibot', v.object({ a: v.number() })],
    ['arktype', arktype.type({ a: 'number' })],
  ])('with schema: $0', async (name, schema) => {
    const { issues } = await schema['~standard'].validate({ a: 'invalid' })
    expect(issues?.every(isSchemaIssue)).toBe(true)
  })
})

it('toPublicSchemaIssue', () => {
  expect(
    toPublicSchemaIssue({
      message: 'a',
      path: [{ key: 'tags', input: '__input__' } as any, 1],
      input: '__input__',
    } as any),
  ).toEqual({ message: 'a', path: [{ key: 'tags' }, 1] })
  expect(toPublicSchemaIssue({ message: 'b' })).toEqual({ message: 'b' })
})

describe('toPublicSchemaIssue cuts the path at a non-property key', () => {
  it.each([[{ key: [[1]] }], [{ key: { a: 1 } }], [{ key: null }], [null], [[1]]])(
    'segment: %j',
    (segment) => {
      expect(
        toPublicSchemaIssue({ message: 'a', path: ['a', { key: 'b' }, segment as any, 'c'] }),
      ).toEqual({ message: 'a', path: ['a', { key: 'b' }] })
    },
  )

  it('valibot map and set keys', async () => {
    const schema = v.object({ map: v.map(v.string(), v.number()), set: v.set(v.string()) })
    const { issues } = await schema['~standard'].validate({
      map: new Map([[[1], 1]]),
      set: new Set([1]),
    })

    expect(issues?.map(toPublicSchemaIssue)).toEqual([
      { message: expect.any(String), path: [{ key: 'map' }] },
      { message: expect.any(String), path: [{ key: 'set' }] },
    ])
  })
})
