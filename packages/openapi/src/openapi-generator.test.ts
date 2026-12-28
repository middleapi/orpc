import type { AnySchema } from '@orpc/contract'
import { oc } from '@orpc/contract'
import type { JsonSchema } from '@orpc/json-schema'
import { visitJsonSchemaRefs } from '@orpc/json-schema'
import * as arktype from 'arktype'
import * as z from 'zod'

import { testSchema, testSchemaConverter, zodJsonSchemaConverter } from '../tests/__shared__/schema'
import { openapi } from './meta'
import { OpenAPIGenerator, OpenAPIGeneratorError } from './openapi-generator'

describe('openAPIGenerator basic & options', () => {
  const generator = new OpenAPIGenerator({ converters: [zodJsonSchemaConverter] })

  it('starts from the default base document', async () => {
    await expect(generator.generate({})).resolves.toEqual({
      openapi: '3.2.0',
      info: {
        title: 'API Reference',
        version: '0.0.0',
      },
    })
  })

  it('generates QUERY operations in the default OpenAPI 3.2 document', async () => {
    const doc = await generator.generate({
      search: oc
        .meta(openapi({ method: 'QUERY', path: '/search' }))
        .input(z.object({ term: z.string() }))
        .output(z.object({ result: z.string() })),
    })

    expect(doc.openapi).toBe('3.2.0')
    expect(doc.paths?.['/search']?.query).toEqual(
      expect.objectContaining({
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: expect.objectContaining({
                properties: { term: { type: 'string' } },
                required: ['term'],
              }),
            },
          },
        },
        responses: {
          200: expect.objectContaining({
            content: {
              'application/json': {
                schema: expect.objectContaining({
                  properties: { result: { type: 'string' } },
                  required: ['result'],
                }),
              },
            },
          }),
        },
      }),
    )
  })

  it('rejects QUERY operations when an older OpenAPI version is requested', async () => {
    await expect(
      generator.generate(
        {
          search: oc.meta(openapi({ method: 'QUERY', path: '/search' })),
        },
        { version: '3.1.2' },
      ),
    ).rejects.toThrow('QUERY operations require OpenAPI 3.2, but version "3.1.2" was requested.')
  })

  it('merges the provided base document and serialize the result', async () => {
    const serializer = {
      serializeJson: vi.fn((document) => ({ json: document })),
      deserializeJson: vi.fn(),
    }

    const generator = new OpenAPIGenerator({ serializer, converters: [zodJsonSchemaConverter] })

    const doc = await generator.generate(
      {},
      {
        base: {
          info: {
            title: 'Planet API',
            version: '1.2.3',
          },
          servers: [{ url: 'https://api.example.com' }],
        },
      },
    )

    expect(serializer.serializeJson).toHaveBeenCalledWith({
      openapi: '3.2.0',
      info: {
        title: 'Planet API',
        version: '1.2.3',
      },
      servers: [{ url: 'https://api.example.com' }],
    })

    expect(doc).toEqual({
      openapi: '3.2.0',
      info: {
        title: 'Planet API',
        version: '1.2.3',
      },
      servers: [{ url: 'https://api.example.com' }],
    })
  })

  it('does not mutate the provided base document', async () => {
    const base = {
      info: { title: 'Planet API', version: '1.2.3' },
      components: {
        schemas: {
          Existing: { type: 'string' } as any,
        },
      },
    }
    const snapshot = structuredClone(base)

    const doc = await generator.generate(
      {
        planet: oc.input(z.object({ planet: z.object({ id: z.string() }).meta({ id: 'Planet' }) })),
      },
      { base },
    )

    expect(doc.components?.schemas).toEqual({
      Existing: { type: 'string' },
      Planet: expect.any(Object),
    })
    expect(base).toEqual(snapshot)
  })

  it('invokes filter with the walked path and excludes filtered procedures', async () => {
    const publicProcedure = oc.meta(openapi({ method: 'GET' }))
    const privateProcedure = oc.meta(openapi({ method: 'GET' }))

    const filter = vi.fn(
      (procedure, path) => procedure !== privateProcedure && path.join('.') !== 'admin.private',
    )

    const doc = await generator.generate(
      {
        public: publicProcedure,
        admin: {
          private: privateProcedure,
        },
      },
      {
        filter,
      },
    )

    expect(filter).toHaveBeenCalledTimes(2)
    expect(filter).toHaveBeenNthCalledWith(1, publicProcedure, ['public'])
    expect(filter).toHaveBeenNthCalledWith(2, privateProcedure, ['admin', 'private'])

    expect(doc.paths).toEqual({
      '/public': {
        get: expect.any(Object),
      },
    })
  })

  it('fallback to StandardJsonSchemaConverter', async () => {
    const condition = vi.fn(() => false)
    const generator = new OpenAPIGenerator({ converters: [{ condition, convert: vi.fn() }] })

    const procedure = oc.input(arktype.type({ name: 'string' }))

    const spec = await generator.generate(procedure)

    // ensure it prioritizes the provided converters
    expect(condition).toHaveBeenCalledTimes(2)
    expect(spec.paths?.['/']).toEqual({
      post: expect.objectContaining({
        requestBody: expect.objectContaining({
          content: {
            'application/json': expect.objectContaining({
              schema: {
                properties: {
                  name: {
                    type: 'string',
                  },
                },
                required: ['name'],
                type: 'object',
              },
            }),
          },
        }),
      }),
    })
  })

  it('supports arbitrary schemas through custom converters', async () => {
    const generator = new OpenAPIGenerator({ converters: [testSchemaConverter] })

    const doc = await generator.generate({
      createPlanet: oc
        .meta(openapi({ method: 'POST', path: '/planets' }))
        .input(
          testSchema({
            type: 'object',
            properties: { name: { type: 'string' } },
            required: ['name'],
          }),
        )
        .output(
          testSchema({
            type: 'object',
            properties: { id: { type: 'string' } },
            required: ['id'],
          }),
        ),
    })

    expect(doc.paths?.['/planets']?.post).toEqual(
      expect.objectContaining({
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: { name: { type: 'string' } },
                required: ['name'],
              },
            },
          },
        },
        responses: {
          200: {
            description: 'OK',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { id: { type: 'string' } },
                  required: ['id'],
                },
              },
            },
          },
        },
      }),
    )
  })

  it('converts inputs with the "input" direction and outputs with the "output" direction', async () => {
    const generator = new OpenAPIGenerator({ converters: [testSchemaConverter] })

    const directionalSchema = () =>
      testSchema(
        { type: 'object', properties: { raw: { type: 'string' } }, required: ['raw'] },
        {
          output: {
            type: 'object',
            properties: { parsed: { type: 'number' } },
            required: ['parsed'],
          },
        },
      )

    const doc = await generator.generate({
      transform: oc.input(directionalSchema()).output(directionalSchema()),
    })

    expect(doc.paths?.['/transform']?.post).toEqual(
      expect.objectContaining({
        requestBody: expect.objectContaining({
          content: {
            'application/json': {
              schema: expect.objectContaining({
                properties: { raw: { type: 'string' } },
              }),
            },
          },
        }),
        responses: {
          200: expect.objectContaining({
            content: {
              'application/json': {
                schema: expect.objectContaining({
                  properties: { parsed: { type: 'number' } },
                }),
              },
            },
          }),
        },
      }),
    )
  })

  it('derives the path and operationId from router segments', async () => {
    const doc = await generator.generate({
      admin: {
        listUsers: oc.input(z.object({ page: z.number().optional() })),
      },
    })

    expect(doc.paths).toEqual({
      '/admin/listUsers': {
        post: expect.objectContaining({
          operationId: 'admin.listUsers',
        }),
      },
    })
  })

  it('applies route metadata: method, prefix, path, operationId, tags, summary, description, deprecated', async () => {
    const doc = await generator.generate({
      getPlanet: oc
        .meta(
          openapi({
            method: 'GET',
            prefix: '/api/v2',
            path: '/planets/{id}',
            operationId: 'getPlanetById',
            tags: ['planets'],
            summary: 'Get a planet',
            description: 'Returns a single planet.',
            deprecated: true,
          }),
        )
        .input(z.object({ id: z.string() })),
    })

    expect(doc.paths?.['/api/v2/planets/{id}']).toEqual({
      get: expect.objectContaining({
        operationId: 'getPlanetById',
        tags: ['planets'],
        summary: 'Get a planet',
        description: 'Returns a single planet.',
        deprecated: true,
        parameters: [expect.objectContaining({ name: 'id', in: 'path', required: true })],
      }),
    })
  })

  it('merges multiple procedures on the same path into a single path item', async () => {
    const doc = await generator.generate({
      listPlanets: oc.meta(openapi({ method: 'GET', path: '/planets' })),
      createPlanet: oc
        .meta(openapi({ method: 'POST', path: '/planets' }))
        .input(z.object({ name: z.string() })),
    })

    expect(doc.paths?.['/planets']).toEqual({
      get: expect.objectContaining({ operationId: 'listPlanets' }),
      post: expect.objectContaining({ operationId: 'createPlanet' }),
    })
  })

  it('replaces the whole operation with an openapi.spec object, bypassing generation', async () => {
    const doc = await generator.generate({
      // this procedure would normally throw: GET with non-object input schema
      getPlanet: oc
        .meta(
          openapi({
            method: 'GET',
            spec: { operationId: 'custom.getPlanet' },
          }),
        )
        .input(z.string()),
    })

    expect(doc.paths?.['/getPlanet']).toEqual({
      get: { operationId: 'custom.getPlanet' },
    })
  })

  it('extends the generated operation with an openapi.spec function', async () => {
    const doc = await generator.generate({
      getPlanet: oc.meta(
        openapi({
          method: 'GET',
          spec: (current) => ({ ...current, security: [{ bearerAuth: [] }] }),
        }),
      ),
    })

    expect(doc.paths?.['/getPlanet']).toEqual({
      get: expect.objectContaining({
        operationId: 'getPlanet',
        security: [{ bearerAuth: [] }],
      }),
    })
  })

  it('merges multiple input and loose output schemas with allOf', async () => {
    const doc = await generator.generate({
      planet: oc
        .input(z.looseObject({ name: z.string() }))
        .input(z.looseObject({ note: z.string() }).optional())
        .output(z.looseObject({ id: z.string() }))
        .output(z.looseObject({ slug: z.string() })),
    })

    expect(doc.paths?.['/planet']?.post).toEqual(
      expect.objectContaining({
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                allOf: [
                  expect.objectContaining({ required: ['name'] }),
                  expect.objectContaining({ required: ['note'] }),
                ],
              },
            },
          },
        },
        responses: {
          200: expect.objectContaining({
            content: {
              'application/json': {
                schema: {
                  allOf: [
                    expect.objectContaining({ required: ['id'] }),
                    expect.objectContaining({ required: ['slug'] }),
                  ],
                },
              },
            },
          }),
        },
      }),
    )
  })

  describe('stacked output schemas', () => {
    const generator = new OpenAPIGenerator({
      converters: [zodJsonSchemaConverter, testSchemaConverter],
    })

    const generateOutput = async (...schemas: AnySchema[]) => {
      const procedure = schemas.reduce((builder, schema) => builder.output(schema), oc as any)
      const doc = await generator.generate({ planet: procedure })
      return (doc.paths?.['/planet']?.post?.responses?.['200'] as any).content['application/json']
        ?.schema
    }

    it('documents only the first schema when it strips the fields of the others', async () => {
      await expect(
        generateOutput(
          z.object({ id: z.string() }),
          z.object({ id: z.string(), secret: z.string() }),
        ),
      ).resolves.toEqual({
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      })
    })

    it('documents the fields a loose schema lets through', async () => {
      await expect(
        generateOutput(
          z.looseObject({ id: z.string() }),
          // strips `secret`
          z.object({ id: z.number(), name: z.string(), note: z.string().optional() }),
          z.object({ secret: z.string() }),
        ),
      ).resolves.toEqual({
        allOf: [
          expect.objectContaining({ properties: { id: { type: 'string' } }, required: ['id'] }),
          {
            type: 'object',
            properties: { name: { type: 'string' }, note: { type: 'string' } },
            required: ['name'],
          },
        ],
      })
    })

    it('documents the fields loose nested objects let through', async () => {
      await expect(
        generateOutput(
          z.looseObject({ body: z.looseObject({ id: z.string() }), headers: z.object({}) }),
          z.looseObject({
            body: z.looseObject({ name: z.string() }),
            headers: z.looseObject({ 'x-secret': z.string() }),
          }),
        ),
      ).resolves.toEqual({
        allOf: [
          expect.objectContaining({ required: ['body', 'headers'] }),
          {
            type: 'object',
            properties: {
              body: {
                type: 'object',
                properties: { name: { type: 'string' } },
                required: ['name'],
              },
            },
          },
        ],
      })
    })

    it('documents the fields loose objects let through inside a strict one', async () => {
      await expect(
        generateOutput(
          z.object({ body: z.looseObject({ id: z.string() }) }),
          z.object({ body: z.looseObject({ name: z.string() }), secret: z.string() }),
        ),
      ).resolves.toEqual({
        allOf: [
          expect.objectContaining({ required: ['body'], additionalProperties: false }),
          {
            type: 'object',
            properties: {
              body: {
                type: 'object',
                properties: { name: { type: 'string' } },
                required: ['name'],
              },
            },
          },
        ],
      })
    })

    it('keeps the members of a union whose fields a loose schema lets through', async () => {
      await expect(
        generateOutput(
          z.looseObject({ id: z.string() }),
          z.union([
            z.object({ id: z.string(), type: z.literal('a'), x: z.string() }),
            z.object({ id: z.string(), type: z.literal('b'), y: z.number() }),
            // rejected by the first schema
            z.string(),
          ]),
        ),
      ).resolves.toEqual({
        allOf: [
          expect.objectContaining({ properties: { id: { type: 'string' } }, required: ['id'] }),
          {
            anyOf: [
              {
                type: 'object',
                properties: { type: { type: 'string', const: 'a' }, x: { type: 'string' } },
                required: ['type', 'x'],
              },
              {
                type: 'object',
                properties: { type: { type: 'string', const: 'b' }, y: { type: 'number' } },
                required: ['type', 'y'],
              },
            ],
          },
        ],
      })
    })

    it('keeps the members of a union that accept any object', async () => {
      await expect(
        generateOutput(
          z.looseObject({ id: z.string() }),
          z.union([z.looseObject({ x: z.string() }), z.unknown()]),
        ),
      ).resolves.toEqual({
        allOf: [
          expect.objectContaining({ properties: { id: { type: 'string' } }, required: ['id'] }),
          {
            anyOf: [
              { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
              { type: 'object', properties: {} },
            ],
          },
        ],
      })
    })

    it('keeps the members of a union that are nullable objects', async () => {
      const nullable = z.unknown().meta({
        type: ['object', 'null'],
        properties: { y: { type: 'number' } },
        required: ['y'],
      })

      await expect(
        generateOutput(
          z.looseObject({ id: z.string() }),
          z.union([z.looseObject({ x: z.string() }), nullable]),
        ),
      ).resolves.toEqual({
        allOf: [
          expect.objectContaining({ properties: { id: { type: 'string' } }, required: ['id'] }),
          {
            anyOf: [
              { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
              { type: 'object', properties: { y: { type: 'number' } }, required: ['y'] },
            ],
          },
        ],
      })
    })

    it('drops only the members of a union that are never objects', async () => {
      await expect(
        generateOutput(
          z.looseObject({ id: z.string() }),
          z.union([
            z.looseObject({ x: z.string() }),
            z.unknown().meta({ type: ['object', 'null'] }),
            z.literal('none'),
            z.array(z.string()),
            z.null(),
          ]),
        ),
      ).resolves.toEqual({
        allOf: [
          expect.objectContaining({ properties: { id: { type: 'string' } }, required: ['id'] }),
          {
            anyOf: [
              { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
              { type: 'object', properties: {} },
            ],
          },
        ],
      })
    })

    it('keeps the members of a union several loose schemas let through', async () => {
      await expect(
        generateOutput(
          z.looseObject({ id: z.string() }),
          z.looseObject({ name: z.string() }),
          z.union([z.looseObject({ x: z.string() }), z.looseObject({ y: z.number() })]),
        ),
      ).resolves.toEqual({
        allOf: [
          expect.objectContaining({ properties: { id: { type: 'string' } }, required: ['id'] }),
          { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
          {
            anyOf: [
              { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
              { type: 'object', properties: { y: { type: 'number' } }, required: ['y'] },
            ],
          },
        ],
      })
    })

    it('documents the fields a loose body of a detailed output lets through', async () => {
      const doc = await generator.generate({
        planet: oc
          .meta(openapi({ outputStructure: 'detailed' }))
          .output(z.object({ body: z.looseObject({ id: z.string() }) }))
          .output(z.object({ body: z.looseObject({ name: z.string() }) })),
      })

      const response = doc.paths?.['/planet']?.post?.responses?.['200'] as any
      expect(response.content['application/json'].schema).toEqual({
        allOf: [
          expect.objectContaining({ properties: { id: { type: 'string' } }, required: ['id'] }),
          { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
        ],
      })
    })

    it('makes the fields optional when the first schema does not say whether it strips them', async () => {
      const id: JsonSchema = {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      }
      const name: JsonSchema = {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      }

      await expect(generateOutput(testSchema(id), testSchema(name))).resolves.toEqual({
        allOf: [id, { type: 'object', properties: { name: { type: 'string' } } }],
      })
    })

    it('documents only the first schema when it is not an object', async () => {
      await expect(generateOutput(z.string(), z.string().min(1))).resolves.toEqual({
        type: 'string',
      })
    })
  })

  it('keeps merged request bodies optional when every input schema is optional', async () => {
    const doc = await generator.generate({
      planet: oc
        .input(z.looseObject({ name: z.string() }).optional())
        .input(z.looseObject({ note: z.string() }).optional()),
    })

    expect((doc.paths?.['/planet']?.post?.requestBody as any).required).toBeUndefined()
  })

  it('resolves $ref schemas when choosing query styles and body content types', async () => {
    const Status = z.enum(['a', 'b']).meta({ id: 'Status' })

    const doc = await generator.generate({
      list: oc
        .meta(openapi({ method: 'GET', path: '/list' }))
        .input(z.object({ status: Status, statuses: z.union([Status, z.array(Status)]) })),
      download: oc
        .meta(openapi({ method: 'GET', path: '/download', outputStructure: 'detailed' }))
        .output(
          z.union([
            z.object({ status: z.literal(200), body: z.file().meta({ id: 'Download' }) }),
            z.object({ status: z.literal(201), body: z.object({ id: z.string() }) }),
          ]),
        ),
    })

    expect(doc.paths?.['/list']?.get?.parameters).toEqual([
      {
        in: 'query',
        name: 'status',
        required: true,
        allowEmptyValue: true,
        allowReserved: true,
        schema: { $ref: '#/components/schemas/Status' },
      },
      {
        in: 'query',
        name: 'statuses',
        required: true,
        allowEmptyValue: true,
        allowReserved: true,
        schema: {
          anyOf: [
            { $ref: '#/components/schemas/Status' },
            { type: 'array', items: { $ref: '#/components/schemas/Status' } },
          ],
        },
      },
    ])

    expect(doc.paths?.['/download']?.get?.responses).toEqual({
      200: {
        description: 'OK',
        content: { '*/*': { schema: { $ref: '#/components/schemas/Download' } } },
      },
      201: {
        description: 'OK',
        content: {
          'application/json': {
            schema: expect.objectContaining({ properties: { id: { type: 'string' } } }),
          },
        },
      },
    })
  })

  it('treats boolean schemas as unconstrained', async () => {
    const generator = new OpenAPIGenerator({ converters: [testSchemaConverter] })

    const doc = await generator.generate({
      ping: oc.input(testSchema(true)),
    })

    expect(doc.paths?.['/ping']?.post?.requestBody).toBeUndefined()
  })

  it('strips the $schema field from converted schemas', async () => {
    const generator = new OpenAPIGenerator({ converters: [testSchemaConverter] })

    const doc = await generator.generate({
      ping: oc.input(
        testSchema({
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
        } as any),
      ),
    })

    expect(
      (doc.paths?.['/ping']?.post?.requestBody as any).content['application/json'].schema,
    ).toEqual({
      type: 'object',
    })
  })

  it('aggregates all generator errors into a single OpenAPIGeneratorError', async () => {
    const error = await generator
      .generate({
        first: oc.meta(openapi({ path: '/planets/{id}' })),
        nested: {
          second: oc.meta(openapi({ method: 'GET' })).input(z.string()),
        },
      })
      .then(
        () => {
          throw new Error('expected generate to reject')
        },
        (e) => e,
      )

    expect(error).toBeInstanceOf(OpenAPIGeneratorError)
    expect(error.message).toContain('Failed to generate the OpenAPI document (2 errors)')
    expect(error.message).toContain('Procedure at first:')
    expect(error.message).toContain('Procedure at nested.second:')

    const single = await generator
      .generate({
        only: oc.meta(openapi({ method: 'GET' })).input(z.string()),
      })
      .then(
        () => {
          throw new Error('expected generate to reject')
        },
        (e) => e,
      )

    expect(single.message).toContain('Failed to generate the OpenAPI document (1 error)')

    const root = await generator
      .generate(oc.meta(openapi({ method: 'GET' })).input(z.string()))
      .then(
        () => {
          throw new Error('expected generate to reject')
        },
        (e) => e,
      )

    expect(root.message).toContain('Procedure at (root):')

    const emptyKey = await generator
      .generate({
        '': oc.meta(openapi({ method: 'GET' })).input(z.string()),
      })
      .then(
        () => {
          throw new Error('expected generate to reject')
        },
        (e) => e,
      )

    expect(emptyKey.message).toContain('Procedure at : ')
    expect(emptyKey.message).not.toContain('(root)')
  })

  it.each([
    {
      name: 'the same method and path',
      paths: ['/users', '/users'] as const,
      message: 'GET /users is already documented by the procedure at first',
    },
    {
      name: 'a {+param} and a {param} at the same position',
      paths: ['/files/{+p}', '/files/{p}'] as const,
      message: 'GET /files/{p} is already documented by the procedure at first',
    },
    {
      name: 'path params that differ only by name',
      paths: ['/users/{id}', '/users/{name}'] as const,
      message: 'GET /users/{name} is already documented by the procedure at first',
    },
    {
      name: 'params with text around them that differ only by name',
      paths: ['/files/{id}.json', '/files/{name}.json'] as const,
      message: 'GET /files/{name}.json is already documented by the procedure at first',
    },
  ])('reports a collision instead of overwriting for $name', async ({ paths, message }) => {
    const input = z.object({ id: z.string(), p: z.string(), name: z.string() })
    const result = generator.generate({
      first: oc.meta(openapi({ method: 'GET', path: paths[0] })).input(input),
      second: oc.meta(openapi({ method: 'GET', path: paths[1] })).input(input),
    })

    await expect(result).rejects.toThrow('(1 error)')
    await expect(result).rejects.toThrow(`Procedure at second: ${message}`)
  })

  it('documents params with literal text around them in a segment as path parameters', async () => {
    const doc = await generator.generate({
      publish: oc
        .meta(openapi({ method: 'POST', path: '/apps/{id}:publish' }))
        .input(z.object({ id: z.string() })),
    })

    expect(doc.paths?.['/apps/{id}:publish']?.post?.parameters).toEqual([
      expect.objectContaining({ name: 'id', in: 'path', required: true }),
    ])
  })

  it('reports paths the router rejects', async () => {
    const result = generator.generate({
      split: oc.meta(openapi({ path: '/p/{name}-{version}.zip' })),
      lazy: oc.meta(openapi({ prefix: '/{a}{b}' })).router({
        ping: oc.meta(openapi({ path: '/ping' })),
      }),
      catchAlls: oc.meta(openapi({ path: '/{+a}/{+b}' })),
      badName: oc.meta(openapi({ path: '/x/{a.b}' })),
    })

    await expect(result).rejects.toThrow('(4 errors)')
    await expect(result).rejects.toThrow(
      'Procedure at split: OpenAPI path "/p/{name}-{version}.zip" has more than one param in a segment. Use one per segment.\n' +
        "  The OpenAPI handler can't route it.",
    )
    await expect(result).rejects.toThrow(
      'Procedure at lazy.ping: OpenAPI path "/{a}{b}/ping" has more than one param in a segment',
    )
    await expect(result).rejects.toThrow(
      'Procedure at catchAlls: OpenAPI path "/{+a}/{+b}" has more than one catch-all param ({+name}). Use one per path.',
    )
    await expect(result).rejects.toThrow(
      'Procedure at badName: OpenAPI path "/x/{a.b}" has an unsupported param name.',
    )
  })

  it('does not report collisions for filtered-out procedures', async () => {
    const doc = await generator.generate(
      {
        first: oc.meta(openapi({ method: 'GET', path: '/users' })),
        second: oc.meta(openapi({ method: 'GET', path: '/users' })),
      },
      {
        filter: (_, path) => path[0] !== 'second',
      },
    )

    expect(doc.paths?.['/users']).toEqual({
      get: expect.objectContaining({ operationId: 'first' }),
    })
  })

  it('reports duplicate operationIds', async () => {
    await expect(
      generator.generate({
        first: oc.meta(openapi({ method: 'GET', path: '/a', operationId: 'same' })),
        nested: {
          second: oc.meta(
            openapi({ method: 'GET', path: '/b', spec: (op) => ({ ...op, operationId: 'same' }) }),
          ),
        },
      }),
    ).rejects.toThrow(
      'Procedure at nested.second: operationId "same" is already used by the procedure at first',
    )
  })

  it('documents the success status for an optional detailed status', async () => {
    const doc = await generator.generate({
      create: oc
        .meta(openapi({ method: 'POST', outputStructure: 'detailed' }))
        .output(z.object({ status: z.literal(201).optional(), body: z.string() })),
    })

    expect(Object.keys(doc.paths?.['/create']?.post?.responses ?? {})).toEqual(['200', '201'])
  })

  it('rethrows non-generator errors immediately without wrapping', async () => {
    const generator = new OpenAPIGenerator({
      converters: [
        {
          condition: () => true,
          convert: () => {
            throw new Error('converter exploded')
          },
        },
      ],
    })

    const error = await generator
      .generate({
        ping: oc.input(z.string()),
      })
      .then(
        () => {
          throw new Error('expected generate to reject')
        },
        (e) => e,
      )

    expect(error).not.toBeInstanceOf(OpenAPIGeneratorError)
    expect(error.message).toBe('converter exploded')
  })
})

describe('openAPIGenerator version', () => {
  const generator = new OpenAPIGenerator({ converters: [testSchemaConverter] })

  const router = {
    planet: oc
      .meta(openapi({ method: 'GET', path: '/planets/{id}' }))
      .input(
        testSchema({ type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }),
      )
      .output(testSchema({ type: 'object', properties: { name: { type: ['string', 'null'] } } })),
  }

  const planetPath = {
    get: {
      operationId: 'planet',
      parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
      responses: {
        200: {
          description: 'OK',
          content: {
            'application/json': {
              schema: { type: 'object', properties: { name: { type: ['string', 'null'] } } },
            },
          },
        },
      },
    },
  }

  it.each(['3.2.0', '3.2.7'] as const)('generates OpenAPI %s', async (version) => {
    await expect(generator.generate(router, { version })).resolves.toEqual({
      openapi: version,
      info: { title: 'API Reference', version: '0.0.0' },
      paths: { '/planets/{id}': planetPath },
    })
  })

  it.each(['3.1.2', '3.1.0'] as const)('downgrades to OpenAPI %s', async (version) => {
    await expect(generator.generate(router, { version })).resolves.toEqual({
      openapi: version,
      info: { title: 'API Reference', version: '0.0.0' },
      paths: { '/planets/{id}': planetPath },
    })
  })

  it.each(['3.0.4', '3.0.0'] as const)('downgrades to OpenAPI %s', async (version) => {
    await expect(generator.generate(router, { version })).resolves.toEqual({
      openapi: version,
      info: { title: 'API Reference', version: '0.0.0' },
      paths: {
        '/planets/{id}': {
          get: {
            ...planetPath.get,
            responses: {
              200: {
                description: 'OK',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: { name: { type: 'string', nullable: true } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    })
  })

  it.each(['3.2.0', '3.1.0', '3.0.3'] as const)(
    'preserves error titles in OpenAPI %s',
    async (version) => {
      const doc = await generator.generate(
        {
          create: oc.meta(openapi({ method: 'POST', path: '/penguins' })).errors({
            PENGUIN_NAME_BANNED: {},
            PENGUIN_COLONY_FULL: {},
          }),
        },
        {
          version,
          errorStatuses: { PENGUIN_NAME_BANNED: 400, PENGUIN_COLONY_FULL: 400 },
        },
      )

      const response = doc.paths?.['/penguins']?.post?.responses?.['400']
      expect(response).toMatchObject({
        content: {
          'application/json': {
            schema: {
              oneOf: [
                { $ref: '#/components/schemas/PenguinNameBanned' },
                { $ref: '#/components/schemas/PenguinColonyFull' },
                { $ref: '#/components/schemas/UndefinedError' },
              ],
            },
          },
        },
      })
      expect(doc.components?.schemas).toMatchObject({
        PenguinNameBanned: { title: 'PENGUIN_NAME_BANNED' },
        PenguinColonyFull: { title: 'PENGUIN_COLONY_FULL' },
        UndefinedError: { title: 'UndefinedError' },
      })
    },
  )

  describe.each(['3.2.0', '3.1.1', '3.0.4'] as const)(
    'component names in OpenAPI %s',
    (version) => {
      const zodGenerator = new OpenAPIGenerator({ converters: [zodJsonSchemaConverter] })
      const ids = ['root~/', 'User Profile', 'api:User', 'Page<User>']

      const contract = {
        list: oc
          .meta(openapi({ method: 'GET', path: '/things' }))
          .output(
            z.object(
              Object.fromEntries(
                ids.map((id, i) => [`field${i}`, z.object({ value: z.literal(i) }).meta({ id })]),
              ),
            ),
          ),
      }

      function responseRefs(doc: Awaited<ReturnType<typeof zodGenerator.generate>>): string[] {
        const refs: string[] = []
        const response = doc.paths?.['/things']?.get?.responses?.['200'] as any
        visitJsonSchemaRefs(response.content['application/json'].schema, (ref) => refs.push(ref))
        return refs
      }

      it.each([
        ['default names', undefined, ['root__', 'User_Profile', 'api_User', 'Page_User_']],
        [
          'componentName results',
          (defName: string) => `Api ${defName}`,
          ['Api_root__', 'Api_User_Profile', 'Api_api_User', 'Api_Page_User_'],
        ],
      ])('sanitizes %s into valid component keys', async (_, componentName, keys) => {
        const doc = await zodGenerator.generate(contract, { version, componentName })

        expect(Object.keys(doc.components?.schemas ?? {})).toEqual(keys)
        expect(responseRefs(doc)).toEqual(keys.map((key) => `#/components/schemas/${key}`))
      })
    },
  )

  it.each(['3.2.0', '3.1.1', '3.0.4'] as const)(
    'keeps discriminator mapping refs resolvable in OpenAPI %s',
    async (version) => {
      const doc = await generator.generate(
        {
          adopt: oc.meta(openapi({ method: 'POST', path: '/adopt' })).input(
            testSchema({
              type: 'object',
              properties: {
                pet: {
                  oneOf: [{ $ref: '#/$defs/Cat' }, { $ref: '#/$defs/Dog' }],
                  discriminator: {
                    propertyName: 'kind',
                    mapping: { cat: '#/$defs/Cat', dog: '#/$defs/Dog' },
                  },
                },
              },
              $defs: {
                Cat: { type: 'object', properties: { kind: { const: 'cat' } } },
                Dog: { type: 'object', properties: { kind: { const: 'dog' } } },
              },
            }),
          ),
        },
        { version, componentName: (defName) => `X${defName}` },
      )

      expect(
        (doc.paths?.['/adopt']?.post?.requestBody as any)?.content?.['application/json']?.schema,
      ).toMatchObject({
        properties: {
          pet: {
            oneOf: [{ $ref: '#/components/schemas/XCat' }, { $ref: '#/components/schemas/XDog' }],
            discriminator: {
              propertyName: 'kind',
              mapping: { cat: '#/components/schemas/XCat', dog: '#/components/schemas/XDog' },
            },
          },
        },
      })
      expect(Object.keys(doc.components?.schemas ?? {})).toEqual(['XCat', 'XDog'])
    },
  )

  it('serializes non-JSON values', async () => {
    const doc = await generator.generate(
      {},
      {
        version: '3.0.4',
        base: {
          info: {
            'title': 'Planet API',
            'version': '1.0.0',
            'x-generated-at': new Date('2020-01-01T00:00:00.000Z'),
          },
        },
      },
    )

    expect(doc.info['x-generated-at']).toBe('2020-01-01T00:00:00.000Z')
  })

  it.each(['3.1.0', '3.0.4'] as const)(
    'downgrades non-JSON schema values as their serialized form in OpenAPI %s',
    async (version) => {
      const routerWith = (value: JsonSchema) => ({
        ping: oc
          .meta(openapi({ method: 'GET', path: '/ping' }))
          .output(testSchema({ type: 'object', properties: { value } })),
      })

      const infinity = await generator.generate(routerWith({ const: Infinity }), { version })
      const serialized = await generator.generate(routerWith({ const: null }), { version })

      expect(infinity).toEqual(serialized)
    },
  )
})
