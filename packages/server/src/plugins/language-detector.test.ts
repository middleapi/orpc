import { RPCHandler } from '../adapters/fetch/rpc-handler'
import { os } from '../builder'
import { BatchHandlerPlugin } from './batch'
import type {
  LanguageDetectorHandlerPluginContext,
  LanguageDetectorHandlerPluginOptions,
} from './language-detector'
import { LanguageDetectorHandlerPlugin } from './language-detector'
import type { ResponseHeadersHandlerPluginContext } from './response-headers'
import { ResponseHeadersHandlerPlugin } from './response-headers'

type Language = 'en' | 'fr' | 'pt' | 'pt-BR'
type TestContext = LanguageDetectorHandlerPluginContext<Language>
type Options = Partial<LanguageDetectorHandlerPluginOptions<TestContext>>

const procedure = os.$context<TestContext>().handler(({ context }) => context.language)

function createPlugin(options: Options = {}) {
  return new LanguageDetectorHandlerPlugin<TestContext>({
    supportedLanguages: ['en', 'fr', 'pt', 'pt-BR'],
    fallbackLanguage: 'en',
    ...options,
  })
}

async function handle(
  options: Options,
  init: { url?: string; headers?: Record<string, string>; context?: TestContext } = {},
) {
  const handler = new RPCHandler(procedure, { plugins: [createPlugin(options)] })

  const { response } = await handler.handle(
    new Request(`https://example.com/${init.url ?? ''}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...init.headers },
      body: JSON.stringify({}),
    }),
    { context: init.context ?? {} },
  )

  return { response: response!, language: ((await response!.json()) as any).json }
}

describe('languageDetectorHandlerPlugin', () => {
  describe('header', () => {
    it.each([
      ['fr', 'fr'],
      ['FR', 'fr'],
      ['en;q=0.5, fr;q=0.9', 'fr'],
      ['en;q=0.5,fr', 'fr'],
      ['fr;Q=0.1, en;Q=0.2', 'en'],
      ['de, fr;q=0.5', 'fr'],
      ['fr;q=0, pt;q=0.1', 'pt'],
      ['*, fr;q=0.5', 'fr'],
      // regional languages
      ['fr-CA', 'fr'],
      ['pt-br', 'pt-BR'],
      ['pt-BR-x-private', 'pt-BR'],
      ['pt-PT', 'pt'],
      ['french', 'en'],
      // nothing supported
      ['de', 'en'],
      ['fr;q=0', 'en'],
      ['fr;q=invalid', 'en'],
      ['fr;q=5, pt;q=0.1', 'pt'],
      ['*', 'en'],
      [',;,;q=1', 'en'],
    ])('detects from accept-language: %s -> %s', async (header, expected) => {
      const { language } = await handle({}, { headers: { 'accept-language': header } })
      expect(language).toBe(expected)
    })

    it('uses the fallback language without the header', async () => {
      expect((await handle({ fallbackLanguage: 'fr' })).language).toBe('fr')
    })

    it('supports a custom header', async () => {
      const { language, response } = await handle(
        { lookupHeader: 'X-Language', contentLanguage: true },
        { headers: { 'x-language': 'fr', 'accept-language': 'pt' } },
      )

      expect(language).toBe('fr')
      expect(response.headers.get('vary')).toBe('x-language')
    })
  })

  describe('order', () => {
    const order = ['query', 'cookie', 'header'] as const
    const headers = { 'cookie': 'a=b; lang=fr', 'accept-language': 'pt-BR' }

    it('only reads the header by default', async () => {
      const { language } = await handle({}, { url: '?lang=pt', headers })
      expect(language).toBe('pt-BR')
    })

    it('uses the first source with a supported language', async () => {
      expect((await handle({ order }, { url: '?lang=pt', headers })).language).toBe('pt')
      expect((await handle({ order }, { url: '?lang=de', headers })).language).toBe('fr')
      expect((await handle({ order }, { headers })).language).toBe('fr')
      expect(
        (await handle({ order }, { headers: { ...headers, cookie: 'lang=%E0%A4%A' } })).language,
      ).toBe('pt-BR')
    })

    it('supports custom query and cookie names', async () => {
      const options: Options = { order, lookupQuery: 'l', lookupCookie: 'c' }

      expect((await handle(options, { url: '?lang=pt&l=fr' })).language).toBe('fr')
      expect((await handle(options, { headers: { cookie: 'lang=pt; c=fr' } })).language).toBe('fr')
    })
  })

  describe('convertDetectedLanguage', () => {
    it('converts before matching', async () => {
      const { language } = await handle(
        { convertDetectedLanguage: (language) => (language === 'br' ? 'pt-BR' : language) },
        { headers: { 'accept-language': 'br' } },
      )

      expect(language).toBe('pt-BR')
    })

    it('skips languages it throws on', async () => {
      const { language } = await handle(
        { convertDetectedLanguage: (language) => new Intl.Locale(language).language },
        { headers: { 'accept-language': '!!!, fr-CA;q=0.5' } },
      )

      expect(language).toBe('fr')
    })
  })

  it('keeps an existing context.language', async () => {
    const { language, response } = await handle(
      { order: ['cookie', 'header'], cacheCookie: {}, contentLanguage: true },
      { headers: { 'accept-language': 'pt' }, context: { language: 'fr' } },
    )

    expect(language).toBe('fr')
    expect(response.headers.get('content-language')).toBe('fr')
    expect(response.headers.get('vary')).toBeNull()
    expect(response.headers.get('set-cookie')).toBeNull()
  })

  describe('contentLanguage', () => {
    it('adds content-language and vary', async () => {
      const { response } = await handle(
        { order: ['query', 'cookie', 'header'], contentLanguage: true },
        { headers: { 'accept-language': 'fr' } },
      )

      expect(response.headers.get('content-language')).toBe('fr')
      expect(response.headers.get('vary')).toBe('cookie, accept-language')
    })

    it('does not add vary when only the query is read', async () => {
      const { response } = await handle(
        { order: ['query'], contentLanguage: true },
        { url: '?lang=fr' },
      )

      expect(response.headers.get('content-language')).toBe('fr')
      expect(response.headers.get('vary')).toBeNull()
    })

    it('is disabled by default', async () => {
      const { response } = await handle({})

      expect(response.headers.get('content-language')).toBeNull()
      expect(response.headers.get('vary')).toBeNull()
    })

    it('treats an undefined content-language as absent', async () => {
      const handler = new RPCHandler(procedure, {
        plugins: [createPlugin({ contentLanguage: true })],
        routingInterceptors: [
          async ({ next }) => {
            const result = await next()

            return result.matched
              ? {
                  ...result,
                  response: { ...result.response, headers: { 'content-language': undefined } },
                }
              : result
          },
        ],
      })

      const { response } = await handler.handle(
        new Request('https://example.com', {
          method: 'POST',
          headers: { 'accept-language': 'fr' },
        }),
      )

      expect(response!.headers.get('content-language')).toBe('fr')
    })

    it('keeps content-language and merges vary from resHeaders, whatever the plugin order', async () => {
      const procedure = os
        .$context<TestContext & ResponseHeadersHandlerPluginContext>()
        .handler(({ context }) => {
          context.resHeaders?.set('content-language', 'de')
          context.resHeaders?.set('vary', 'origin')
        })

      const plugins = [createPlugin({ contentLanguage: true }), new ResponseHeadersHandlerPlugin()]

      for (const ordered of [plugins, plugins.toReversed()]) {
        const handler = new RPCHandler(procedure, { plugins: ordered })
        const { response } = await handler.handle(
          new Request('https://example.com', { method: 'POST' }),
        )

        expect(response!.headers.get('content-language')).toBe('de')
        expect(response!.headers.get('vary')).toBe('origin, accept-language')
      }
    })
  })

  describe('cacheCookie', () => {
    const options: Options = { order: ['query', 'cookie', 'header'], cacheCookie: {} }

    it.each([undefined, false] as const)('does not write a cookie when %s', async (cacheCookie) => {
      const { response } = await handle({ cacheCookie }, { headers: { 'accept-language': 'fr' } })
      expect(response.headers.get('set-cookie')).toBeNull()
    })

    it('writes the detected language', async () => {
      const { response } = await handle(options, {
        url: '?lang=fr',
        headers: { cookie: 'lang=pt' },
      })

      expect(response.headers.getSetCookie()).toEqual([
        'lang=fr; Max-Age=31536000; Path=/; HttpOnly; Secure; SameSite=Lax',
      ])
    })

    it('writes the fallback language when it is detected', async () => {
      const { response } = await handle(options, {
        url: '?lang=en',
        headers: { cookie: 'lang=fr' },
      })
      expect(response.headers.getSetCookie()).toEqual([expect.stringMatching(/^lang=en;/)])
    })

    it('merges options into the defaults', async () => {
      const { response } = await handle(
        { ...options, lookupCookie: 'c', cacheCookie: { maxAge: 60, httpOnly: false } },
        { url: '?lang=fr' },
      )

      expect(response.headers.getSetCookie()).toEqual([
        'c=fr; Max-Age=60; Path=/; Secure; SameSite=Lax',
      ])
    })

    it('does not write an unchanged or undetected language', async () => {
      const unchanged = await handle(options, { headers: { cookie: 'lang=fr' } })
      expect(unchanged.language).toBe('fr')
      expect(unchanged.response.headers.get('set-cookie')).toBeNull()

      const fallback = await handle(options, { headers: { 'accept-language': 'de' } })
      expect(fallback.language).toBe('en')
      expect(fallback.response.headers.get('set-cookie')).toBeNull()
    })

    it('keeps cookies already on the response', async () => {
      const handler = new RPCHandler(
        os
          .$context<TestContext & ResponseHeadersHandlerPluginContext>()
          .handler(({ context }) => context.resHeaders?.append('set-cookie', 'a=b')),
        { plugins: [createPlugin(options), new ResponseHeadersHandlerPlugin()] },
      )

      const { response } = await handler.handle(
        new Request('https://example.com?lang=fr', { method: 'POST' }),
      )

      expect(response!.headers.getSetCookie()).toEqual(['a=b', expect.stringMatching(/^lang=fr;/)])
    })
  })

  it('detects each batch subrequest individually', async () => {
    const handler = new RPCHandler(procedure, {
      plugins: [
        new BatchHandlerPlugin(),
        createPlugin({ order: ['query', 'header'], contentLanguage: true }),
      ],
    })

    const subrequest = (id: string, url: string) => ({
      id,
      kind: 'request',
      json: { url, method: 'POST', headers: {} },
    })

    const { response } = await handler.handle(
      new Request('https://example.com', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'orpc-batch': 'buffered',
          'accept-language': 'pt',
        },
        body: JSON.stringify([subrequest('1', '/?lang=fr'), subrequest('2', '/')]),
      }),
    )

    const messages = (await response!.json()) as any[]
    const byId = Object.fromEntries(messages.map((message) => [message.id, message.json]))

    expect(byId['1'].body).toEqual({ json: 'fr' })
    expect(byId['1'].headers['content-language']).toBe('fr')
    expect(byId['2'].body).toEqual({ json: 'pt' })
    expect(byId['2'].headers['content-language']).toBe('pt')
    expect(response!.headers.get('vary')).toBe('accept-language')
  })

  it('does not interfere with unmatched requests', async () => {
    const handler = new RPCHandler({ procedure }, { plugins: [createPlugin()] })
    const { matched, response } = await handler.handle(new Request('https://example.com/not-found'))

    expect(matched).toBe(false)
    expect(response).toBeUndefined()
  })
})
