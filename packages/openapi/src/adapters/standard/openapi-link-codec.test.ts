import { MalformedResponseError, ORPCError, ResponseError } from '@orpc/client'
import { oc } from '@orpc/contract'

import { openapi } from '../../meta'
import { OpenAPISerializer } from '../../openapi-serializer'
import { OpenAPILinkCodec } from './openapi-link-codec'

const serializer = new OpenAPISerializer()

function expectORPCErrorResult(
  result: any,
  code: string,
  options?: {
    message?: string
    data?: unknown
  },
) {
  expect(result.kind).toBe('error')
  expect(result.error).toBeInstanceOf(ORPCError)
  expect(result.error.code).toBe(code)

  if (options?.message !== undefined) {
    expect(result.error.message).toBe(options.message)
  }

  if (options?.data !== undefined) {
    expect(result.error.data).toEqual(options.data)
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('openAPILinkCodec', () => {
  describe('.encodeInput', () => {
    describe('compact requests', () => {
      it('builds a POST request with default method, path, and headers', async () => {
        const codec = new OpenAPILinkCodec({
          ping: oc.meta(openapi({})),
        })

        const request = await codec.encodeInput('input', ['ping'], { context: {} })

        expect(request).toEqual({
          method: 'POST',
          url: '/ping',
          headers: {},
          body: 'input',
          signal: undefined,
        })
      })

      it('builds a HEAD request with query parameters and no body', async () => {
        const codec = new OpenAPILinkCodec(
          {
            check: oc.meta(openapi({ method: 'HEAD', path: '/items/{id}' })),
          },
          {
            url: '/api',
            serializer,
          },
        )

        const request = await codec.encodeInput({ id: '42', verbose: true }, ['check'], {
          context: {},
        })

        expect(request.method).toBe('HEAD')
        expect(request.body).toBeUndefined()

        const url = new URL(request.url, 'http://localhost')
        expect(url.pathname).toBe('/api/items/42')
        expect(url.searchParams.get('verbose')).toBe('true')
      })

      it('builds a GET request with a prefixed path and mixed query styles', async () => {
        const codec = new OpenAPILinkCodec(
          {
            item: oc.meta(
              openapi({
                method: 'GET',
                prefix: '/v1',
                path: '/items/{id}',
                paramsStyles: {
                  id: 'primitive',
                },
                queryStyles: {
                  keyword: 'primitive',
                  tags: 'array',
                  filters: 'comma-delimited-object',
                  meta: 'json',
                },
              }),
            ),
          },
          {
            url: '/api?existing=1#frag',
            headers: { 'x-client': 'openapi' },
            serializer,
          },
        )

        const request = await codec.encodeInput(
          {
            id: '42',
            keyword: 'latest',
            tags: ['red', 'blue'],
            filters: { size: 'large', brand: 'nike' },
            meta: { enabled: true },
            plain: { nested: true },
            file: new Blob(['file']),
          },
          ['item'],
          { context: {}, lastEventId: 'evt-1' },
        )

        expect(request.method).toBe('GET')
        expect(request.body).toBeUndefined()
        expect(request.headers).toEqual({
          'x-client': 'openapi',
          'last-event-id': 'evt-1',
        })

        const url = new URL(request.url, 'http://localhost')
        expect(url.hash).toBe('#frag')
        expect(url.pathname).toBe('/api/v1/items/42')
        expect(url.searchParams.get('existing')).toBe('1')
        expect(url.searchParams.get('keyword')).toBe('latest')
        expect(url.searchParams.getAll('tags')).toEqual(['red', 'blue'])
        expect(url.searchParams.get('filters')).toBe('size,large,brand,nike')
        expect(url.searchParams.get('meta')).toBe('{"enabled":true}')
        expect(url.searchParams.get('plain[nested]')).toBe('true')
        expect(url.searchParams.get('file')).toBe('[object File]')
      })

      it('rejects non-object input when dynamic path params must be resolved', async () => {
        const codec = new OpenAPILinkCodec(
          {
            ping: oc.meta(openapi({ path: '/items/{id}' })),
          },
          { serializer },
        )

        await expect(codec.encodeInput('invalid', ['ping'], { context: {} })).rejects.toThrow(
          'Input must be an object with "compact" input structure when the path has dynamic params (id) in call to procedure (ping).',
        )
      })
    })

    describe('detailed requests', () => {
      it('builds a request with styled params, styled query, and merged headers', async () => {
        const codec = new OpenAPILinkCodec(
          {
            search: oc.meta(
              openapi({
                method: 'POST',
                path: '/search/{tags}',
                inputStructure: 'detailed',
                paramsStyles: {
                  tags: 'comma-delimited-array',
                },
                queryStyles: {
                  meta: 'json',
                },
              }),
            ),
          },
          {
            url: '/api',
            headers: { 'x-base': '1' },
            serializer,
          },
        )

        const request = await codec.encodeInput(
          {
            params: { tags: ['alpha', 'beta'] },
            query: { meta: { enabled: true } },
            headers: { 'x-request': '2' },
            body: { title: 'Hello' },
          },
          ['search'],
          { context: {} },
        )

        expect(request).toEqual({
          method: 'POST',
          url: '/api/search/alpha,beta?meta=%7B%22enabled%22%3Atrue%7D',
          headers: { 'x-request': '2', 'x-base': '1' },
          body: { title: 'Hello' },
          signal: undefined,
        })
      })

      it('uses base headers when detailed input omits the headers field', async () => {
        const codec = new OpenAPILinkCodec(
          {
            ping: oc.meta(openapi({ inputStructure: 'detailed' })),
          },
          {
            url: '/api',
            headers: { 'x-base': 'yes' },
            serializer,
          },
        )

        const request = await codec.encodeInput({ body: 'data' }, ['ping'], { context: {} })

        expect(request.headers).toEqual({ 'x-base': 'yes' })
      })

      it('serializes non-string header values before merging', async () => {
        const codec = new OpenAPILinkCodec(
          {
            ping: oc.meta(openapi({ inputStructure: 'detailed' })),
          },
          {
            url: '/api',
            headers: { 'x-multi': 'base' },
            serializer,
          },
        )

        const request = await codec.encodeInput(
          {
            headers: {
              'x-number': 42,
              'x-boolean': false,
              'x-date': new Date('2020-01-02T03:04:05.000Z'),
              'x-array': ['a', 1, null, undefined],
              'x-multi': ['b', 'c'],
              'x-null': null,
              'x-undefined': undefined,
            },
          },
          ['ping'],
          { context: {} },
        )

        expect(request.headers).toEqual({
          'x-number': '42',
          'x-boolean': 'false',
          'x-date': '2020-01-02T03:04:05.000Z',
          'x-array': ['a', '1'],
          'x-multi': ['base', 'b', 'c'],
        })
        expect(Object.keys(request.headers)).not.toContain('x-null')
        expect(Object.keys(request.headers)).not.toContain('x-undefined')
      })

      it('omits the body for GET requests while still serializing the query', async () => {
        const codec = new OpenAPILinkCodec(
          {
            search: oc.meta(
              openapi({
                method: 'GET',
                inputStructure: 'detailed',
                queryStyles: { q: 'primitive' },
              }),
            ),
          },
          { url: '/api', serializer },
        )

        const request = await codec.encodeInput(
          {
            query: { q: 'hello' },
            body: 'should be omitted',
          },
          ['search'],
          { context: {} },
        )

        expect(request.method).toBe('GET')
        expect(request.body).toBeUndefined()
        expect(request.url).toBe('/api/search?q=hello')
      })

      it('rejects invalid detailed input shapes', async () => {
        const codec = new OpenAPILinkCodec(
          {
            search: oc.meta(
              openapi({
                method: 'GET',
                path: '/users/{id}',
                inputStructure: 'detailed',
              }),
            ),
          },
          { serializer },
        )

        await expect(codec.encodeInput('invalid', ['search'], { context: {} })).rejects.toThrow(
          'Invalid "detailed" input structure in call to procedure (search):',
        )

        await expect(
          codec.encodeInput({ query: 'invalid' }, ['search'], { context: {} }),
        ).rejects.toThrow('Invalid "detailed" input structure in call to procedure (search):')

        await expect(
          codec.encodeInput({ headers: 'invalid' }, ['search'], { context: {} }),
        ).rejects.toThrow('Invalid "detailed" input structure in call to procedure (search):')

        await expect(
          codec.encodeInput({ params: 'invalid' }, ['search'], { context: {} }),
        ).rejects.toThrow('Invalid "detailed" input structure in call to procedure (search):')
      })

      it('requires params when the detailed path contains dynamic segments', async () => {
        const codec = new OpenAPILinkCodec(
          {
            item: oc.meta(
              openapi({
                path: '/items/{id}',
                inputStructure: 'detailed',
              }),
            ),
          },
          { serializer },
        )

        await expect(codec.encodeInput({}, ['item'], { context: {} })).rejects.toThrow(
          'The "params" property is required for "detailed" input when the path has dynamic params',
        )

        await expect(codec.encodeInput({ params: {} }, ['item'], { context: {} })).rejects.toThrow(
          'Path param "id" cannot be empty in call to procedure (item).',
        )
      })
    })

    describe('query serialization', () => {
      it('serializes and preserves literal commas for comma-delimited styles', async () => {
        const codec = new OpenAPILinkCodec(
          {
            search: oc.meta(
              openapi({
                method: 'GET',
                queryStyles: {
                  tags: 'comma-delimited-array',
                  filters: 'comma-delimited-object',
                },
              }),
            ),
          },
          {
            url: '/api',
            serializer,
          },
        )

        const request = await codec.encodeInput(
          {
            tags: ['alpha/', 'beta'],
            filters: { 'size/': 'large/', 'brand': 'nike' },
          },
          ['search'],
          { context: {} },
        )

        expect(request.url).toBe(
          '/api/search?tags=alpha%2F,beta&filters=size%2F,large%2F,brand,nike',
        )
      })

      it('serializes space-delimited and pipe-delimited query styles', async () => {
        const spaceDelimitedCodec = new OpenAPILinkCodec(
          {
            search: oc.meta(
              openapi({
                method: 'GET',
                queryStyles: {
                  tags: 'space-delimited-array',
                  filters: 'space-delimited-object',
                },
              }),
            ),
          },
          { url: '/api', serializer },
        )

        const pipeDelimitedCodec = new OpenAPILinkCodec(
          {
            search: oc.meta(
              openapi({
                method: 'GET',
                queryStyles: {
                  tags: 'pipe-delimited-array',
                  filters: 'pipe-delimited-object',
                },
              }),
            ),
          },
          { url: '/api', serializer },
        )

        const spaceDelimitedRequest = await spaceDelimitedCodec.encodeInput(
          {
            tags: ['a/', 'b'],
            filters: { 'x/': '1/', 'y': '2' },
          },
          ['search'],
          { context: {} },
        )

        const pipeDelimitedRequest = await pipeDelimitedCodec.encodeInput(
          {
            tags: ['a/', 'b'],
            filters: { 'x/': '1/', 'y': '2' },
          },
          ['search'],
          { context: {} },
        )

        const spaceDelimitedUrl = new URL(spaceDelimitedRequest.url, 'http://localhost')
        const pipeDelimitedUrl = new URL(pipeDelimitedRequest.url, 'http://localhost')

        expect(spaceDelimitedUrl.searchParams.get('tags')).toBe('a/ b')
        expect(spaceDelimitedUrl.searchParams.get('filters')).toBe('x/ 1/ y 2')
        expect(pipeDelimitedUrl.searchParams.get('tags')).toBe('a/|b')
        expect(pipeDelimitedUrl.searchParams.get('filters')).toBe('x/|1/|y|2')
      })

      it('encodes values by their serialized shape for array/object styles', async () => {
        class Range {
          constructor(
            readonly from: number,
            readonly to: number,
          ) {}
        }

        const codec = new OpenAPILinkCodec(
          {
            search: oc.meta(
              openapi({
                method: 'GET',
                path: '/search/{ids}',
                paramsStyles: { ids: 'comma-delimited-array' },
                queryStyles: {
                  array: 'array',
                  comma: 'comma-delimited-array',
                  space: 'space-delimited-array',
                  pipe: 'pipe-delimited-array',
                  empty: 'array',
                  range: 'comma-delimited-object',
                  date: 'comma-delimited-object',
                },
              }),
            ),
          },
          {
            url: '/api',
            serializer: new OpenAPISerializer({
              handlers: {
                range: {
                  condition: (data) => data instanceof Range,
                  serialize: (data: Range) => ({ gte: data.from, lte: data.to }),
                },
              },
            }),
          },
        )

        const set = new Set(['a', 'b'])
        const request = await codec.encodeInput(
          {
            ids: set,
            array: set,
            comma: set,
            space: set,
            pipe: set,
            empty: new Set(),
            range: new Range(1, 2),
            date: new Date('2026-01-01T00:00:00.000Z'),
          },
          ['search'],
          { context: {} },
        )

        expect(request.url).toBe(
          '/api/search/a,b?array=a&array=b&comma=a,b&space=a%20b&pipe=a%7Cb&range=gte,1,lte,2&date=2026-01-01T00%3A00%3A00.000Z',
        )
      })

      it('treats a scalar as primitive input for array/object query styles', async () => {
        const codec = new OpenAPILinkCodec(
          {
            search: oc.meta(
              openapi({
                method: 'GET',
                queryStyles: {
                  commaArray: 'comma-delimited-array',
                  commaObject: 'comma-delimited-object',
                  spaceArray: 'space-delimited-array',
                  spaceObject: 'space-delimited-object',
                  pipeArray: 'pipe-delimited-array',
                  pipeObject: 'pipe-delimited-object',
                },
              }),
            ),
          },
          { url: '/api', serializer },
        )

        const request = await codec.encodeInput(
          {
            commaArray: 'value1',
            commaObject: 'value2',
            spaceArray: 'value3',
            spaceObject: 'value4',
            pipeArray: 'value5',
            pipeObject: 'value6',
          },
          ['search'],
          { context: {} },
        )

        const searchParams = new URL(request.url, 'http://localhost').searchParams

        expect(searchParams.get('commaArray')).toBe('value1')
        expect(searchParams.get('commaObject')).toBe('value2')
        expect(searchParams.get('spaceArray')).toBe('value3')
        expect(searchParams.get('spaceObject')).toBe('value4')
        expect(searchParams.get('pipeArray')).toBe('value5')
        expect(searchParams.get('pipeObject')).toBe('value6')
      })

      it('omits undefined values for delimiter-based query styles', async () => {
        const codec = new OpenAPILinkCodec(
          {
            search: oc.meta(
              openapi({
                method: 'GET',
                queryStyles: {
                  c: 'comma-delimited-array',
                  d: 'comma-delimited-object',
                  e: 'space-delimited-array',
                  f: 'space-delimited-object',
                  g: 'pipe-delimited-array',
                  h: 'pipe-delimited-object',
                },
              }),
            ),
          },
          { url: '/api', serializer },
        )

        const request = await codec.encodeInput(
          {
            c: undefined,
            d: undefined,
            e: undefined,
            f: undefined,
            g: undefined,
            h: undefined,
          },
          ['search'],
          { context: {} },
        )

        expect(request.url).toBe('/api/search')
      })

      it('omits empty values for delimiter-based query styles', async () => {
        const codec = new OpenAPILinkCodec(
          {
            search: oc.meta(
              openapi({
                method: 'GET',
                queryStyles: {
                  commaArray: 'comma-delimited-array',
                  commaObject: 'comma-delimited-object',
                  spaceArray: 'space-delimited-array',
                  spaceObject: 'space-delimited-object',
                  pipeArray: 'pipe-delimited-array',
                  pipeObject: 'pipe-delimited-object',
                },
              }),
            ),
          },
          { url: '/api', serializer },
        )

        const request = await codec.encodeInput(
          {
            commaArray: [],
            commaObject: {},
            spaceArray: [],
            spaceObject: {},
            pipeArray: [],
            pipeObject: {},
          },
          ['search'],
          { context: {} },
        )

        expect(request.url).toBe('/api/search')
      })

      it('omits null and undefined members for delimiter-based query styles', async () => {
        const codec = new OpenAPILinkCodec(
          {
            search: oc.meta(
              openapi({
                method: 'GET',
                queryStyles: {
                  commaArray: 'comma-delimited-array',
                  commaObject: 'comma-delimited-object',
                  spaceArray: 'space-delimited-array',
                  spaceObject: 'space-delimited-object',
                  pipeArray: 'pipe-delimited-array',
                  pipeObject: 'pipe-delimited-object',
                  emptyObject: 'comma-delimited-object',
                },
              }),
            ),
          },
          { url: '/api', serializer },
        )

        const request = await codec.encodeInput(
          {
            commaArray: [undefined, '1', null],
            commaObject: { a: undefined, b: '1', c: null },
            spaceArray: [undefined, '1', null],
            spaceObject: { a: undefined, b: '1', c: null },
            pipeArray: [undefined, '1', null],
            pipeObject: { a: undefined, b: '1', c: null },
            emptyObject: { a: undefined, b: null },
          },
          ['search'],
          { context: {} },
        )

        const searchParams = new URL(request.url, 'http://localhost').searchParams

        expect(searchParams.get('commaArray')).toBe('1')
        expect(searchParams.get('commaObject')).toBe('b,1')
        expect(searchParams.get('spaceArray')).toBe('1')
        expect(searchParams.get('spaceObject')).toBe('b 1')
        expect(searchParams.get('pipeArray')).toBe('1')
        expect(searchParams.get('pipeObject')).toBe('b|1')
        expect(searchParams.has('emptyObject')).toBe(false)
      })

      it('serializes compact GET input as a query when no explicit query styles are defined', async () => {
        const codec = new OpenAPILinkCodec(
          {
            list: oc.meta(openapi({ method: 'GET' })),
          },
          { url: '/api', serializer },
        )

        const request = await codec.encodeInput({ page: '2' }, ['list'], { context: {} })

        expect(request.method).toBe('GET')
        expect(request.body).toBeUndefined()
        expect(new URL(request.url, 'http://localhost').searchParams.get('page')).toBe('2')
      })

      it('keeps compact GET requests without input free of a query string', async () => {
        const codec = new OpenAPILinkCodec(
          {
            list: oc.meta(openapi({ method: 'GET' })),
          },
          { url: '/api', serializer },
        )

        const request = await codec.encodeInput(undefined, ['list'], { context: {} })

        expect(request.url).toBe('/api/list')
        expect(request.body).toBeUndefined()
      })

      it('filter null or undefined in styled query', async () => {
        const codec = new OpenAPILinkCodec(
          {
            search: oc.meta(
              openapi({
                method: 'GET',
                queryStyles: {
                  passthrough: undefined,
                  optional: 'primitive',
                  list: 'array',
                  payload: 'json',
                },
              }),
            ),
          },
          { url: '/api?existing=1', serializer },
        )

        const request = await codec.encodeInput(
          {
            passthrough: 'keep',
            optional: null,
            list: [undefined, 'value'],
            payload: undefined,
          },
          ['search'],
          { context: {} },
        )

        const url = new URL(request.url, 'http://localhost')

        expect(url.searchParams.get('existing')).toBe('1')
        expect(url.searchParams.get('passthrough')).toBe('keep')
        expect(url.searchParams.has('optional')).toBe(false)
        expect(url.searchParams.getAll('list')).toEqual(['value'])
        expect(url.searchParams.has('payload')).toBe(false)
      })

      it('preserves the base search when a compact GET request has no additional query', async () => {
        const codec = new OpenAPILinkCodec(
          {
            search: oc.meta(openapi({ method: 'GET' })),
          },
          { url: '/api?existing=1#frag', serializer },
        )

        const request = await codec.encodeInput(undefined, ['search'], { context: {} })

        expect(request.url).toBe('/api/search?existing=1#frag')
      })
    })

    describe('path param serialization', () => {
      it('serializes and preserves literal commas for comma-delimited array/object params in the path', async () => {
        const codec = new OpenAPILinkCodec(
          {
            item: oc.meta(
              openapi({
                path: '/items/{ids}/{filter}',
                paramsStyles: { ids: 'comma-delimited-array', filter: 'comma-delimited-object' },
              }),
            ),
          },
          { url: '/api', serializer },
        )

        const request = await codec.encodeInput(
          { ids: ['a/', 'b', 'c'], filter: { 'color/': 'red/', 'size': 'xs' } },
          ['item'],
          { context: {} },
        )

        expect(request.url).toBe('/api/items/a%2F,b,c/color%2F,red%2F,size,xs')
      })

      it('serializes mixed dynamic path params', async () => {
        const codec = new OpenAPILinkCodec(
          {
            item: oc.meta(
              openapi({
                path: '/items/{id}/{+rest}',
              }),
            ),
          },
          { url: '/api', serializer },
        )

        const request = await codec.encodeInput(
          {
            id: 'a/b',
            rest: 'docs/v1/read me',
          },
          ['item'],
          { context: {} },
        )

        expect(request.url).toBe('/api/items/a%2Fb/docs/v1/read%20me')
      })

      it('fills params with literal text around them in a segment', async () => {
        const codec = new OpenAPILinkCodec(
          {
            publish: oc.meta(openapi({ path: '/apps/{id}:publish' })),
            download: oc.meta(
              openapi({ path: '/v{version}/{name}.zip', inputStructure: 'detailed' }),
            ),
            file: oc.meta(openapi({ path: '/files/x{+path}.json' })),
          },
          { url: '/api', serializer },
        )

        const publish = await codec.encodeInput({ id: 'a:b', draft: true }, ['publish'], {
          context: {},
        })

        expect(publish.url).toBe('/api/apps/a%3Ab:publish')
        expect(publish.body).toEqual({ draft: true })

        const download = await codec.encodeInput(
          { params: { version: '2', name: 'a-b' } },
          ['download'],
          { context: {} },
        )

        expect(download.url).toBe('/api/v2/a-b.zip')

        const file = await codec.encodeInput({ path: 'a b/c' }, ['file'], { context: {} })

        expect(file.url).toBe('/api/files/xa%20b/c.json')
      })

      it('treats scalar values as primitive for array/object params', async () => {
        const codec = new OpenAPILinkCodec(
          {
            item: oc.meta(
              openapi({
                path: '/items/{ids}/{filter}',
                paramsStyles: { ids: 'comma-delimited-array', filter: 'comma-delimited-object' },
              }),
            ),
          },
          { url: '/api', serializer },
        )

        const request = await codec.encodeInput({ ids: 'single1', filter: 'single2' }, ['item'], {
          context: {},
        })

        expect(request.url).toBe('/api/items/single1/single2')
      })

      it('throws when empty path params', async () => {
        const primitiveCodec = new OpenAPILinkCodec(
          {
            item: oc.meta(
              openapi({
                path: '/items/{id}',
              }),
            ),
          },
          { url: '/api', serializer },
        )

        await expect(
          primitiveCodec.encodeInput({ id: '' }, ['item'], { context: {} }),
        ).rejects.toThrow('Path param "id" cannot be empty in call to procedure (item).')

        const arrayCodec = new OpenAPILinkCodec(
          {
            item: oc.meta(
              openapi({
                path: '/items/{id}',
                paramsStyles: { id: 'comma-delimited-array' },
              }),
            ),
          },
          { url: '/api', serializer },
        )

        await expect(arrayCodec.encodeInput({ id: [] }, ['item'], { context: {} })).rejects.toThrow(
          'Path param "id" cannot be empty in call to procedure (item).',
        )
        await expect(arrayCodec.encodeInput({ id: '' }, ['item'], { context: {} })).rejects.toThrow(
          'Path param "id" cannot be empty in call to procedure (item).',
        )

        const objectCodec = new OpenAPILinkCodec(
          {
            item: oc.meta(
              openapi({
                path: '/items/{filter}',
                paramsStyles: { filter: 'comma-delimited-object' },
              }),
            ),
          },
          { url: '/api', serializer },
        )

        await expect(
          objectCodec.encodeInput({ filter: {} }, ['item'], { context: {} }),
        ).rejects.toThrow('Path param "filter" cannot be empty in call to procedure (item).')
        await expect(
          objectCodec.encodeInput({ filter: '' }, ['item'], { context: {} }),
        ).rejects.toThrow('Path param "filter" cannot be empty in call to procedure (item).')
      })

      it('throws when path params are or contain dot segments', async () => {
        const codec = new OpenAPILinkCodec(
          {
            item: oc.meta(
              openapi({
                path: '/items/{id}/{ids}/{+rest}',
                paramsStyles: { ids: 'comma-delimited-array' },
              }),
            ),
          },
          { url: '/api', serializer },
        )

        const valid = { id: 'a', ids: ['b'], rest: 'c' }

        for (const id of ['.', '..']) {
          await expect(
            codec.encodeInput({ ...valid, id }, ['item'], { context: {} }),
          ).rejects.toThrow(
            'Path params cannot form "." or ".." segments in call to procedure (item).',
          )
        }

        for (const ids of [['.'], ['..'], [null, '..']]) {
          await expect(
            codec.encodeInput({ ...valid, ids }, ['item'], { context: {} }),
          ).rejects.toThrow(
            'Path params cannot form "." or ".." segments in call to procedure (item).',
          )
        }

        for (const rest of ['.', '..', './a', '../a', 'a/.', 'a/..', 'a/./b', 'a/../../admin']) {
          await expect(
            codec.encodeInput({ ...valid, rest }, ['item'], { context: {} }),
          ).rejects.toThrow(
            'Path params cannot form "." or ".." segments in call to procedure (item).',
          )
        }

        const dotted = new OpenAPILinkCodec(
          { item: oc.meta(openapi({ path: '/x/.{name}' })) },
          { url: '/api', serializer },
        )

        await expect(dotted.encodeInput({ name: '.' }, ['item'], { context: {} })).rejects.toThrow(
          'Path params cannot form "." or ".." segments in call to procedure (item).',
        )
      })

      it('allows path params that only contain dots within a segment', async () => {
        const codec = new OpenAPILinkCodec(
          {
            item: oc.meta(
              openapi({
                path: '/items/{id}/{+rest}',
              }),
            ),
            file: oc.meta(openapi({ path: '/files/{name}.json' })),
          },
          { url: '/api', serializer },
        )

        const request = await codec.encodeInput(
          { id: '...', rest: '.well-known/a..b/v1.2/.../%2e%2e' },
          ['item'],
          { context: {} },
        )

        expect(request.url).toBe('/api/items/.../.well-known/a..b/v1.2/.../%252e%252e')

        expect(
          (await codec.encodeInput({ id: 'a', rest: '/../a' }, ['item'], { context: {} })).url,
        ).toBe('/api/items/a/%2F../a')

        expect((await codec.encodeInput({ name: '.' }, ['file'], { context: {} })).url).toBe(
          '/api/files/..json',
        )
      })

      it('encodes a leading slash in catch-all path params so the url is never protocol-relative', async () => {
        const rootCodec = new OpenAPILinkCodec(
          {
            file: oc.meta(
              openapi({
                path: '/{+path}',
              }),
            ),
          },
          { serializer },
        )

        for (const [path, url] of [
          ['/evil.example/x', '/%2Fevil.example/x'],
          ['//evil.example/x', '/%2F/evil.example/x'],
        ]) {
          const request = await rootCodec.encodeInput({ path }, ['file'], { context: {} })

          expect(request.url).toBe(url)
        }

        const nestedCodec = new OpenAPILinkCodec(
          {
            item: oc.meta(
              openapi({
                path: '/items/{id}/{+rest}',
              }),
            ),
          },
          { url: '/api', serializer },
        )

        const request = await nestedCodec.encodeInput({ id: 'a', rest: '/x' }, ['item'], {
          context: {},
        })

        expect(request.url).toBe('/api/items/a/%2Fx')
      })

      it.each([
        ['docs/', '/f/docs%2F'],
        ['docs//', '/f/docs/%2F'],
        ['/', '/f/%2F'],
        ['//', '/f/%2F%2F'],
      ])('encodes a trailing slash in catch-all path params: %s', async (path, url) => {
        const codec = new OpenAPILinkCodec(
          { file: oc.meta(openapi({ path: '/f/{+path}' })) },
          { serializer },
        )

        const request = await codec.encodeInput({ path }, ['file'], { context: {} })

        expect(request.url).toBe(url)
      })
    })

    describe('serializer asFormData default', () => {
      const formDataSerializer = new OpenAPISerializer({ serialize: { asFormData: true } })

      it('does not affect path param encoding', async () => {
        const codec = new OpenAPILinkCodec(
          {
            item: oc.meta(
              openapi({
                path: '/items/{id}/{ids}/{filter}/{+rest}',
                paramsStyles: { ids: 'comma-delimited-array', filter: 'comma-delimited-object' },
              }),
            ),
          },
          { url: '/api', serializer: formDataSerializer },
        )

        const request = await codec.encodeInput(
          {
            id: '42',
            ids: [1, 2n],
            filter: { color: 'red', at: new Date('2023-01-01T00:00:00.000Z') },
            rest: 'docs/v1',
          },
          ['item'],
          { context: {} },
        )

        expect(request.url).toBe(
          '/api/items/42/1,2/color,red,at,2023-01-01T00%3A00%3A00.000Z/docs/v1',
        )
      })

      it('does not affect styled query values', async () => {
        const codec = new OpenAPILinkCodec(
          {
            search: oc.meta(
              openapi({
                method: 'GET',
                queryStyles: {
                  p: 'primitive',
                  a: 'array',
                  j: 'json',
                  ca: 'comma-delimited-array',
                  co: 'comma-delimited-object',
                  sa: 'space-delimited-array',
                  so: 'space-delimited-object',
                  pa: 'pipe-delimited-array',
                  po: 'pipe-delimited-object',
                  mismatch: 'comma-delimited-array',
                },
              }),
            ),
          },
          { url: '/api', serializer: formDataSerializer },
        )

        const request = await codec.encodeInput(
          {
            p: 'x',
            a: ['1', 2],
            j: { k: 'v', n: [1] },
            ca: ['a', 'b'],
            co: { k: 'v' },
            sa: ['a', 'b'],
            so: { k: 'v' },
            pa: ['a', 'b'],
            po: { k: 'v' },
            mismatch: 'scalar',
            rest: { nested: 'value' },
          },
          ['search'],
          { context: {} },
        )

        const url = new URL(request.url, 'http://localhost')

        expect(url.searchParams.get('p')).toBe('x')
        expect(url.searchParams.getAll('a')).toEqual(['1', '2'])
        expect(JSON.parse(url.searchParams.get('j')!)).toEqual({ k: 'v', n: [1] })
        expect(url.searchParams.get('ca')).toBe('a,b')
        expect(url.searchParams.get('co')).toBe('k,v')
        expect(url.searchParams.get('sa')).toBe('a b')
        expect(url.searchParams.get('so')).toBe('k v')
        expect(url.searchParams.get('pa')).toBe('a|b')
        expect(url.searchParams.get('po')).toBe('k|v')
        expect(url.searchParams.get('mismatch')).toBe('scalar')
        expect(url.searchParams.get('rest[nested]')).toBe('value')
      })

      it('still applies to the request body', async () => {
        const codec = new OpenAPILinkCodec(
          {
            create: oc.meta(
              openapi({
                method: 'POST',
                path: '/items/{id}',
              }),
            ),
          },
          { url: '/api', serializer: formDataSerializer },
        )

        const request = await codec.encodeInput({ id: '42', name: 'item' }, ['create'], {
          context: {},
        })

        expect(request.url).toBe('/api/items/42')
        expect(request.body).toBeInstanceOf(FormData)
        expect((request.body as FormData).get('name')).toBe('item')
      })
    })

    describe('option handling', () => {
      it('accepts Headers instances for base headers', async () => {
        const codec = new OpenAPILinkCodec(
          {
            ping: oc.meta(openapi({})),
          },
          {
            headers: new Headers({ 'x-token': 'abc' }),
            serializer,
          },
        )

        const request = await codec.encodeInput('input', ['ping'], { context: {} })

        expect(request.headers['x-token']).toBe('abc')
      })

      it('rejects unresolved procedure paths', async () => {
        const codec = new OpenAPILinkCodec(
          {
            ping: oc.meta(openapi({})),
          },
          { serializer },
        )

        await expect(codec.encodeInput('input', ['nonexistent'], { context: {} })).rejects.toThrow(
          'Expected a procedure or contract at path (nonexistent)',
        )
      })
    })
  })

  describe('.decodeResponse', () => {
    it('returns compact output bodies directly', async () => {
      const codec = new OpenAPILinkCodec(
        {
          ping: oc.meta(openapi({ outputStructure: 'compact', responseBodyHint: 'json' })),
        },
        { serializer },
      )

      const resolveBody = vi.fn(async () => ({ ok: true }))
      const result = await codec.decodeResponse(
        {
          status: 201,
          headers: { 'x-trace': '1' },
          resolveBody,
        },
        ['ping'],
        { context: {} },
      )

      expect(result).toEqual({
        kind: 'output',
        output: { ok: true },
      })

      expect(resolveBody).toHaveBeenCalledTimes(1)
      expect(resolveBody).toHaveBeenCalledWith('json')
    })

    it('returns detailed output bodies with status and headers', async () => {
      const codec = new OpenAPILinkCodec(
        {
          ping: oc.meta(openapi({ outputStructure: 'detailed', responseBodyHint: 'json' })),
        },
        { serializer },
      )

      const resolveBody = vi.fn(async () => ({ ok: true }))
      const result = await codec.decodeResponse(
        {
          status: 202,
          headers: { 'x-trace': '1' },
          resolveBody,
        },
        ['ping'],
        { context: {} },
      )

      expect(result).toEqual({
        kind: 'output',
        output: {
          status: 202,
          headers: { 'x-trace': '1' },
          body: { ok: true },
        },
      })

      expect(resolveBody).toHaveBeenCalledTimes(1)
      expect(resolveBody).toHaveBeenCalledWith('json')
    })

    it('defaults successful responses to compact output when outputStructure is omitted', async () => {
      const codec = new OpenAPILinkCodec(
        {
          ping: oc.meta(openapi({})),
        },
        { serializer },
      )

      const resolveBody = vi.fn(async () => undefined)
      const result = await codec.decodeResponse(
        {
          status: 200,
          headers: { 'x-trace': '1' },
          resolveBody,
        },
        ['ping'],
        { context: {} },
      )

      expect(result).toEqual({
        kind: 'output',
        output: undefined,
      })

      expect(resolveBody).toHaveBeenCalledTimes(1)
      expect(resolveBody).toHaveBeenCalledWith(undefined)
    })

    it('decodes ORPC error payloads from unsuccessful responses', async () => {
      const codec = new OpenAPILinkCodec(
        {
          ping: oc.meta(openapi({})),
        },
        { serializer },
      )

      const error = new ORPCError('NOT_FOUND', {
        message: 'Missing',
        data: { id: '42' },
      })

      const result: any = await codec.decodeResponse(
        {
          status: 404,
          headers: { 'x-request-id': 'abc' },
          resolveBody: async () => error.toJSON(),
        },
        ['ping'],
        { context: {} },
      )

      expectORPCErrorResult(result, 'NOT_FOUND', {
        message: 'Missing',
        data: { id: '42' },
      })

      expect(result.error.cause).toBeInstanceOf(ResponseError)
      expect(result.error.cause).not.toBeInstanceOf(MalformedResponseError)
      expect(result.error.cause.message).toBe('Received a 404 response.')
      expect(result.error.cause.response).toEqual({
        status: 404,
        headers: { 'x-request-id': 'abc' },
        body: error.toJSON(),
      })
    })

    it('ignores responseBodyHint on unsuccessful responses', async () => {
      const codec = new OpenAPILinkCodec(
        {
          ping: oc.meta(openapi({ responseBodyHint: 'file' })),
        },
        { serializer },
      )

      const error = new ORPCError('NOT_FOUND', { message: 'Missing' })
      const resolveBody = vi.fn(async () => error.toJSON())

      const result = await codec.decodeResponse(
        {
          status: 404,
          headers: {},
          resolveBody,
        },
        ['ping'],
        { context: {} },
      )

      expectORPCErrorResult(result, 'NOT_FOUND', { message: 'Missing' })
      expect(resolveBody).toHaveBeenCalledTimes(1)
      expect(resolveBody).toHaveBeenCalledWith(undefined)
    })

    it('uses a custom error decoder', async () => {
      const customError = new ORPCError('BAD_GATEWAY', { data: 'custom' })
      const errorResponseBodyDecoder = vi.fn(() => customError)
      const codec = new OpenAPILinkCodec(
        {
          ping: oc.meta(openapi({})),
        },
        {
          serializer,
          errorResponseBodyDecoder,
        },
      )

      // an ORPC error body, to check the default decoding is not used as a fallback
      const response = {
        status: 502,
        headers: { 'x-trace': '1' },
        resolveBody: async () => new ORPCError('NOT_FOUND').toJSON(),
      }

      const result = await codec.decodeResponse(response, ['ping'], { context: {} })

      expect(result).toEqual({ kind: 'error', error: customError })
      expect(errorResponseBodyDecoder).toHaveBeenCalledOnce()
      expect(errorResponseBodyDecoder).toHaveBeenCalledWith(
        new ORPCError('NOT_FOUND').toJSON(),
        response,
        expect.any(Function),
      )
    })

    it('passes the default decoding to a custom error decoder as defaultError', async () => {
      const codec = new OpenAPILinkCodec(
        {
          ping: oc.meta(openapi({})),
        },
        {
          serializer,
          errorResponseBodyDecoder: (_body, _response, defaultError) => defaultError(),
        },
      )

      const result: any = await codec.decodeResponse(
        {
          status: 404,
          headers: {},
          resolveBody: async () => new ORPCError('NOT_FOUND').toJSON(),
        },
        ['ping'],
        { context: {} },
      )

      expectORPCErrorResult(result, 'NOT_FOUND')
      expect(result.error.cause).toBeInstanceOf(ResponseError)

      const malformed: any = await codec.decodeResponse(
        {
          status: 503,
          headers: {},
          resolveBody: async () => ({ detail: 'service unavailable' }),
        },
        ['ping'],
        { context: {} },
      )

      expect(malformed.error).toBeInstanceOf(MalformedResponseError)
    })

    it.each([
      ['a matching error', 404, 'application/problem+json', 'json'],
      [
        'an error with different case and parameters',
        404,
        'Application/Problem+JSON; charset=utf-8',
        'json',
      ],
      ['an error with another type', 502, 'text/html', undefined],
      ['a successful response', 200, 'application/problem+json', 'file'],
    ] as const)(
      'resolves the body hint of %s with errorResponseContentType',
      async (_, status, contentType, hint) => {
        const codec = new OpenAPILinkCodec(
          {
            ping: oc.meta(openapi({ responseBodyHint: 'file' })),
          },
          { serializer, errorResponseContentType: 'application/problem+json; charset=utf-8' },
        )

        const resolveBody = vi.fn(async () => new ORPCError('NOT_FOUND').toJSON())
        await codec.decodeResponse(
          { status, headers: { 'content-type': contentType }, resolveBody },
          ['ping'],
          { context: {} },
        )

        expect(resolveBody).toHaveBeenCalledWith(hint)
      },
    )

    it('returns MalformedResponseError on unknown error payloads', async () => {
      const codec = new OpenAPILinkCodec(
        {
          ping: oc.meta(openapi({})),
        },
        { serializer },
      )

      const result: any = await codec.decodeResponse(
        {
          status: 503,
          headers: {},
          resolveBody: async () => ({ detail: 'service unavailable' }),
        },
        ['ping'],
        { context: {} },
      )

      expect(result.kind).toBe('error')
      const error = result.error
      expect(error).toBeInstanceOf(MalformedResponseError)
      expect(error.message).toBe('Service Unavailable')
      expect(error.response).toEqual({
        status: 503,
        headers: {},
        body: { detail: 'service unavailable' },
      })
    })

    it('rethrows the original error when the response body cannot be read', async () => {
      const codec = new OpenAPILinkCodec(
        {
          ping: oc.meta(openapi({})),
        },
        { serializer },
      )

      await expect(
        codec.decodeResponse(
          {
            status: 200,
            headers: {},
            resolveBody: async () => {
              throw new Error('network error')
            },
          },
          ['ping'],
          { context: {} },
        ),
      ).rejects.toThrow('network error')
    })

    it('throws when the deserialized response body has an invalid format', async () => {
      const badSerializer: any = {
        // oxlint-disable-next-line typescript/no-misused-spread
        ...serializer,
        deserialize: () => {
          throw new Error('bad format')
        },
      }

      const codec = new OpenAPILinkCodec(
        {
          ping: oc.meta(openapi({})),
        },
        {
          serializer: badSerializer,
        },
      )

      const error: any = await codec
        .decodeResponse(
          {
            status: 200,
            headers: {},
            resolveBody: async () => 'raw',
          },
          ['ping'],
          { context: {} },
        )
        .then(
          () => null,
          (e) => e,
        )

      expect(error).toBeInstanceOf(MalformedResponseError)
      expect(error.message).toBe('Invalid OpenAPI response format.')
      expect(error.response).toEqual({ status: 200, headers: {}, body: 'raw' })
      expect(error.cause).toEqual(new Error('bad format'))
    })

    it('rejects unresolved procedure paths', async () => {
      const codec = new OpenAPILinkCodec(
        {
          ping: oc.meta(openapi({})),
        },
        { serializer },
      )

      await expect(
        codec.decodeResponse(
          {
            status: 200,
            headers: {},
            resolveBody: async () => 'raw',
          },
          ['not-exists'],
          { context: {} },
        ),
      ).rejects.toThrow('Expected a procedure or contract at path (not-exists)')
    })

    it.each([100, 199, 200, 204, 301, 302, 399])('treats status %i as success', async (status) => {
      const codec = new OpenAPILinkCodec(
        {
          ping: oc.meta(openapi({ outputStructure: 'compact', responseBodyHint: 'json' })),
        },
        { serializer },
      )

      const resolveBody = vi.fn(async () => ({ ok: true }))
      const result = await codec.decodeResponse(
        {
          status,
          headers: {},
          resolveBody,
        },
        ['ping'],
        { context: {} },
      )

      expect(result).toEqual({
        kind: 'output',
        output: { ok: true },
      })
    })

    it.each([400, 401, 403, 404, 500, 599, 600])('treats status %i as error', async (status) => {
      const codec = new OpenAPILinkCodec(
        {
          ping: oc.meta(openapi({})),
        },
        { serializer },
      )

      const error = new ORPCError('BAD_REQUEST')

      const result = await codec.decodeResponse(
        {
          status,
          headers: {},
          resolveBody: async () => error.toJSON(),
        },
        ['ping'],
        { context: {} },
      )

      expect(result.kind).toBe('error')
    })
  })
})
