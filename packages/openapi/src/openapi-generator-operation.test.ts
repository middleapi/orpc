import { COMMON_ERROR_STATUSES } from '@orpc/client'
import type { AnyProcedureContract, AnySchema, ErrorMap } from '@orpc/contract'
import { asyncIteratorObject, error } from '@orpc/contract'
import type { JsonSchema } from '@orpc/json-schema'
import { combineJsonSchemasWithComposition, DelegatingJsonSchemaConverter } from '@orpc/json-schema'

import { testSchema, testSchemaConverter } from '../tests/__shared__/schema'
import type { OpenAPIMeta } from './meta'
import { OpenAPIComponentRegistry } from './openapi-generator-components'
import type { OpenAPIOperationContext } from './openapi-generator-operation'
import {
  buildErrorResponse,
  buildRequest,
  buildSuccessResponse,
  toOpenAPIPath,
} from './openapi-generator-operation'
import type { OpenAPIV3_2, OpenAPIVersion } from './types'
import { getDynamicPathParams } from './utils'

describe('openAPIGenerator operation builders', () => {
  function createContext(
    options: {
      version?: OpenAPIVersion
      schemas?: Record<string, any>
      errorStatuses?: Record<string, number>
      errorResponseBodySchema?: OpenAPIOperationContext['errorResponseBodySchema']
      errorResponseContentType?: string
    } = {},
  ) {
    const doc: OpenAPIV3_2.OpenAPIObject = {
      openapi: '3.2.0',
      info: { title: 'API Reference', version: '0.0.0' },
      ...(options.schemas ? { components: { schemas: options.schemas } } : {}),
    }

    const converter = new DelegatingJsonSchemaConverter([testSchemaConverter])

    const ctx: OpenAPIOperationContext = {
      version: options.version ?? '3.2.0',
      registry: new OpenAPIComponentRegistry(doc, undefined),
      convertSchemas: (schemas, direction) => {
        if (!schemas || schemas.length <= 1) {
          return converter.convert(schemas?.[0], direction)
        }

        const results = schemas.map((s) => converter.convert(s, direction))

        return [
          combineJsonSchemasWithComposition(
            'allOf',
            results.map(([jsonSchema]) => jsonSchema),
          ),
          results.every(([, optional]) => optional),
        ]
      },
      errorStatuses: options.errorStatuses ?? COMMON_ERROR_STATUSES,
      errorResponseBodySchema: options.errorResponseBodySchema,
      errorResponseContentType: options.errorResponseContentType ?? 'application/json',
    }

    const operation: OpenAPIV3_2.OperationObject = {}

    return { doc, ctx, operation }
  }

  function testDef(
    def: { inputs?: AnySchema[]; outputs?: AnySchema[]; errors?: ErrorMap } = {},
  ): AnyProcedureContract['~orpc'] {
    return {
      inputSchemas: def.inputs,
      outputSchemas: def.outputs,
      errorMap: def.errors ?? {},
    } as AnyProcedureContract['~orpc']
  }

  describe('toOpenAPIPath', () => {
    it('returns paths without dynamic params unchanged', () => {
      expect(toOpenAPIPath('/planets', undefined)).toBe('/planets')
    })

    it('normalizes dynamic params, including the {+param} form', () => {
      const path = '/planets/{id}/{+rest}' as const
      expect(toOpenAPIPath(path, getDynamicPathParams(path))).toBe('/planets/{id}/{rest}')
    })
  })

  describe('buildRequest', () => {
    it('does nothing for unconstrained inputs without dynamic params', () => {
      const { ctx, operation } = createContext()

      buildRequest(ctx, operation, testDef(), undefined, undefined)
      buildRequest(ctx, operation, testDef({ inputs: [testSchema(true)] }), undefined, undefined)

      expect(operation).toEqual({})
    })

    it('maps compact inputs to a request body', () => {
      const { ctx, operation } = createContext()

      buildRequest(
        ctx,
        operation,
        testDef({
          inputs: [
            testSchema({
              type: 'object',
              properties: { name: { type: 'string' } },
              required: ['name'],
            }),
          ],
        }),
        undefined,
        undefined,
      )

      expect(operation).toEqual({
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
      })
    })

    it('omits required for optional compact request bodies', () => {
      const { ctx, operation } = createContext()

      buildRequest(
        ctx,
        operation,
        testDef({
          inputs: [testSchema({ type: 'object' }, { optional: true })],
        }),
        undefined,
        undefined,
      )

      expect(operation.requestBody).toEqual({
        content: { 'application/json': { schema: { type: 'object' } } },
      })
    })

    it('maps compact path params and keeps the remaining fields in the body', () => {
      const { ctx, operation } = createContext()
      const path = '/planets/{id}' as const

      buildRequest(
        ctx,
        operation,
        testDef({
          inputs: [
            testSchema({
              type: 'object',
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                note: { type: 'string' },
              },
              required: ['id', 'name'],
              additionalProperties: false,
            }),
          ],
        }),
        { method: 'POST', path },
        getDynamicPathParams(path),
      )

      expect(operation.parameters).toEqual([
        { in: 'path', required: true, name: 'id', schema: { type: 'string' } },
      ])
      expect(operation.requestBody).toEqual({
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                note: { type: 'string' },
              },
              required: ['name'],
              additionalProperties: false,
            },
          },
        },
      })
    })

    it('applies params styles to path parameters', () => {
      const { ctx, operation } = createContext()
      const path = '/planets/{id}/{tags}/{filters}' as const

      buildRequest(
        ctx,
        operation,
        testDef({
          inputs: [
            testSchema({
              type: 'object',
              properties: {
                id: { type: 'string' },
                tags: { type: 'array' },
                filters: { type: 'object' },
              },
              required: ['id', 'tags', 'filters'],
            }),
          ],
        }),
        {
          method: 'GET',
          path,
          paramsStyles: {
            id: 'primitive',
            tags: 'comma-delimited-array',
            filters: 'comma-delimited-object',
          },
        },
        getDynamicPathParams(path),
      )

      expect(operation.parameters).toEqual([
        { in: 'path', required: true, name: 'id', schema: { type: 'string' } },
        {
          in: 'path',
          required: true,
          name: 'tags',
          style: 'simple',
          explode: false,
          schema: { type: 'array' },
        },
        {
          in: 'path',
          required: true,
          name: 'filters',
          style: 'simple',
          explode: false,
          schema: { type: 'object' },
        },
      ])
    })

    it('marks the request body optional when every non-param field is optional', () => {
      const { ctx, operation } = createContext()
      const path = '/planets/{id}' as const

      buildRequest(
        ctx,
        operation,
        testDef({
          inputs: [
            testSchema({
              type: 'object',
              properties: { id: { type: 'string' }, note: { type: 'string' } },
              required: ['id'],
            }),
          ],
        }),
        { method: 'POST', path },
        getDynamicPathParams(path),
      )

      expect((operation.requestBody as any)?.required).toBeUndefined()
    })

    it('maps compact GET inputs to query parameters and applies every query style', () => {
      const { ctx, operation } = createContext()

      buildRequest(
        ctx,
        operation,
        testDef({
          inputs: [
            testSchema({
              type: 'object',
              properties: {
                primitive: { type: 'string' },
                array: { type: 'array' },
                commaArray: { type: 'array' },
                pipeObject: { type: 'object' },
                spaceArray: { type: 'array' },
                json: { type: 'object' },
                deepObject: { type: 'object' },
                arrayable: {
                  anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }],
                },
                optional: { type: 'string' },
              },
              required: [
                'primitive',
                'array',
                'commaArray',
                'pipeObject',
                'spaceArray',
                'json',
                'deepObject',
                'arrayable',
              ],
            }),
          ],
        }),
        {
          method: 'GET',
          queryStyles: {
            primitive: 'primitive',
            array: 'array',
            commaArray: 'comma-delimited-array',
            pipeObject: 'pipe-delimited-object',
            spaceArray: 'space-delimited-array',
            json: 'json',
          },
        },
        undefined,
      )

      expect(operation.parameters).toEqual([
        {
          in: 'query',
          name: 'primitive',
          required: true,
          allowEmptyValue: true,
          allowReserved: true,
          schema: { type: 'string' },
        },
        {
          in: 'query',
          name: 'array',
          allowEmptyValue: true,
          allowReserved: true,
          schema: { type: 'array' },
        },
        {
          in: 'query',
          name: 'commaArray',
          explode: false,
          allowEmptyValue: true,
          allowReserved: true,
          schema: { type: 'array' },
        },
        {
          in: 'query',
          name: 'pipeObject',
          style: 'pipeDelimited',
          allowEmptyValue: true,
          allowReserved: true,
          schema: { type: 'object' },
        },
        {
          in: 'query',
          name: 'spaceArray',
          style: 'spaceDelimited',
          allowEmptyValue: true,
          allowReserved: true,
          schema: { type: 'array' },
        },
        {
          in: 'query',
          name: 'json',
          required: true,
          allowEmptyValue: true,
          content: { 'application/json': { schema: { type: 'object' } } },
        },
        {
          in: 'query',
          name: 'deepObject',
          required: true,
          style: 'deepObject',
          explode: true,
          allowEmptyValue: true,
          allowReserved: true,
          schema: { type: 'object' },
        },
        {
          in: 'query',
          name: 'arrayable',
          required: true,
          allowEmptyValue: true,
          allowReserved: true,
          schema: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] },
        },
        {
          in: 'query',
          name: 'optional',
          allowEmptyValue: true,
          allowReserved: true,
          schema: { type: 'string' },
        },
      ])
      expect(operation.requestBody).toBeUndefined()
    })

    it('documents no request body when every field is a path param and no other key is allowed', () => {
      const path = '/planets/{id}' as const
      const build = (extra: object) => {
        const { ctx, operation } = createContext()
        buildRequest(
          ctx,
          operation,
          testDef({
            inputs: [
              testSchema({
                type: 'object',
                properties: { id: { type: 'string' } },
                required: ['id'],
                ...extra,
              }),
            ],
          }),
          { method: 'DELETE', path },
          getDynamicPathParams(path),
        )
        return operation.requestBody
      }

      expect(build({ additionalProperties: false })).toBeUndefined()

      // other keys may still be sent, which `v.looseObject` and arktype objects keep without
      // writing `additionalProperties`
      expect(build({})).toEqual({
        content: { 'application/json': { schema: { type: 'object', properties: {} } } },
      })
      expect(build({ additionalProperties: true })).toEqual({
        content: {
          'application/json': {
            schema: { type: 'object', properties: {}, additionalProperties: true },
          },
        },
      })
      expect(build({ additionalProperties: { type: 'number' } })).toEqual({
        content: {
          'application/json': {
            schema: { type: 'object', properties: {}, additionalProperties: { type: 'number' } },
          },
        },
      })
    })

    it.each([
      [
        'compact',
        {
          type: 'object',
          properties: { a: { type: 'string' } },
          additionalProperties: { type: 'number' },
        },
      ],
      [
        'detailed',
        {
          type: 'object',
          properties: { query: { type: 'object', additionalProperties: { type: 'number' } } },
        },
      ],
    ] as const)(
      'documents the free-form keys of a %s query as an object of form style',
      (inputStructure, input) => {
        const { ctx, operation } = createContext()

        buildRequest(
          ctx,
          operation,
          testDef({ inputs: [testSchema(input)] }),
          { method: 'GET', inputStructure },
          undefined,
        )

        expect(operation.parameters?.at(-1)).toEqual({
          in: 'query',
          name: 'query',
          schema: { type: 'object', additionalProperties: { type: 'number' } },
          style: 'form',
          explode: true,
        })
      },
    )

    it('documents the free-form keys of a query whose names are only strings', () => {
      const { ctx, operation } = createContext()

      buildRequest(
        ctx,
        operation,
        testDef({
          inputs: [
            // `z.record(z.string(), z.string())`
            testSchema({
              type: 'object',
              propertyNames: { type: 'string' },
              additionalProperties: { type: 'string' },
            }),
          ],
        }),
        { method: 'GET' },
        undefined,
      )

      expect(operation.parameters).toEqual([
        {
          in: 'query',
          name: 'query',
          schema: { type: 'object', additionalProperties: { type: 'string' } },
          style: 'form',
          explode: true,
        },
      ])
    })

    it.each<[JsonSchema]>([
      [false],
      [{ not: {} }],
      // sent in bracket notation (`b[0]=1`), which a form object does not describe
      [true],
      [{}],
      [{ type: 'array', items: { type: 'string' } }],
      [{ anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] }],
      [{ type: 'object', additionalProperties: { type: 'string' } }],
    ])('documents no free-form query keys of %j', (additionalProperties) => {
      const { ctx, operation } = createContext()

      buildRequest(
        ctx,
        operation,
        testDef({
          inputs: [
            testSchema({
              type: 'object',
              properties: { a: { type: 'string' } },
              additionalProperties,
            }),
          ],
        }),
        { method: 'GET' },
        undefined,
      )

      expect(operation.parameters?.map((p) => (p as OpenAPIV3_2.ParameterObject).name)).toEqual([
        'a',
      ])
    })

    it.each<[Record<string, unknown>]>([
      // `z.record(z.enum(['x', 'y']), z.string())`
      [{ propertyNames: { type: 'string', enum: ['x', 'y'] }, required: ['x', 'y'] }],
      [{ propertyNames: { type: 'string', minLength: 1 } }],
      [{ propertyNames: { pattern: '^x-' } }],
      [{ required: ['a', 'b'] }],
      [{ patternProperties: { '^x-': { type: 'string' } } }],
      [{ minProperties: 1 }],
      [{ maxProperties: 3 }],
    ])('documents no free-form query keys constrained by %j', (constraints) => {
      const { ctx, operation } = createContext()

      buildRequest(
        ctx,
        operation,
        testDef({
          inputs: [
            testSchema({
              type: 'object',
              properties: { a: { type: 'string' } },
              additionalProperties: { type: 'string' },
              ...constraints,
            }),
          ],
        }),
        { method: 'GET' },
        undefined,
      )

      expect(operation.parameters?.map((p) => (p as OpenAPIV3_2.ParameterObject).name)).toEqual([
        'a',
      ])
    })

    it('documents no free-form query keys beside a field named like their parameter', () => {
      const { ctx, operation } = createContext()

      buildRequest(
        ctx,
        operation,
        testDef({
          inputs: [
            testSchema({
              type: 'object',
              properties: { query: { type: 'string' } },
              additionalProperties: { type: 'string' },
            }),
          ],
        }),
        { method: 'GET' },
        undefined,
      )

      expect(operation.parameters).toEqual([
        expect.objectContaining({ in: 'query', name: 'query', schema: { type: 'string' } }),
      ])
    })

    it('requires collection-styled query params only when they reject an empty collection', () => {
      const cases: [
        style: NonNullable<OpenAPIMeta['queryStyles']>[string],
        schema: JsonSchema,
        required: true | undefined,
      ][] = [
        ['array', { type: 'array' }, undefined],
        ['array', { type: 'array' }, undefined],
        ['array', { type: 'array', minItems: 1 }, true],
        ['array', { type: 'array', minItems: 1 }, true],
        ['comma-delimited-array', { $ref: '#/$defs/Tags' }, true],
        ['comma-delimited-array', { $ref: '#/$defs/Any' }, undefined],
        ['pipe-delimited-object', { type: 'object' }, undefined],
        ['space-delimited-object', { type: 'object', required: ['a'] }, true],
        ['space-delimited-object', { type: 'array' }, true],
      ]

      const { ctx, operation } = createContext()

      buildRequest(
        ctx,
        operation,
        testDef({
          inputs: [
            testSchema({
              type: 'object',
              properties: Object.fromEntries(cases.map(([, schema], i) => [`p${i}`, schema])),
              // requiredness must not depend on whether the property is optional
              required: cases.map((_, i) => `p${i}`).filter((_, i) => i % 2 === 0),
              $defs: {
                Tags: { type: 'array', minItems: 2 },
                Any: { type: 'array' },
              },
            }),
          ],
        }),
        {
          method: 'GET',
          queryStyles: Object.fromEntries(cases.map(([style], i) => [`p${i}`, style])),
        },
        undefined,
      )

      expect(operation.parameters?.map((p) => (p as OpenAPIV3_2.ParameterObject).required)).toEqual(
        cases.map(([, , required]) => required),
      )
    })

    it('does not use deepObject for query params whose $ref resolves to a primitive', () => {
      const { ctx, operation } = createContext()

      buildRequest(
        ctx,
        operation,
        testDef({
          inputs: [
            testSchema({
              type: 'object',
              properties: {
                status: { $ref: '#/$defs/Status' },
                statuses: {
                  anyOf: [
                    { $ref: '#/$defs/Status' },
                    { type: 'array', items: { $ref: '#/$defs/Status' } },
                  ],
                },
                filter: { $ref: '#/$defs/Filter' },
                filters: {
                  anyOf: [
                    { $ref: '#/$defs/Filter' },
                    { type: 'array', items: { $ref: '#/$defs/Filter' } },
                  ],
                },
              },
              required: ['status', 'statuses', 'filter', 'filters'],
              $defs: {
                Status: { type: 'string', enum: ['a', 'b'] },
                Filter: { type: 'object', properties: { status: { $ref: '#/$defs/Status' } } },
              },
            }),
          ],
        }),
        { method: 'GET' },
        undefined,
      )

      expect(
        operation.parameters?.map((p) => {
          const { name, style, explode } = p as OpenAPIV3_2.ParameterObject
          return { name, style, explode }
        }),
      ).toEqual([
        { name: 'status', style: undefined, explode: undefined },
        { name: 'statuses', style: undefined, explode: undefined },
        { name: 'filter', style: 'deepObject', explode: true },
        { name: 'filters', style: 'deepObject', explode: true },
      ])
    })

    describe('array query params', () => {
      const strings = { type: 'array', items: { type: 'string' } } as const
      const brackets = { name: 'tags[]', style: 'form', explode: true }
      const plain = { name: 'tags' }
      const deepObject = { name: 'tags', style: 'deepObject', explode: true }

      it.each<[name: string, schema: JsonSchema, expected: object]>([
        ['primitives', strings, brackets],
        ['refs to primitives', { type: 'array', items: { $ref: '#/$defs/Tag' } }, brackets],
        [
          'a union of primitives',
          { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
          brackets,
        ],
        [
          'a tuple of primitives',
          { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }], items: false },
          brackets,
        ],
        ['a nullable array', { anyOf: [strings, { type: 'null' }] }, brackets],
        [
          'a union of arrays',
          { anyOf: [strings, { type: 'array', items: { type: 'number' } }] },
          brackets,
        ],
        ['an array or its item', { anyOf: [strings, { type: 'string' }] }, plain],
        ['an array or another primitive', { anyOf: [strings, { type: 'number' }] }, plain],
        ['null only', { type: 'null' }, plain],
        ['an array or an object', { anyOf: [strings, { type: 'object' }] }, deepObject],
        ['arrays', { type: 'array', items: strings }, deepObject],
        ['objects', { type: 'array', items: { type: 'object' } }, deepObject],
      ])('documents %s', (_, schema, expected) => {
        const { ctx, operation } = createContext()

        buildRequest(
          ctx,
          operation,
          testDef({
            inputs: [
              testSchema({
                type: 'object',
                properties: { tags: schema },
                $defs: { Tag: { type: 'string', enum: ['a', 'b'] } },
              }),
            ],
          }),
          { method: 'GET' },
          undefined,
        )

        const { name, style, explode } = operation.parameters![0] as OpenAPIV3_2.ParameterObject
        expect({ name, style, explode }).toEqual(expected)
      })
    })

    it('maps HEAD inputs to query parameters like GET', () => {
      const { ctx, operation } = createContext()
      const path = '/planets/{id}' as const

      buildRequest(
        ctx,
        operation,
        testDef({
          inputs: [
            testSchema({
              type: 'object',
              properties: { id: { type: 'string' }, verbose: { type: 'boolean' } },
              required: ['id', 'verbose'],
            }),
          ],
        }),
        { method: 'HEAD', path },
        getDynamicPathParams(path),
      )

      expect(operation.parameters).toEqual([
        { in: 'path', required: true, name: 'id', schema: { type: 'string' } },
        {
          in: 'query',
          name: 'verbose',
          required: true,
          allowEmptyValue: true,
          allowReserved: true,
          schema: { type: 'boolean' },
        },
      ])
      expect(operation.requestBody).toBeUndefined()
    })

    it('maps detailed inputs to params, query, headers, and body', () => {
      const { ctx, operation } = createContext()
      const path = '/planets/{id}' as const

      buildRequest(
        ctx,
        operation,
        testDef({
          inputs: [
            testSchema({
              type: 'object',
              properties: {
                params: {
                  type: 'object',
                  properties: { id: { type: 'string' } },
                  required: ['id'],
                },
                query: { type: 'object', properties: { expand: { type: 'boolean' } } },
                headers: {
                  type: 'object',
                  properties: {
                    'x-trace-id': { type: 'string' },
                    'x-optional': { type: 'string' },
                  },
                  required: ['x-trace-id'],
                },
                body: { type: 'object', properties: { name: { type: 'string' } } },
              },
              required: ['params', 'headers'],
            }),
          ],
        }),
        { inputStructure: 'detailed', path },
        getDynamicPathParams(path),
      )

      expect(operation.parameters).toEqual([
        { in: 'path', required: true, name: 'id', schema: { type: 'string' } },
        {
          in: 'query',
          name: 'expand',
          allowEmptyValue: true,
          allowReserved: true,
          schema: { type: 'boolean' },
        },
        { in: 'header', name: 'x-trace-id', required: true, schema: { type: 'string' } },
        { in: 'header', name: 'x-optional', schema: { type: 'string' } },
      ])
      expect(operation.requestBody).toEqual({
        content: {
          'application/json': {
            schema: { type: 'object', properties: { name: { type: 'string' } } },
          },
        },
      })
    })

    it('maps detailed inputs with only a body section', () => {
      const { ctx, operation } = createContext()

      buildRequest(
        ctx,
        operation,
        testDef({
          inputs: [
            testSchema({
              type: 'object',
              properties: { body: { type: 'string' } },
              required: ['body'],
            }),
          ],
        }),
        { inputStructure: 'detailed' },
        undefined,
      )

      expect(operation.parameters).toBeUndefined()
      expect(operation.requestBody).toEqual({
        required: true,
        content: { 'application/json': { schema: { type: 'string' } } },
      })
    })

    it('documents no request body for a detailed body of any value, which has no media type', () => {
      const { ctx, operation } = createContext()

      buildRequest(
        ctx,
        operation,
        testDef({
          inputs: [
            testSchema({
              type: 'object',
              properties: { query: { type: 'object' }, body: {} },
              required: ['body'],
            }),
          ],
        }),
        { inputStructure: 'detailed' },
        undefined,
      )

      expect(operation.requestBody).toBeUndefined()
    })

    it('maps AsyncIteratorObject inputs to an SSE request body', () => {
      const { ctx, operation } = createContext()

      buildRequest(
        ctx,
        operation,
        testDef({
          inputs: [
            asyncIteratorObject(testSchema({ type: 'string' }), testSchema({ type: 'boolean' })),
          ],
        }),
        undefined,
        undefined,
      )

      expect(operation.requestBody).toEqual({
        required: true,
        content: {
          'text/event-stream': {
            itemSchema: {
              oneOf: [
                {
                  type: 'object',
                  properties: {
                    event: { const: 'message' },
                    data: {
                      type: 'string',
                      contentMediaType: 'application/json',
                      contentSchema: { type: 'string' },
                    },
                    id: { type: 'string' },
                    retry: { type: 'integer' },
                  },
                  required: ['event', 'data'],
                },
                {
                  type: 'object',
                  properties: {
                    event: { const: 'close' },
                    data: {
                      type: 'string',
                      contentMediaType: 'application/json',
                      contentSchema: { type: 'boolean' },
                    },
                    id: { type: 'string' },
                    retry: { type: 'integer' },
                  },
                  required: ['event', 'data'],
                },
                {
                  type: 'object',
                  properties: {
                    event: { const: 'error' },
                    data: {
                      type: 'string',
                      contentMediaType: 'application/json',
                      contentSchema: {},
                    },
                    id: { type: 'string' },
                    retry: { type: 'integer' },
                  },
                  required: ['event'],
                },
              ],
            },
          },
        },
      })
    })

    it('maps AsyncIteratorObject inputs without a return schema', () => {
      const { ctx, operation } = createContext()

      buildRequest(
        ctx,
        operation,
        testDef({
          inputs: [asyncIteratorObject(testSchema({ type: 'string' }))],
        }),
        undefined,
        undefined,
      )

      expect(
        ((operation.requestBody as any)?.content?.['text/event-stream']?.itemSchema as any)
          .oneOf[1],
      ).toEqual({
        type: 'object',
        properties: {
          event: { const: 'close' },
          data: { type: 'string', contentMediaType: 'application/json', contentSchema: {} },
          id: { type: 'string' },
          retry: { type: 'integer' },
        },
        required: ['event'],
      })
    })

    it('describes an event with its data parsed in versions without itemSchema', () => {
      const { ctx, operation } = createContext({ version: '3.1.0' })

      buildRequest(
        ctx,
        operation,
        testDef({ inputs: [asyncIteratorObject(testSchema({ type: 'boolean' }))] }),
        undefined,
        undefined,
      )

      const content = (operation.requestBody as any).content['text/event-stream']
      expect(Object.keys(content)).toEqual(['schema'])
      expect(content.schema.oneOf.map((event: any) => event.properties.data)).toEqual([
        { type: 'boolean' },
        {},
        {},
      ])
    })

    it.each([
      {
        name: 'a GET input schema is not an object',
        inputs: [testSchema({ type: 'string' })],
        meta: { method: 'GET' as const },
        path: undefined,
        message: 'method is GET but the input schema is not an object',
      },
      {
        name: 'a HEAD input schema is not an object',
        inputs: [testSchema({ type: 'string' })],
        meta: { method: 'HEAD' as const },
        path: undefined,
        message: 'method is HEAD but the input schema is not an object',
      },
      {
        name: 'a detailed input schema is not an object',
        inputs: [testSchema({ type: 'string' })],
        meta: { inputStructure: 'detailed' as const },
        path: undefined,
        message: 'inputStructure is "detailed" but the input schema is not an object',
      },
      {
        name: 'dynamic params exist but the input schema is not an object',
        inputs: [testSchema({ type: 'string' })],
        meta: { path: '/planets/{id}' as const },
        path: '/planets/{id}' as const,
        message: 'declares path params ({id}) but there is no object schema to source them from',
      },
      {
        name: 'a dynamic param is missing from the input schema',
        inputs: [
          testSchema({
            type: 'object',
            properties: {
              params: {
                type: 'object',
                properties: { other: { type: 'string' } },
                required: ['other'],
              },
            },
            required: ['params'],
          }),
        ],
        meta: { inputStructure: 'detailed' as const, path: '/planets/{id}' as const },
        path: '/planets/{id}' as const,
        message: 'dynamic param "{id}" is missing from the input schema',
      },
      {
        name: 'a dynamic param is missing and the input schema has no keys at all',
        inputs: [testSchema({ type: 'object' })],
        meta: { path: '/planets/{id}' as const },
        path: '/planets/{id}' as const,
        message: 'Schema keys:  (none)',
      },
      {
        name: 'a streamed compact input has dynamic params',
        inputs: [asyncIteratorObject(testSchema({ type: 'string' }))],
        meta: { path: '/chat/{id}' as const },
        path: '/chat/{id}' as const,
        message: 'declares path params ({id}) but there is no object schema to source them from',
      },
      {
        name: 'a dynamic param is optional in the input schema',
        inputs: [testSchema({ type: 'object', properties: { id: { type: 'string' } } })],
        meta: { path: '/planets/{id}' as const },
        path: '/planets/{id}' as const,
        message: 'dynamic param "id" is optional in the input schema',
      },
    ])('throws when $name', ({ inputs, meta, path, message }) => {
      const { ctx, operation } = createContext()

      expect(() =>
        buildRequest(
          ctx,
          operation,
          testDef({ inputs }),
          meta,
          path ? getDynamicPathParams(path) : undefined,
        ),
      ).toThrow(message)
    })
  })

  describe('buildSuccessResponse', () => {
    it('creates a success response without content when there is no output schema', () => {
      const { ctx, operation } = createContext()

      buildSuccessResponse(ctx, operation, testDef(), undefined)

      expect(operation.responses).toEqual({
        200: { description: 'OK', content: {} },
      })
    })

    it('maps compact outputs with custom status and description', () => {
      const { ctx, operation } = createContext()

      buildSuccessResponse(
        ctx,
        operation,
        testDef({
          outputs: [testSchema({ type: 'object' })],
        }),
        { successStatus: 201, successDescription: 'Created' },
      )

      expect(operation.responses).toEqual({
        201: {
          description: 'Created',
          content: { 'application/json': { schema: { type: 'object' } } },
        },
      })
    })

    it('splits file outputs by media type', () => {
      const { ctx, operation } = createContext()

      buildSuccessResponse(
        ctx,
        operation,
        testDef({
          outputs: [
            testSchema({
              anyOf: [
                { type: 'string', contentMediaType: 'image/png', contentEncoding: 'binary' },
                { type: 'string', contentMediaType: 'image/png', contentEncoding: 'base64' },
                { type: 'string', contentEncoding: 'binary' },
                { type: 'object' },
              ],
            }),
          ],
        }),
        undefined,
      )

      expect(operation.responses?.['200']).toEqual({
        description: 'OK',
        content: {
          'application/json': {
            schema: {
              anyOf: [
                { type: 'string', contentMediaType: 'image/png', contentEncoding: 'base64' },
                { type: 'object' },
              ],
            },
          },
          'image/png': {
            schema: { type: 'string', contentMediaType: 'image/png', contentEncoding: 'binary' },
          },
          '*/*': { schema: { type: 'string', contentEncoding: 'binary' } },
        },
      })
    })

    it('uses multipart/form-data for bodies with nested files', () => {
      const { ctx, operation } = createContext()

      buildSuccessResponse(
        ctx,
        operation,
        testDef({
          outputs: [
            testSchema({
              type: 'object',
              properties: { file: { type: 'string', contentEncoding: 'binary' } },
              required: ['file'],
            }),
          ],
        }),
        undefined,
      )

      expect(operation.responses?.['200']).toEqual({
        description: 'OK',
        content: {
          'multipart/form-data': {
            schema: {
              type: 'object',
              properties: { file: { type: 'string', contentEncoding: 'binary' } },
              required: ['file'],
            },
          },
        },
      })
    })

    it('also uses application/json for bodies whose nested files may be left out', () => {
      const file = { type: 'string', contentEncoding: 'binary' } as const
      const contentTypes = (schema: JsonSchema) => {
        const { ctx, operation } = createContext()
        buildSuccessResponse(ctx, operation, testDef({ outputs: [testSchema(schema)] }), undefined)
        return Object.keys((operation.responses?.['200'] as OpenAPIV3_2.ResponseObject).content!)
      }

      // a value holding no file is sent as JSON
      expect(contentTypes({ type: 'object', properties: { file } })).toEqual([
        'multipart/form-data',
        'application/json',
      ])
      expect(
        contentTypes({
          type: 'object',
          properties: { files: { type: 'array', items: file } },
          required: ['files'],
        }),
      ).toEqual(['multipart/form-data', 'application/json'])
      expect(
        contentTypes({
          type: 'object',
          properties: { file: { anyOf: [file, { type: 'null' }] } },
          required: ['file'],
        }),
      ).toEqual(['multipart/form-data', 'application/json'])
      // through refs and compositions, a required file is always sent
      expect(
        contentTypes({
          allOf: [
            { type: 'object', properties: { file: { $ref: '#/$defs/File' } }, required: ['file'] },
            { type: 'object', properties: { name: { type: 'string' } } },
          ],
          $defs: { File: file },
        }),
      ).toEqual(['multipart/form-data'])
      // nor are the first items of an array, also of a tuple
      expect(
        contentTypes({
          type: 'object',
          properties: { files: { type: 'array', prefixItems: [file], minItems: 1, maxItems: 1 } },
          required: ['files'],
        }),
      ).toEqual(['multipart/form-data'])
      expect(contentTypes({ type: 'array', items: file, minItems: 1 })).toEqual([
        'multipart/form-data',
      ])
      expect(
        contentTypes({ type: 'array', prefixItems: [{ type: 'string' }, file], minItems: 1 }),
      ).toEqual(['multipart/form-data', 'application/json'])
    })

    it('reads whether a body may hold no file through oneOf, boolean schemas and recursive refs', () => {
      const file = { type: 'string', contentEncoding: 'binary' } as const
      const contentTypes = (schema: JsonSchema) => {
        const { ctx, operation } = createContext()
        buildSuccessResponse(ctx, operation, testDef({ outputs: [testSchema(schema)] }), undefined)
        return Object.keys((operation.responses?.['200'] as OpenAPIV3_2.ResponseObject).content!)
      }

      // a member of a oneOf holding no file is sent as JSON
      expect(
        contentTypes({
          type: 'object',
          properties: { file: { oneOf: [file, { type: 'null' }] } },
          required: ['file'],
        }),
      ).toEqual(['multipart/form-data', 'application/json'])
      expect(
        contentTypes({
          type: 'object',
          properties: { file: { oneOf: [file, { ...file, contentMediaType: 'image/png' }] } },
          required: ['file'],
        }),
      ).toEqual(['multipart/form-data'])
      // a required key of any value may hold no file
      expect(
        contentTypes({
          type: 'object',
          properties: { file, meta: true },
          required: ['meta'],
        }),
      ).toEqual(['multipart/form-data', 'application/json'])
      // a ref already being read is not read again, and counts as one that may hold no file
      expect(
        contentTypes({
          $ref: '#/$defs/Folder',
          $defs: {
            Folder: {
              type: 'object',
              properties: { file, parent: { $ref: '#/$defs/Folder' } },
              required: ['parent'],
            },
          },
        }),
      ).toEqual(['multipart/form-data', 'application/json'])
    })

    it('reads the content media type of a file body from its $ref target', () => {
      const { ctx, operation } = createContext()

      buildSuccessResponse(
        ctx,
        operation,
        testDef({
          outputs: [
            testSchema({
              anyOf: [{ $ref: '#/$defs/Image' }, { type: 'object' }],
              $defs: { Image: { type: 'string', contentMediaType: 'image/png' } },
            }),
          ],
        }),
        undefined,
      )

      expect(
        Object.keys((operation.responses?.['200'] as OpenAPIV3_2.ResponseObject).content ?? {}),
      ).toEqual(['application/json', 'image/png'])
    })

    it('maps AsyncIteratorObject outputs to an SSE success response', () => {
      const { ctx, operation } = createContext()

      buildSuccessResponse(
        ctx,
        operation,
        testDef({
          outputs: [asyncIteratorObject(testSchema({ type: 'string' }))],
        }),
        undefined,
      )

      expect(operation.responses?.['200']).toEqual({
        description: 'OK',
        content: {
          'text/event-stream': {
            itemSchema: expect.objectContaining({ oneOf: expect.any(Array) }),
          },
        },
      })
    })

    it('maps detailed outputs to per-status responses with merged descriptions, bodies, and headers', () => {
      const { ctx, operation } = createContext()

      buildSuccessResponse(
        ctx,
        operation,
        testDef({
          outputs: [
            testSchema({
              anyOf: [
                {
                  type: 'object',
                  properties: {
                    status: { const: 201, description: 'created' },
                    headers: {
                      type: 'object',
                      properties: { 'x-id': { type: 'string' } },
                      required: ['x-id'],
                    },
                    body: { type: 'object' },
                  },
                  required: ['status', 'headers', 'body'],
                },
                {
                  type: 'object',
                  properties: {
                    status: { const: 201 },
                    body: { type: 'string' },
                  },
                  required: ['status', 'body'],
                },
                {
                  type: 'object',
                  properties: {
                    headers: { type: 'object', properties: { 'x-opt': { type: 'string' } } },
                  },
                  required: [],
                },
                {
                  type: 'object',
                  properties: {
                    status: { const: 202 },
                    body: { type: 'boolean' },
                  },
                  required: ['status', 'body'],
                },
              ],
            }),
          ],
        }),
        { outputStructure: 'detailed', successStatus: 299 },
      )

      expect(operation.responses).toEqual({
        201: {
          description: 'created',
          headers: {
            // the second 201 member sends no headers
            'x-id': { schema: { type: 'string' } },
          },
          content: {
            'application/json': {
              schema: { anyOf: [{ type: 'object' }, { type: 'string' }] },
            },
          },
        },
        202: {
          description: 'OK',
          content: {
            'application/json': {
              schema: { type: 'boolean' },
            },
          },
        },
        299: {
          description: 'OK',
          headers: {
            'x-opt': { schema: { type: 'string' } },
          },
        },
      })
    })

    it('requires the headers every detailed member of a status sends', () => {
      const { ctx, operation } = createContext()
      const headers = (required: string[]): JsonSchema => ({
        type: 'object',
        properties: { 'x-id': { type: 'string' }, 'x-opt': { type: 'string' } },
        required,
      })

      buildSuccessResponse(
        ctx,
        operation,
        testDef({
          outputs: [
            testSchema({
              anyOf: [
                {
                  type: 'object',
                  properties: { status: { const: 201 }, headers: headers(['x-id', 'x-opt']) },
                  required: ['status', 'headers'],
                },
                {
                  type: 'object',
                  properties: { status: { const: 201 }, headers: headers(['x-id']) },
                  required: ['status', 'headers'],
                },
                {
                  type: 'object',
                  properties: { headers: headers(['x-id']) },
                  required: [],
                },
                {
                  type: 'object',
                  properties: { status: { const: 202 } },
                  required: ['status'],
                },
              ],
            }),
          ],
        }),
        { outputStructure: 'detailed' },
      )

      const responses = operation.responses as Record<string, OpenAPIV3_2.ResponseObject>
      expect(responses['201']?.headers).toEqual({
        'x-id': { required: true, schema: { type: 'string' } },
        'x-opt': { schema: { type: 'string' } },
      })
      // a member whose headers may be left out sends none
      expect(responses['200']?.headers).toEqual({
        'x-id': { schema: { type: 'string' } },
        'x-opt': { schema: { type: 'string' } },
      })
      expect(responses['202']?.headers).toBeUndefined()
    })

    it('requires no header of a status one of whose members has no headers', () => {
      const { ctx, operation } = createContext()

      buildSuccessResponse(
        ctx,
        operation,
        testDef({
          outputs: [
            testSchema({
              anyOf: [
                {
                  type: 'object',
                  properties: {
                    status: { const: 200 },
                    headers: {
                      type: 'object',
                      properties: { etag: { type: 'string' } },
                      required: ['etag'],
                    },
                    body: { type: 'string' },
                  },
                  required: ['status', 'headers', 'body'],
                },
                {
                  type: 'object',
                  properties: { status: { const: 200 }, body: { type: 'string' } },
                  required: ['status', 'body'],
                },
              ],
            }),
          ],
        }),
        { outputStructure: 'detailed' },
      )

      expect((operation.responses as any)['200'].headers).toEqual({
        etag: { schema: { type: 'string' } },
      })
    })

    it('documents a detailed body once when members of a status share it', () => {
      const { ctx, operation } = createContext()

      buildSuccessResponse(
        ctx,
        operation,
        testDef({
          outputs: [
            testSchema({
              anyOf: [
                {
                  type: 'object',
                  properties: { headers: { type: 'object' }, body: { type: 'string' } },
                  required: ['headers', 'body'],
                },
                { type: 'object', properties: { body: { type: 'string' } }, required: ['body'] },
              ],
            }),
          ],
        }),
        { outputStructure: 'detailed' },
      )

      expect((operation.responses?.['200'] as OpenAPIV3_2.ResponseObject).content).toEqual({
        'application/json': { schema: { type: 'string' } },
      })
    })

    it('also documents the success status when the detailed status is optional', () => {
      const { ctx, operation } = createContext()

      buildSuccessResponse(
        ctx,
        operation,
        testDef({
          outputs: [
            testSchema({
              anyOf: [
                {
                  type: 'object',
                  properties: {
                    status: { const: 201, description: 'created' },
                    body: { type: 'string' },
                  },
                  required: ['body'],
                },
                {
                  type: 'object',
                  properties: {
                    status: { type: 'number', enum: [202, 299] },
                    body: { type: 'boolean' },
                  },
                  required: ['body'],
                },
              ],
            }),
          ],
        }),
        { outputStructure: 'detailed', successStatus: 299 },
      )

      expect(operation.responses).toEqual({
        201: {
          description: 'created',
          content: { 'application/json': { schema: { type: 'string' } } },
        },
        202: {
          description: 'OK',
          content: { 'application/json': { schema: { type: 'boolean' } } },
        },
        299: {
          description: 'OK',
          content: {
            'application/json': { schema: { anyOf: [{ type: 'string' }, { type: 'boolean' }] } },
          },
        },
      })
    })

    it.each([
      {
        // Effect emits `Schema.Literal(201)` as `{ type: 'number', enum: [201] }`
        name: 'a single-value enum',
        status: { type: 'number', enum: [201], description: 'created' },
        descriptions: { 201: 'created' },
      },
      {
        name: 'a multi-value enum',
        status: { type: 'number', enum: [200, 201, 200], description: 'success' },
        descriptions: { 200: 'success', 201: 'success' },
      },
      {
        // zod and valibot emit a union of literals as `anyOf` of `const` schemas
        name: 'a union of literals',
        status: {
          description: 'accepted',
          anyOf: [
            { type: 'number', const: 201, description: 'created' },
            { type: 'number', const: 202 },
            { type: 'number', enum: [203, 204] },
          ],
        },
        descriptions: { 201: 'created', 202: 'accepted', 203: 'accepted', 204: 'accepted' },
      },
    ])('maps $name detailed status to per-status responses', ({ status, descriptions }) => {
      const { ctx, operation } = createContext()

      buildSuccessResponse(
        ctx,
        operation,
        testDef({
          outputs: [
            testSchema({
              type: 'object',
              properties: {
                status: status as any,
                headers: {
                  type: 'object',
                  properties: { 'x-id': { type: 'string' } },
                  required: ['x-id'],
                },
                body: { type: 'string' },
              },
              required: ['status', 'headers', 'body'],
            }),
          ],
        }),
        { outputStructure: 'detailed' },
      )

      expect(operation.responses).toEqual(
        Object.fromEntries(
          Object.entries(descriptions).map(([code, description]) => [
            code,
            {
              description,
              headers: { 'x-id': { required: true, schema: { type: 'string' } } },
              content: { 'application/json': { schema: { type: 'string' } } },
            },
          ]),
        ),
      )
    })

    it.each([
      {
        name: 'a detailed output member is not an object',
        output: { anyOf: [{ type: 'object' }, { type: 'string' }] },
        message:
          'outputStructure is "detailed" but the output schema (or one of its union members) is not an object',
      },
      {
        name: 'a detailed status is not a schema object',
        output: { type: 'object', properties: { status: true }, required: ['status'] },
        message: 'invalid "status" field in the detailed output schema',
      },
      {
        name: 'a detailed status is not a literal integer',
        output: {
          type: 'object',
          properties: { status: { type: 'number' } },
          required: ['status'],
        },
        message: 'invalid "status" field in the detailed output schema',
      },
      {
        name: 'a detailed status is not a success status',
        output: { type: 'object', properties: { status: { const: 400 } }, required: ['status'] },
        message: 'invalid "status" field in the detailed output schema',
      },
      {
        name: 'a detailed enum status contains a non-success status',
        output: {
          type: 'object',
          properties: { status: { type: 'number', enum: [200, 400] } },
          required: ['status'],
        },
        message: 'invalid "status" field in the detailed output schema',
      },
      {
        name: 'a detailed enum status is empty',
        output: {
          type: 'object',
          properties: { status: { type: 'number', enum: [] } },
          required: ['status'],
        },
        message: 'invalid "status" field in the detailed output schema',
      },
      {
        name: 'a detailed status union is empty',
        output: { type: 'object', properties: { status: { anyOf: [] } }, required: ['status'] },
        message: 'invalid "status" field in the detailed output schema',
      },
      {
        name: 'a detailed status union contains a non-literal member',
        output: {
          type: 'object',
          properties: { status: { anyOf: [{ const: 200 }, { type: 'number' }] } },
          required: ['status'],
        },
        message: 'invalid "status" field in the detailed output schema',
      },
      {
        name: 'a detailed status union contains a non-integer literal',
        output: {
          type: 'object',
          properties: { status: { anyOf: [{ const: 200 }, { const: '201' }] } },
          required: ['status'],
        },
        message: 'invalid "status" field in the detailed output schema',
      },
    ])('throws when $name', ({ output, message }) => {
      const { ctx, operation } = createContext()

      expect(() =>
        buildSuccessResponse(ctx, operation, testDef({ outputs: [testSchema(output as any)] }), {
          outputStructure: 'detailed',
        }),
      ).toThrow(message)
    })
  })

  describe('buildErrorResponse', () => {
    it('does nothing when no errors are defined or all configurations are undefined', () => {
      const { ctx, operation } = createContext()

      buildErrorResponse(ctx, operation, testDef())
      buildErrorResponse(ctx, operation, testDef({ errors: { DISABLED: undefined } }))

      expect(operation).toEqual({})
    })

    it('hoists each defined error into components named after its code', () => {
      const { doc, ctx, operation } = createContext({
        errorStatuses: { 'BAD_REQUEST': 400, 'BAD_REQUEST_2': 400, 'custom-timeout': 408 },
      })

      buildErrorResponse(
        ctx,
        operation,
        testDef({
          errors: {
            'BAD_REQUEST': {
              data: testSchema({
                type: 'object',
                properties: { field: { type: 'string' } },
                required: ['field'],
              }),
            },
            'BAD_REQUEST_2': { message: 'Second bad request' },
            'custom-timeout': {},
          },
        }),
      )

      expect(operation.responses?.['400']).toEqual({
        description: 'Second bad request',
        content: {
          'application/json': {
            schema: {
              oneOf: [
                { $ref: '#/components/schemas/BadRequest' },
                { $ref: '#/components/schemas/BadRequest2' },
                { $ref: '#/components/schemas/UndefinedError' },
              ],
            },
          },
        },
      })
      expect(operation.responses?.['408']).toEqual({
        description: '408',
        content: {
          'application/json': {
            schema: {
              oneOf: [
                { $ref: '#/components/schemas/CustomTimeout' },
                { $ref: '#/components/schemas/UndefinedError' },
              ],
            },
          },
        },
      })

      expect(doc.components?.schemas?.BadRequest).toEqual({
        title: 'BAD_REQUEST',
        type: 'object',
        properties: {
          defined: { const: true },
          code: { const: 'BAD_REQUEST' },
          message: { type: 'string', default: undefined },
          data: { type: 'object', properties: { field: { type: 'string' } }, required: ['field'] },
        },
        required: ['defined', 'code', 'message', 'data'],
      })
      expect(doc.components?.schemas?.BadRequest2).toEqual({
        title: 'BAD_REQUEST_2',
        type: 'object',
        properties: {
          defined: { const: true },
          code: { const: 'BAD_REQUEST_2' },
          message: { type: 'string', default: undefined },
          data: {},
        },
        required: ['defined', 'code', 'message'],
      })
      expect(doc.components?.schemas?.UndefinedError).toEqual({
        title: 'UndefinedError',
        type: 'object',
        properties: {
          defined: { const: false },
          code: { type: 'string' },
          message: { type: 'string' },
          data: {},
        },
        required: ['defined', 'code', 'message'],
      })
    })

    it('uses the common error statuses by default and falls back to 400 for unknown codes', () => {
      const { ctx, operation } = createContext()

      buildErrorResponse(
        ctx,
        operation,
        testDef({
          errors: {
            NOT_FOUND: {},
            CUSTOM_UNKNOWN_CODE: {},
          },
        }),
      )

      expect(Object.keys(operation.responses ?? {})).toEqual(['400', '404'])
    })

    it('ignores inherited properties of the error statuses for prototype-named codes', () => {
      const { ctx, operation } = createContext()

      buildErrorResponse(
        ctx,
        operation,
        testDef({
          errors: {
            constructor: {},
            toString: {},
            ['__proto__']: {},
          } as ErrorMap,
        }),
      )

      expect(Object.keys(operation.responses ?? {})).toEqual(['400'])
    })

    it('falls back to the "Error" component name for codes without alphanumeric characters', () => {
      const { ctx, operation } = createContext()

      buildErrorResponse(ctx, operation, testDef({ errors: { '---': {} } }))

      expect(
        (operation.responses?.['400'] as any).content['application/json'].schema.oneOf[0],
      ).toEqual({
        $ref: '#/components/schemas/Error',
      })
    })

    it('keeps the error component name unique among local data defs', () => {
      const { doc, ctx, operation } = createContext()

      buildErrorResponse(
        ctx,
        operation,
        testDef({
          errors: {
            CONFLICT: {
              data: testSchema({
                type: 'object',
                properties: { nested: { $ref: '#/$defs/Conflict' } },
                required: ['nested'],
                $defs: { Conflict: { type: 'string' } },
              }),
            },
          },
        }),
      )

      expect(
        (operation.responses?.['409'] as any).content['application/json'].schema.oneOf[0],
      ).toEqual({
        $ref: '#/components/schemas/Conflict2',
      })
      expect(doc.components?.schemas?.Conflict).toEqual({ type: 'string' })
      expect(doc.components?.schemas?.Conflict2).toEqual(
        expect.objectContaining({
          properties: expect.objectContaining({
            code: { const: 'CONFLICT' },
          }),
        }),
      )
    })

    it('renders error factory items registered under their code', () => {
      const { doc, ctx, operation } = createContext()

      const ForbiddenError = error('FORBIDDEN', {
        message: 'Access denied',
        data: testSchema({
          type: 'object',
          properties: { reason: { type: 'string' } },
          required: ['reason'],
        }),
      })

      buildErrorResponse(
        ctx,
        operation,
        testDef({
          errors: {
            [ForbiddenError.code]: ForbiddenError,
          },
        }),
      )

      expect(operation.responses?.['403']).toEqual({
        description: 'Access denied',
        content: {
          'application/json': {
            schema: {
              oneOf: [
                { $ref: '#/components/schemas/Forbidden' },
                { $ref: '#/components/schemas/UndefinedError' },
              ],
            },
          },
        },
      })

      expect(doc.components?.schemas?.Forbidden).toEqual({
        title: 'FORBIDDEN',
        type: 'object',
        properties: {
          defined: { const: true },
          code: { const: 'FORBIDDEN' },
          message: { type: 'string', default: undefined },
          data: {
            type: 'object',
            properties: { reason: { type: 'string' } },
            required: ['reason'],
          },
        },
        required: ['defined', 'code', 'message', 'data'],
      })
    })

    it('allows overriding the error body schema per status', () => {
      const errorResponseBodySchema = vi.fn((definedErrors, status, defaultSchema) => {
        if (status === 400) {
          return { type: 'object' as const, description: 'custom-400' }
        }

        return defaultSchema()
      })

      const { doc, ctx, operation } = createContext({ errorResponseBodySchema })

      buildErrorResponse(
        ctx,
        operation,
        testDef({
          errors: {
            BAD_REQUEST: { data: testSchema({ type: 'object' }) },
            NOT_FOUND: {},
          },
        }),
      )

      expect(errorResponseBodySchema).toHaveBeenCalledTimes(2)
      expect(errorResponseBodySchema).toHaveBeenCalledWith(
        [
          {
            code: 'BAD_REQUEST',
            defaultMessage: undefined,
            dataOptional: false,
            dataJsonSchema: { type: 'object' },
          },
        ],
        400,
        expect.any(Function),
      )

      expect((operation.responses?.['400'] as any).content['application/json'].schema).toEqual({
        type: 'object',
        description: 'custom-400',
      })
      expect((operation.responses?.['404'] as any).content['application/json'].schema).toEqual(
        expect.objectContaining({ oneOf: expect.any(Array) }),
      )
      // the default schema of 400 was not used, so its error component is not registered
      expect(Object.keys(doc.components?.schemas ?? {}).toSorted()).toEqual([
        'NotFound',
        'UndefinedError',
      ])
    })

    it.each([null, undefined])(
      'documents an empty error body when the custom schema is %s',
      (schema) => {
        const { ctx, operation } = createContext({ errorResponseBodySchema: () => schema })

        buildErrorResponse(
          ctx,
          operation,
          testDef({ errors: { NOT_FOUND: { message: 'Missing' } } }),
        )

        expect(operation.responses?.['404']).toEqual({ description: 'Missing' })
      },
    )

    it('documents error bodies under the configured content type', () => {
      const { ctx, operation } = createContext({
        errorResponseContentType: 'application/problem+json',
      })

      buildErrorResponse(ctx, operation, testDef({ errors: { NOT_FOUND: {} } }))

      expect(Object.keys((operation.responses?.['404'] as any).content)).toEqual([
        'application/problem+json',
      ])
    })
  })
})
