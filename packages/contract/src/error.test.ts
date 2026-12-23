import { ValidationError } from './error'
import { type } from './schema-utils'

it('validationError', () => {
  const issues = [{ path: ['a'], message: 'invalid' }] as any
  const schema = type<unknown>()
  const error = new ValidationError({
    message: 'Validation failed',
    issues,
    invalidData: { a: 1 },
    schema,
  })

  expect(error).toBeInstanceOf(Error)
  expect(error).toBeInstanceOf(ValidationError)
  expect(error.message).toBe('Validation failed')
  expect(error.issues).toBe(issues)
  expect(error.invalidData).toEqual({ a: 1 })
  expect(error.schema).toBe(schema)
})
