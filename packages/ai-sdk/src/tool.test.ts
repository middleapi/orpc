import { asyncIteratorObject, oc, type } from '@orpc/contract'
import { OpenAPIJsonSerializer } from '@orpc/openapi'
import { os } from '@orpc/server'
import { asSchema, generateText, safeValidateUIMessages } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import * as z from 'zod'

import { createToolFactory, implementToolFactory } from './tool'
import { aiSdkTool } from './tool-meta'

function toolCallModel(toolName: string, args: unknown) {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: 'tool-call', toolCallId: 'call-1', toolName, input: JSON.stringify(args) }],
      finishReason: { unified: 'tool-calls', raw: undefined },
      usage: {
        inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 20, text: 20, reasoning: undefined },
      },
      warnings: [],
    }),
  })
}

describe('implementToolFactory', () => {
  const inputSchema = z.object({
    name: z.string().describe('Name of the person'),
  })
  const outputSchema = z.object({
    greeting: z.string().describe('Greeting message'),
  })

  it('can implement a tool', () => {
    const contract = oc
      .meta(aiSdkTool({ description: 'Greet a person' }))
      .input(inputSchema)
      .output(outputSchema)

    const execute = vi.fn()

    const tool = implementToolFactory()(contract, {
      execute,
    })

    expect(tool.inputSchema).toBe(inputSchema)
    expect(tool.outputSchema).toBe(outputSchema)
    expect(tool.description).toBe('Greet a person')
    expect(tool.execute).toBe(execute)
  })

  it('use a schema that accepts anything when contract has no input schema', async () => {
    const tool = implementToolFactory()(oc)
    const schema = tool.inputSchema as any

    expect(schema['~standard'].validate({ anything: true })).toEqual({ value: { anything: true } })
    expect(schema['~standard'].jsonSchema.input({ target: 'draft-07' })).toEqual({})
    expect(schema['~standard'].jsonSchema.output({ target: 'draft-07' })).toEqual({})
  })

  it('can build multiple tools from the same factory', () => {
    const implementTool = implementToolFactory()

    const tool1 = implementTool(oc.input(inputSchema), { description: 'First tool' })
    const tool2 = implementTool(oc.input(inputSchema).output(outputSchema), {
      description: 'Second tool',
    })

    expect(tool1.description).toBe('First tool')
    expect(tool2.description).toBe('Second tool')
    expect(tool2.outputSchema).toBe(outputSchema)
  })

  it('support aiSdkTool meta to provide default tool options', () => {
    const contract = oc
      .meta(aiSdkTool({ metadata: { source: 'weather-service' }, description: 'Meta description' }))
      .input(inputSchema)

    const tool = implementToolFactory()(contract, {
      execute: vi.fn(),
      description: 'Override description',
    })

    expect(tool.metadata).toEqual({ source: 'weather-service' })
    expect(tool.description).toBe('Override description')

    expect(implementToolFactory()(contract).description).toBe('Meta description')
  })

  describe('multiple schemas', () => {
    const extraInputSchema = z.looseObject({
      age: z.number().describe('Age of the person'),
    })

    it('combines input schemas by merging what each one validates', async () => {
      const contract = oc
        .input(z.object({ name: z.string() }))
        .input(z.object({ age: z.number().describe('Age of the person') }))

      const tool = implementToolFactory()(contract)
      const combined = tool.inputSchema as any

      /**
       * Both schemas strip the fragment declared by the other, so each must see the original value,
       * not only what the previous one returned.
       */
      await expect(
        combined['~standard'].validate({ name: 'Alice', age: 18, unknown: true }),
      ).resolves.toEqual({ value: { name: 'Alice', age: 18 } })

      const failed = await combined['~standard'].validate({ name: 'Alice' })
      expect(failed.issues).toEqual([expect.objectContaining({ path: ['age'] })])
    })

    it('combines input schema fragments nested one level deep', async () => {
      const contract = oc.input(z.object({ params: z.object({ id: z.string() }) })).input(
        z.object({
          params: z.object({ slug: z.string() }),
          query: z.object({ page: z.number() }),
        }),
      )

      const tool = implementToolFactory()(contract)
      const combined = tool.inputSchema as any

      await expect(
        combined['~standard'].validate({
          params: { id: 'ID', slug: 'SLUG', unknown: true },
          query: { page: 1 },
        }),
      ).resolves.toEqual({
        value: {
          params: { id: 'ID', slug: 'SLUG' },
          query: { page: 1 },
        },
      })
    })

    it('keeps earlier transforms when a later input schema passes the raw values through', async () => {
      const contract = oc
        .input(z.object({ id: z.coerce.number() }))
        .input(z.looseObject({ name: z.string() }))

      const tool = implementToolFactory()(contract)
      const combined = tool.inputSchema as any

      await expect(combined['~standard'].validate({ id: '5', name: 'NAME' })).resolves.toEqual({
        value: { id: 5, name: 'NAME' },
      })
    })

    it('combines non-object input schemas by piping validation in order', async () => {
      const contract = oc
        .input(type<string, string>((value) => `first__${value}`))
        .input(type<string, string>((value) => `second__${value}`))

      const tool = implementToolFactory()(contract)
      const combined = tool.inputSchema as any

      await expect(combined['~standard'].validate('INPUT')).resolves.toEqual({
        value: 'second__first__INPUT',
      })
    })

    it('combines input json schemas with allOf and hoists $schema to the root', () => {
      const contract = oc.input(z.object({ name: z.string() })).input(extraInputSchema)

      const tool = implementToolFactory()(contract)
      const combined = tool.inputSchema as any

      for (const direction of ['input', 'output'] as const) {
        const jsonSchema = combined['~standard'].jsonSchema[direction]({ target: 'draft-07' })

        expect(jsonSchema).toEqual({
          $schema: 'http://json-schema.org/draft-07/schema#',
          allOf: [
            expect.objectContaining({ required: ['name'] }),
            expect.objectContaining({ required: ['age'] }),
          ],
        })

        expect(jsonSchema.allOf.every((branch: any) => !('$schema' in branch))).toBe(true)
      }
    })

    it('promotes $defs to the root and rewrites $ref pointers', () => {
      const jsonSchemaSupportedSchema = (jsonSchema: Record<string, unknown>) =>
        ({
          '~standard': {
            vendor: 'custom',
            version: 1,
            validate: (value: unknown) => ({ value }),
            jsonSchema: {
              input: () => jsonSchema,
              output: () => jsonSchema,
            },
          },
        }) as any

      const contract = oc
        .input(
          jsonSchemaSupportedSchema({
            $defs: { user: { type: 'object' } },
            $ref: '#/$defs/user',
          }),
        )
        .input(
          jsonSchemaSupportedSchema({
            $defs: { user: { type: 'string' } },
            properties: { friend: { $ref: '#/$defs/user' }, self: { $ref: '#' } },
          }),
        )

      const tool = implementToolFactory()(contract)
      const combined = tool.inputSchema as any

      expect(combined['~standard'].jsonSchema.input({ target: 'draft-07' })).toEqual({
        $defs: {
          user: { type: 'object' },
          user2: { type: 'string' },
        },
        allOf: [
          { $ref: '#/$defs/user' },
          { properties: { friend: { $ref: '#/$defs/user2' }, self: { $ref: '#/allOf/1' } } },
        ],
      })
    })

    it('converts json schema using only the schemas that support it', () => {
      const contract = oc.input(z.object({ name: z.string() })).input(type<{ age: number }>())

      const tool = implementToolFactory()(contract)
      const combined = tool.inputSchema as any

      expect(combined['~standard'].jsonSchema.input({ target: 'draft-07' })).toEqual(
        expect.objectContaining({ required: ['name'] }),
      )
    })

    it('omits json schema conversion when no schema supports it', () => {
      const contract = oc.input(type<{ name: string }>()).input(type<{ age: number }>())

      const tool = implementToolFactory()(contract)
      const combined = tool.inputSchema as any

      expect(combined['~standard'].jsonSchema).toBeUndefined()
    })

    it('combines output schemas by piping validation in reverse order', async () => {
      const order: string[] = []

      const contract = oc
        .input(inputSchema)
        .output(
          type<{ greeting: string }>((value) => {
            order.push('first')
            return value
          }),
        )
        .output(
          type<{ greeting: string }>((value) => {
            order.push('second')
            return value
          }),
        )

      const tool = implementToolFactory()(contract)
      const combined = tool.outputSchema as any

      await expect(combined['~standard'].validate({ greeting: 'Hello, Alice!' })).resolves.toEqual({
        value: { greeting: 'Hello, Alice!' },
      })

      expect(order).toEqual(['second', 'first'])
    })
  })

  it('the AI SDK does not validate execute results against outputSchema', async () => {
    const contract = oc.input(inputSchema).output(outputSchema)

    const greet = implementToolFactory()(contract, {
      execute: async () => ({ greeting: 123 }) as any,
    })

    const result = await generateText({
      model: toolCallModel('greet', { name: 'Alice' }),
      tools: { greet },
      prompt: 'Greet Alice',
    })

    expect(result.toolResults).toEqual([expect.objectContaining({ output: { greeting: 123 } })])
  })

  describe('async iterator output schema', () => {
    const yieldSchema = z.object({ message: z.string() })
    const returnSchema = z.object({ count: z.number() })

    it('use yield schema as output schema', () => {
      expect(
        implementToolFactory()(oc.input(inputSchema).output(asyncIteratorObject(yieldSchema)))
          .outputSchema,
      ).toBe(yieldSchema)

      expect(
        implementToolFactory()(
          oc.input(inputSchema).output(asyncIteratorObject(yieldSchema, returnSchema)),
        ).outputSchema,
      ).toBe(yieldSchema)
    })
  })

  describe('model output', () => {
    const toModelOutput = (tool: any, output: unknown) =>
      tool.toModelOutput({ toolCallId: 'call-1', input: {}, output })
    const pdfBase64 = btoa('pdf')

    it('serializes outputs like OpenAPI responses', async () => {
      const tool = implementToolFactory()(oc)

      await expect(
        toModelOutput(tool, {
          date: new Date('2024-01-01T00:00:00.000Z'),
          big: 1n,
          set: new Set([1, 2]),
        }),
      ).resolves.toEqual({
        type: 'json',
        value: { date: '2024-01-01T00:00:00.000Z', big: '1', set: [1, 2] },
      })
      await expect(toModelOutput(tool, 'hello')).resolves.toEqual({ type: 'text', value: 'hello' })
      await expect(toModelOutput(tool, undefined)).resolves.toEqual({ type: 'json', value: null })
    })

    it('sends files as file content, nested ones named by their path', async () => {
      const tool = implementToolFactory()(oc)
      const pdf = new File(['pdf'], 'q3.pdf', { type: 'application/pdf' })

      await expect(toModelOutput(tool, pdf)).resolves.toEqual({
        type: 'content',
        value: [
          {
            type: 'file',
            mediaType: 'application/pdf',
            data: { type: 'data', data: pdfBase64 },
            filename: 'q3.pdf',
          },
        ],
      })

      await expect(toModelOutput(tool, new Blob(['bytes']))).resolves.toEqual({
        type: 'content',
        value: [
          {
            type: 'file',
            mediaType: 'application/octet-stream',
            data: { type: 'data', data: btoa('bytes') },
          },
        ],
      })

      await expect(toModelOutput(tool, { title: 'Q3', files: [pdf] })).resolves.toEqual({
        type: 'content',
        value: [
          { type: 'text', text: '{"title":"Q3","files":[{}]}' },
          {
            type: 'file',
            mediaType: 'application/pdf',
            data: { type: 'data', data: pdfBase64 },
            filename: 'files/0/q3.pdf',
          },
        ],
      })
    })

    it('uses the serializer option', async () => {
      class Money {
        constructor(readonly cents: number) {}
      }

      const serializer = new OpenAPIJsonSerializer({
        handlers: {
          money: {
            condition: (data) => data instanceof Money,
            serialize: (data: Money) => `$${data.cents / 100}`,
            isTerminal: true,
          },
        },
      })

      await expect(
        toModelOutput(implementToolFactory({ serializer })(oc), { price: new Money(150) }),
      ).resolves.toEqual({
        type: 'json',
        value: { price: '$1.5' },
      })
    })

    it('can be overridden by tool options or meta', () => {
      const custom = () => ({ type: 'text' as const, value: 'custom' })

      expect(implementToolFactory()(oc, { toModelOutput: custom }).toModelOutput).toBe(custom)
      expect(
        implementToolFactory()(oc.meta(aiSdkTool({ toModelOutput: custom }))).toModelOutput,
      ).toBe(custom)
    })

    it('sends files to the model through the AI SDK', async () => {
      const report = implementToolFactory()(oc, {
        execute: async () => new File(['pdf'], 'q3.pdf', { type: 'application/pdf' }),
      })

      const result = await generateText({
        model: toolCallModel('report', {}),
        tools: { report },
        prompt: 'Report',
      })

      expect(result.response.messages.at(-1)?.content).toEqual([
        expect.objectContaining({
          output: {
            type: 'content',
            value: [
              {
                type: 'file',
                mediaType: 'application/pdf',
                data: { type: 'data', data: pdfBase64 },
                filename: 'q3.pdf',
              },
            ],
          },
        }),
      ])
    })
  })
})

describe('createToolFactory', () => {
  const abortSignal = new AbortController().signal

  const inputSchema = z.object({
    name: z.string().describe('Name of the person'),
  })
  const outputSchema = z.object({
    greeting: z.string().describe('Greeting message'),
  })

  it('can create a tool', async () => {
    const handler = vi.fn(async ({ input }) => {
      return {
        greeting: `Hello, ${input.name}!`,
      }
    })

    const procedure = os
      .$context<{ authToken: string }>()
      .meta(aiSdkTool({ description: 'Greet a person' }))
      .input(inputSchema)
      .output(outputSchema)
      .handler(handler)

    const tool = createToolFactory({
      context: { authToken: 'auth-token' },
    })(procedure)

    expect(tool.inputSchema).toBe(inputSchema)
    expect(tool.description).toBe('Greet a person')

    await expect((tool as any).execute({ name: 'Alice' }, { abortSignal })).resolves.toEqual({
      greeting: 'Hello, Alice!',
    })

    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        signal: abortSignal,
        input: { name: 'Alice' },
        context: { authToken: 'auth-token' },
      }),
      { name: 'Alice' },
    )
  })

  it('always passes the tool call signal to the procedure', async () => {
    const signals: (AbortSignal | undefined)[] = []

    const procedure = os
      .input(inputSchema)
      .output(outputSchema)
      .handler(({ input, signal }) => {
        signals.push(signal)
        return { greeting: `Hello, ${input.name}!` }
      })

    const streamingProcedure = os.input(inputSchema).handler(async function* ({ input, signal }) {
      signals.push(signal)
      yield { greeting: `Hello, ${input.name}!` }
    })

    const createTool = createToolFactory({ signal: undefined } as any)

    await (createTool(procedure) as any).execute({ name: 'Alice' }, { abortSignal })
    for await (const _ of (createTool(streamingProcedure) as any).execute(
      { name: 'Alice' },
      { abortSignal },
    )) {
      // consume
    }

    expect(signals).toEqual([abortSignal, abortSignal])
  })

  it('accepts ai sdk tool options in the factory result', async () => {
    const procedure = os
      .input(inputSchema)
      .output(outputSchema)
      .handler(async ({ input }) => ({ greeting: `Hello, ${input.name}!` }))

    const createTool = createToolFactory()

    const tool = createTool(procedure, {
      description: 'Custom description',
      metadata: { source: 'weather-service' },
    })

    expect(tool.description).toBe('Custom description')
    expect(tool.metadata).toEqual({ source: 'weather-service' })
  })

  it('disable input validation at oRPC level to avoid validating twice', async () => {
    const handler = vi.fn(() => ({ greeting: 'Hello!' }))

    const procedure = os.input(inputSchema).output(outputSchema).handler(handler)

    const tool = createToolFactory()(procedure)

    await expect(tool.execute?.('invalid' as any, { abortSignal } as any)).resolves.toEqual({
      greeting: 'Hello!',
    })

    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ input: 'invalid' }), 'invalid')
  })

  describe('output validation', () => {
    it('does not send fields missing from the output schema to the model', async () => {
      const procedure = os
        .output(z.object({ id: z.number(), name: z.string() }))
        .handler(() => ({ id: 1, name: 'Alice', passwordHash: 'secret' }))

      const result = await generateText({
        model: toolCallModel('user', {}),
        tools: { user: createToolFactory()(procedure) },
        prompt: 'Get the user',
      })

      expect(result.toolResults).toEqual([
        expect.objectContaining({ output: { id: 1, name: 'Alice' } }),
      ])
      expect(result.response.messages.at(-1)?.content).toEqual([
        expect.objectContaining({ output: { type: 'json', value: { id: 1, name: 'Alice' } } }),
      ])
    })

    it('rejects invalid outputs', async () => {
      const procedure = os.output(outputSchema).handler(() => ({ greeting: 123 }) as any)

      const tool = createToolFactory()(procedure)

      await expect(tool.execute?.(undefined, { abortSignal } as any)).rejects.toThrow(
        'Output validation failed',
      )
    })

    it('returns transformed outputs that pass validateUIMessages once stored', async () => {
      const procedure = os
        .output(z.object({ createdAt: z.date().transform((date) => date.toISOString()) }))
        .handler(() => ({ createdAt: new Date('2024-01-01T00:00:00.000Z') }))

      const tool = createToolFactory()(procedure)

      const output = await tool.execute?.(undefined, { abortSignal } as any)
      expect(output).toEqual({ createdAt: '2024-01-01T00:00:00.000Z' })

      const result = await safeValidateUIMessages({
        messages: [
          {
            id: 'message-1',
            role: 'assistant',
            parts: [
              {
                type: 'tool-tool',
                toolCallId: 'call-1',
                state: 'output-available',
                input: {},
                output,
              },
            ],
          },
        ],
        tools: { tool },
      })
      expect(result.success).toBe(true)
    })

    it('applies stacked output schemas in order', async () => {
      const procedure = os
        .output(z.number().transform((n) => `length: ${n}`))
        .output(z.string().transform((s) => s.length) as any)
        .handler(() => 'hello' as any)

      const tool = createToolFactory()(procedure)

      await expect(tool.execute?.(undefined, { abortSignal } as any)).resolves.toBe('length: 5')
    })

    it('describes the output side of the schema to the AI SDK', async () => {
      const tool = createToolFactory()(
        os.output(z.string().transform(Number).pipe(z.number())).handler(() => '5'),
      )

      expect(await asSchema(tool.outputSchema).jsonSchema).toEqual(
        expect.objectContaining({ type: 'number' }),
      )
      expect(
        (tool.outputSchema as any)['~standard'].jsonSchema.output({ target: 'draft-07' }),
      ).toEqual(expect.objectContaining({ type: 'number' }))

      const stacked = createToolFactory()(
        os
          .output(z.object({ id: z.number() }))
          .output(z.object({ id: z.number(), internal: z.string() }))
          .handler(() => ({ id: 1, internal: 'x' })),
      )
      expect(await asSchema(stacked.outputSchema).jsonSchema).toEqual(
        expect.objectContaining({ type: 'object', required: ['id'] }),
      )

      const withoutJsonSchema = createToolFactory()(os.output(type<string>()).handler(() => '5'))
      expect((withoutJsonSchema.outputSchema as any)['~standard'].jsonSchema).toBeUndefined()
    })
  })

  describe('async iterator output', () => {
    const yieldSchema = z.object({ message: z.string() })
    const returnSchema = z.object({ count: z.number() })

    it('streams when the last applied output schema is asyncIteratorObject', async () => {
      const procedure = os
        .output(asyncIteratorObject(z.number()))
        .output(
          type<string, AsyncIteratorObject<number>>((text) =>
            (async function* () {
              yield text.length
            })(),
          ) as any,
        )
        .handler(() => 'hello' as any)

      const tool = createToolFactory()(procedure)

      const outputs: unknown[] = []
      for await (const output of (tool as any).execute(undefined, { abortSignal })) {
        outputs.push(output)
      }

      expect(outputs).toEqual([5])
      expect(await asSchema(tool.outputSchema).jsonSchema).toEqual(
        expect.objectContaining({ type: 'number' }),
      )
    })

    it('streams events, ignoring the return value', async () => {
      const procedure = os
        .input(inputSchema)
        .output(asyncIteratorObject(yieldSchema, returnSchema))
        .handler(async function* () {
          yield { message: 'one' }
          yield { message: 'two' }
          return { count: 2 }
        })

      const tool = createToolFactory()(procedure)

      const outputs: unknown[] = []
      for await (const output of (tool as any).execute({ name: 'Alice' }, { abortSignal })) {
        outputs.push(output)
      }

      expect(outputs).toEqual([{ message: 'one' }, { message: 'two' }])
    })

    it('closes the iterator when the consumer stops early', async () => {
      let finallyCalled = false

      const procedure = os
        .input(inputSchema)
        .output(asyncIteratorObject(yieldSchema))
        .handler(async function* () {
          try {
            yield { message: 'one' }
            yield { message: 'two' }
          } finally {
            finallyCalled = true
          }
        })

      const tool = createToolFactory()(procedure)

      const iterator = (tool as any).execute({ name: 'Alice' }, { abortSignal })
      await expect(iterator.next()).resolves.toEqual({ done: false, value: { message: 'one' } })
      await iterator.return()

      expect(finallyCalled).toBe(true)
    })

    it('validates and transforms each streamed event', async () => {
      const procedure = os
        .input(inputSchema)
        .output(asyncIteratorObject(z.object({ message: z.string().transform((s) => s.length) })))
        .handler(async function* () {
          yield { message: 'one', secret: 'secret' }
          yield { message: 123 } as any
        })

      const tool = createToolFactory()(procedure)
      const iterator = (tool as any).execute({ name: 'Alice' }, { abortSignal })

      await expect(iterator.next()).resolves.toEqual({ done: false, value: { message: 3 } })
      await expect(iterator.next()).rejects.toThrow('AsyncIteratorObject validation failed')
    })

    it('outputs once when the output schema turns the stream into a single value', async () => {
      const procedure = os
        .output(
          type<AsyncIteratorObject<string>, string>(async (iterator) => {
            let text = ''
            for await (const chunk of iterator) {
              text += chunk
            }
            return text
          }),
        )
        .handler(async function* () {
          yield 'Hello, '
          yield 'Alice!'
        })

      const tool = createToolFactory()(procedure)

      const outputs: unknown[] = []
      for await (const output of (tool as any).execute(undefined, { abortSignal })) {
        outputs.push(output)
      }

      expect(outputs).toEqual(['Hello, Alice!'])
    })

    it('streams events when the handler is an async generator without an output schema', async () => {
      const procedure = os.input(inputSchema).handler(async function* ({ input }) {
        yield { message: `one ${input.name}` }
        yield { message: `two ${input.name}` }
        return { count: 2 }
      })

      const tool = createToolFactory()(procedure)

      expect(tool.outputSchema).toBeUndefined()

      const outputs: unknown[] = []
      for await (const output of (tool as any).execute({ name: 'Alice' }, { abortSignal })) {
        outputs.push(output)
      }

      expect(outputs).toEqual([{ message: 'one Alice' }, { message: 'two Alice' }])
    })

    it('streams events when the handler is an async generator and the output schema is not asyncIteratorObject', async () => {
      const procedure = os
        .input(inputSchema)
        .output(type<AsyncIteratorObject<{ message: string }>>())
        .handler(async function* () {
          yield { message: 'one' }
          yield { message: 'two' }
        })

      const tool = createToolFactory()(procedure)

      const outputs: unknown[] = []
      for await (const output of (tool as any).execute({ name: 'Alice' }, { abortSignal })) {
        outputs.push(output)
      }

      expect(outputs).toEqual([{ message: 'one' }, { message: 'two' }])
    })

    it('does not stream when a non-generator handler returns an async iterator without an asyncIteratorObject schema', async () => {
      const procedure = os.input(inputSchema).handler(async () =>
        (async function* () {
          yield { message: 'one' }
        })(),
      )

      const tool = createToolFactory()(procedure)

      const output = await (tool as any).execute({ name: 'Alice' }, { abortSignal })

      expect(output[Symbol.asyncIterator]).toBeTypeOf('function')
    })
  })
})
