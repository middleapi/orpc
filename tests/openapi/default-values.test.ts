import { ArkTypeToJsonSchemaConverter } from '@orpc/arktype'
import { oc } from '@orpc/contract'
import { OpenAPIGenerator } from '@orpc/openapi'
import { type } from 'arktype'

it('documents arktype bigint defaults', async () => {
  const generator = new OpenAPIGenerator({ converters: [new ArkTypeToJsonSchemaConverter()] })

  const doc = await generator.generate({ create: oc.input(type({ a: 'bigint = 1n' })) })

  expect(doc.paths?.['/create']?.post?.requestBody).toEqual({
    required: true,
    content: {
      'application/json': {
        schema: {
          type: 'object',
          properties: {
            a: {
              'type': 'string',
              'pattern': '^-?[0-9]+$',
              'x-native-type': 'bigint',
              'default': '1',
            },
          },
        },
      },
    },
  })
})
