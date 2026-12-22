import { RPCHandler } from '../adapters/fetch/rpc-handler'
import type { StandardHandlerPlugin } from '../adapters/standard'
import { os } from '../builder'
import { setCookie } from '../helpers/cookie'
import { BatchHandlerPlugin } from './batch'
import { GetMethodCsrfProtectionHandlerPlugin } from './get-method-csrf-protection'
import type {
  LanguageDetectorHandlerPluginContext,
  LanguageDetectorHandlerPluginOptions,
} from './language-detector'
import { LanguageDetectorHandlerPlugin } from './language-detector'
import type { ResponseHeadersHandlerPluginContext } from './response-headers'
import { ResponseHeadersHandlerPlugin } from './response-headers'

type Language = 'en' | 'fr' | 'pt' | 'pt-BR'

interface TestContext
  extends LanguageDetectorHandlerPluginContext<Language>, ResponseHeadersHandlerPluginContext {}

type Options = Partial<LanguageDetectorHandlerPluginOptions<TestContext>>

const base = os.$context<TestContext>()
const echo = base.handler(({ context }) => context.language ?? null)

const ALL_SOURCES = ['query', 'cookie', 'header'] as const

function createDetector(options: Options = {}) {
  return new LanguageDetectorHandlerPlugin<TestContext>({
    supportedLanguages: ['en', 'fr', 'pt', 'pt-BR'],
    fallbackLanguage: 'en',
    ...options,
  })
}

function createRequest(search = '', headers: Record<string, string> = {}, body: unknown = {}) {
  return new Request(`https://example.com/${search}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

async function detect(options: Options, request: Request, context: TestContext = {}) {
  const handler = new RPCHandler(echo, { plugins: [createDetector(options)] })
  const { response } = await handler.handle(request, { context })

  return {
    language: ((await response!.json()) as { json: unknown }).json,
    cookies: response!.headers.getSetCookie(),
  }
}

describe('languageDetectorHandlerPlugin', () => {
  describe('accept-language', () => {
    it.each([
      ['fr', 'fr'],
      ['FR', 'fr'],
      ['en;q=0.5, fr;q=0.9', 'fr'],
      ['en;q=0.5,fr', 'fr'],
      ['fr;Q=0.1, en;Q=0.2', 'en'],
      ['pt;q=0.5, fr;q=0.5', 'pt'],
      ['de, fr;q=0.5', 'fr'],
      ['*, fr;q=0.5', 'fr'],
    ])('picks the most preferred supported language: %s -> %s', async (header, expected) => {
      const { language } = await detect({}, createRequest('', { 'accept-language': header }))
      expect(language).toBe(expected)
    })

    it.each([
      ['fr-CA', 'fr'],
      ['pt-br', 'pt-BR'],
      ['pt-BR-x-private', 'pt-BR'],
      ['pt-PT', 'pt'],
      ['french', 'en'],
    ])('matches a regional language to its closest base: %s -> %s', async (header, expected) => {
      const { language } = await detect({}, createRequest('', { 'accept-language': header }))
      expect(language).toBe(expected)
    })

    it.each([
      ['fr;q=0, pt;q=0.1', 'pt'],
      ['fr;q=5, pt;q=0.1', 'pt'],
      ['fr;q=invalid, pt;q=0.1', 'pt'],
      ['fr;q=, pt;q=0.1', 'pt'],
      [',;,;q=1, pt;q=0.1', 'pt'],
    ])('ignores refused and malformed entries: %s -> %s', async (header, expected) => {
      const { language } = await detect({}, createRequest('', { 'accept-language': header }))
      expect(language).toBe(expected)
    })

    it.each([undefined, 'de', '*', 'pt;q=0'])(
      'uses the fallback language when nothing supported is requested: %s',
      async (header) => {
        const { language } = await detect(
          { fallbackLanguage: 'fr' },
          createRequest('', header === undefined ? {} : { 'accept-language': header }),
        )

        expect(language).toBe('fr')
      },
    )

    it('reads a custom header case-insensitively', async () => {
      const { language } = await detect(
        { lookupHeader: 'X-Language' },
        createRequest('', { 'x-language': 'fr', 'accept-language': 'pt' }),
      )

      expect(language).toBe('fr')
    })
  })

  describe('order', () => {
    it('only reads the header by default', async () => {
      const { language } = await detect(
        {},
        createRequest('?lang=pt', { 'cookie': 'lang=fr', 'accept-language': 'pt-BR' }),
      )

      expect(language).toBe('pt-BR')
    })

    it.each([
      ['?lang=pt', 'a=b; lang=fr', 'pt'],
      ['?lang=de', 'a=b; lang=fr', 'fr'],
      ['', 'a=b; lang=fr', 'fr'],
      ['', 'lang=de', 'pt-BR'],
      ['', 'lang=%E0%A4%A', 'pt-BR'],
    ])(
      'uses the first source with a supported language: %s, %s -> %s',
      async (search, cookie, expected) => {
        const { language } = await detect(
          { order: ALL_SOURCES },
          createRequest(search, { cookie, 'accept-language': 'pt-BR' }),
        )

        expect(language).toBe(expected)
      },
    )

    it('reads custom query and cookie names', async () => {
      const options: Options = { order: ALL_SOURCES, lookupQuery: 'l', lookupCookie: 'c' }

      expect((await detect(options, createRequest('?lang=pt&l=fr'))).language).toBe('fr')
      expect((await detect(options, createRequest('', { cookie: 'lang=pt; c=fr' }))).language).toBe(
        'fr',
      )
    })
  })

  describe('convertDetectedLanguage', () => {
    it('converts a language before matching it', async () => {
      const { language } = await detect(
        { convertDetectedLanguage: (language) => (language === 'br' ? 'pt-BR' : language) },
        createRequest('', { 'accept-language': 'br' }),
      )

      expect(language).toBe('pt-BR')
    })

    it('skips a language it throws on', async () => {
      const { language } = await detect(
        { convertDetectedLanguage: (language) => new Intl.Locale(language).language },
        createRequest('', { 'accept-language': '!!!, fr-CA;q=0.5' }),
      )

      expect(language).toBe('fr')
    })
  })

  it('keeps a language already in the context', async () => {
    const { language, cookies } = await detect(
      { cacheCookie: {} },
      createRequest('', { 'accept-language': 'pt' }),
      { language: 'fr' },
    )

    expect(language).toBe('fr')
    expect(cookies).toEqual([])
  })

  it('detects the language of each batch subrequest', async () => {
    const handler = new RPCHandler(echo, {
      plugins: [new BatchHandlerPlugin(), createDetector({ order: ['query', 'header'] })],
    })
    const subrequest = (id: string, url: string) => ({
      id,
      kind: 'request',
      json: { url, method: 'POST', headers: {} },
    })

    const { response } = await handler.handle(
      createRequest('', { 'orpc-batch': 'buffered', 'accept-language': 'pt' }, [
        subrequest('1', '/?lang=fr'),
        subrequest('2', '/'),
      ]),
    )

    const messages = (await response!.json()) as { id: string; json: { body: unknown } }[]
    const bodies = Object.fromEntries(messages.map(({ id, json }) => [id, json.body]))

    expect(bodies).toEqual({ 1: { json: 'fr' }, 2: { json: 'pt' } })
  })

  describe('cacheCookie', () => {
    const options: Options = { order: ALL_SOURCES, cacheCookie: {} }

    it.each([undefined, false] as const)('saves nothing when it is %s', async (cacheCookie) => {
      const { cookies } = await detect(
        { ...options, cacheCookie },
        createRequest('', { 'accept-language': 'fr' }),
      )

      expect(cookies).toEqual([])
    })

    it('saves the detected language', async () => {
      const { cookies } = await detect(options, createRequest('?lang=fr', { cookie: 'lang=pt' }))

      expect(cookies).toEqual(['lang=fr; Max-Age=31536000; Path=/; HttpOnly; Secure; SameSite=Lax'])
    })

    it('saves the fallback language when the client asked for it', async () => {
      const { cookies } = await detect(options, createRequest('?lang=en', { cookie: 'lang=fr' }))

      expect(cookies).toEqual([expect.stringMatching(/^lang=en;/)])
    })

    it('merges its options into the defaults', async () => {
      const { cookies } = await detect(
        { ...options, lookupCookie: 'c', cacheCookie: { maxAge: 60, httpOnly: false } },
        createRequest('?lang=fr'),
      )

      expect(cookies).toEqual(['c=fr; Max-Age=60; Path=/; Secure; SameSite=Lax'])
    })

    it('does not save an unchanged language', async () => {
      const { cookies } = await detect(options, createRequest('', { cookie: 'lang=fr' }))

      expect(cookies).toEqual([])
    })

    it('does not save the fallback language when nothing is detected', async () => {
      const { cookies } = await detect(options, createRequest('', { 'accept-language': 'de' }))

      expect(cookies).toEqual([])
    })

    it('fails before running the procedure when its options are invalid', async () => {
      const procedureHandler = vi.fn(() => 'pong')
      const handler = new RPCHandler(base.handler(procedureHandler), {
        plugins: [createDetector({ ...options, cacheCookie: { maxAge: 1.5 } })],
      })
      const { response } = await handler.handle(createRequest('?lang=fr'))

      expect(response!.status).toBe(500)
      expect(procedureHandler).not.toHaveBeenCalled()
    })

    it('does not save when the procedure fails', async () => {
      const failing = base.handler(() => {
        throw new Error('failed')
      })
      const handler = new RPCHandler(failing, { plugins: [createDetector(options)] })
      const { response } = await handler.handle(createRequest('?lang=fr'))

      expect(response!.status).toBe(500)
      expect(response!.headers.getSetCookie()).toEqual([])
    })

    it('does not save on responses that are not from a procedure', async () => {
      const handler = new RPCHandler(echo, {
        plugins: [createDetector(options)],
        routingInterceptors: [
          async () => ({ matched: true, response: { status: 200, headers: {}, body: 'static' } }),
        ],
      })
      const { response } = await handler.handle(createRequest('?lang=fr'))

      expect(response!.status).toBe(200)
      expect(response!.headers.getSetCookie()).toEqual([])
    })

    describe.each(['first', 'last'])('with the detector listed %s', (position) => {
      const withDetector = (plugin: StandardHandlerPlugin<TestContext>) =>
        position === 'first' ? [createDetector(options), plugin] : [plugin, createDetector(options)]

      it('does not save when CSRF protection blocks the request', async () => {
        const handler = new RPCHandler(
          { ping: echo },
          {
            allowMethods: ['GET'],
            plugins: withDetector(new GetMethodCsrfProtectionHandlerPlugin()),
          },
        )
        const { response } = await handler.handle(
          new Request('https://example.com/ping?lang=fr', {
            headers: {
              'sec-fetch-site': 'cross-site',
              'sec-fetch-mode': 'navigate',
              'sec-fetch-dest': 'document',
            },
          }),
        )

        expect(response!.status).toBe(403)
        expect(response!.headers.getSetCookie()).toEqual([])
      })

      it('lets a procedure that sets the same cookie win', async () => {
        const setLanguage = base.handler(({ context }) => {
          setCookie(context.resHeaders, 'lang', 'pt')
        })
        const handler = new RPCHandler(setLanguage, {
          plugins: withDetector(new ResponseHeadersHandlerPlugin()),
        })
        const { response } = await handler.handle(createRequest('', { 'accept-language': 'fr' }))

        // Browsers keep the last cookie of a name.
        expect(response!.headers.getSetCookie().at(-1)).toBe('lang=pt; Path=/')
      })
    })
  })
})
