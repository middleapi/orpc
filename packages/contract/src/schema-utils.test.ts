import { type } from 'arktype'
import * as v from 'valibot'
import * as z from 'zod'
import { isSchemaIssue, toPublicSchemaIssue } from './schema-utils'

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
    ['arktype', type({ a: 'number' })],
  ])('with schema: $0', async (name, schema) => {
    const { issues } = await schema['~standard'].validate({ a: 'invalid' })
    expect(issues?.every(isSchemaIssue)).toBe(true)
  })
})

describe('toPublicSchemaIssue', () => {
  it('keeps only message and path', async () => {
    const schema = v.object({ name: v.string() })
    const result = await schema['~standard'].validate({ name: { nested: 'value' } })

    expect(result.issues?.map(toPublicSchemaIssue)).toEqual([
      { message: 'Invalid type: Expected string but received Object', path: [{ key: 'name' }] },
    ])
  })

  it('reduces object path segments to { key }', () => {
    const issue = { message: 'invalid', path: ['a', { key: 1, input: [1, 2] }] }

    expect(toPublicSchemaIssue(issue)).toEqual({ message: 'invalid', path: ['a', { key: 1 }] })
  })
})
