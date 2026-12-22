import { toArray } from '@orpc/shared'
import type { StandardHeaders, StandardLazyRequest } from '@standard-server/core'
import {
  flattenStandardHeader,
  mergeStandardHeaders,
  parseStandardUrl,
} from '@standard-server/core'
import { parseCookie, stringifySetCookie } from 'cookie'

import type { StandardHandlerOptions, StandardHandlerPlugin } from '../adapters/standard/index'
import type { SetCookieOptions } from '../helpers/cookie'

/**
 * The context shape into which the Language Detector Plugin injects `language`.
 *
 * @see {@link https://orpc.dev/docs/plugins/language-detector | Language Detector Plugin}
 */
export interface LanguageDetectorHandlerPluginContext<TLanguage extends string = string> {
  /**
   * The language of the request. This is injected by the Language Detector Plugin.
   * When already set, the plugin keeps it and skips detection.
   */
  language?: TLanguage | undefined
}

export type LanguageDetectorHandlerPluginSource = 'query' | 'cookie' | 'header'

export interface LanguageDetectorHandlerPluginOptions<
  T extends LanguageDetectorHandlerPluginContext,
> {
  /**
   * Languages your application supports, matched case-insensitively.
   * A regional language also matches its base, such as `fr-CA` to `fr`.
   */
  supportedLanguages: readonly NonNullable<T['language']>[]

  /**
   * The language to use when no supported language is detected.
   */
  fallbackLanguage: NonNullable<T['language']>

  /**
   * Where to look for the language. The first supported language wins.
   *
   * @default ['header']
   */
  order?: readonly LanguageDetectorHandlerPluginSource[] | undefined

  /**
   * The query parameter to read.
   *
   * @default 'lang'
   */
  lookupQuery?: string | undefined

  /**
   * The cookie to read, and to write when `cacheCookie` is set.
   *
   * @default 'lang'
   */
  lookupCookie?: string | undefined

  /**
   * The header to read, in the `Accept-Language` format.
   *
   * @default 'accept-language'
   */
  lookupHeader?: string | undefined

  /**
   * Converts a detected language before it is matched against `supportedLanguages`.
   * A language it throws on is skipped.
   *
   * @example
   * ```ts
   * (language) => language === 'zh-TW' ? 'zh-Hant' : language
   * ```
   */
  convertDetectedLanguage?: ((language: string) => string) | undefined

  /**
   * Adds the `Content-Language` header, and the headers used for detection to `Vary`.
   * A `Content-Language` header already on the response is kept.
   *
   * Applies to every response of the handler, including static files and API references.
   *
   * @default false
   */
  contentLanguage?: boolean | undefined

  /**
   * Saves the detected language in the `lookupCookie` cookie. Nothing is saved when no supported language is detected.
   * Merged into `{ path: '/', sameSite: 'lax', secure: true, httpOnly: true, maxAge: 31536000 }`.
   *
   * @default false
   */
  cacheCookie?: false | SetCookieOptions | undefined
}

/**
 * Detects the request's language and injects it into the context as `language`.
 *
 * @see {@link https://orpc.dev/docs/plugins/language-detector | Language Detector Plugin}
 */
export class LanguageDetectorHandlerPlugin<
  T extends LanguageDetectorHandlerPluginContext,
> implements StandardHandlerPlugin<T> {
  readonly name = '~language-detector'

  /**
   * Runs inside batch, so each subrequest detects its own language.
   */
  readonly before: readonly string[] = ['~batch']

  /**
   * Wraps response headers, so a `Content-Language` set through `resHeaders` is kept.
   */
  readonly after: readonly string[] = ['~response-headers']

  private readonly supportedLanguages: LanguageDetectorHandlerPluginOptions<T>['supportedLanguages']
  private readonly fallbackLanguage: LanguageDetectorHandlerPluginOptions<T>['fallbackLanguage']
  private readonly order: readonly LanguageDetectorHandlerPluginSource[]
  private readonly lookupQuery: string
  private readonly lookupCookie: string
  private readonly lookupHeader: string
  private readonly vary: string
  private readonly convertDetectedLanguage: (language: string) => string
  private readonly contentLanguage: boolean
  private readonly cacheCookie: false | SetCookieOptions

  constructor(options: NoInfer<LanguageDetectorHandlerPluginOptions<T>>) {
    const supportedLanguages = [...options.supportedLanguages]
    // Longest first, so `pt-BR` is matched before `pt`.
    supportedLanguages.sort((a, b) => b.length - a.length)

    this.supportedLanguages = supportedLanguages
    this.fallbackLanguage = options.fallbackLanguage
    this.order = options.order ?? ['header']
    this.lookupQuery = options.lookupQuery ?? 'lang'
    this.lookupCookie = options.lookupCookie ?? 'lang'
    this.lookupHeader = options.lookupHeader?.toLowerCase() ?? 'accept-language'
    this.vary = this.order
      .filter((source) => source !== 'query')
      .map((source) => (source === 'cookie' ? 'cookie' : this.lookupHeader))
      .join(', ')
    this.convertDetectedLanguage = options.convertDetectedLanguage ?? ((language) => language)
    this.contentLanguage = options.contentLanguage ?? false
    this.cacheCookie = options.cacheCookie
      ? {
          path: '/',
          sameSite: 'lax',
          secure: true,
          httpOnly: true,
          maxAge: 365 * 24 * 60 * 60,
          ...options.cacheCookie,
        }
      : false
  }

  init(options: StandardHandlerOptions<T>): StandardHandlerOptions<T> {
    return {
      ...options,
      routingInterceptors: [
        async (interceptorOptions) => {
          const { context, request } = interceptorOptions

          const detected = context.language === undefined ? this.detect(request) : undefined
          const language = context.language ?? detected ?? this.fallbackLanguage

          const result = await interceptorOptions.next({
            ...interceptorOptions,
            context: { ...context, language },
          })

          if (!result.matched) {
            return result
          }

          let headers = result.response.headers

          if (this.contentLanguage) {
            headers = { ...headers, 'content-language': headers['content-language'] ?? language }

            if (context.language === undefined && this.vary !== '') {
              headers = mergeStandardHeaders(headers, { vary: this.vary })
            }
          }

          if (
            detected !== undefined &&
            this.cacheCookie &&
            this.getCookie(request.headers) !== detected
          ) {
            headers = mergeStandardHeaders(headers, {
              'set-cookie': stringifySetCookie(
                { ...this.cacheCookie, name: this.lookupCookie, value: detected },
                this.cacheCookie,
              ),
            })
          }

          return { ...result, response: { ...result.response, headers } }
        },
        ...toArray(options.routingInterceptors),
      ],
    }
  }

  private detect(request: StandardLazyRequest): NonNullable<T['language']> | undefined {
    for (const source of this.order) {
      for (const candidate of this.getCandidates(source, request)) {
        const language = this.matchLanguage(candidate)

        if (language !== undefined) {
          return language
        }
      }
    }

    return undefined
  }

  /**
   * Returns the longest supported language that equals the candidate or is a prefix of it,
   * as in [RFC 4647 Lookup](https://datatracker.ietf.org/doc/html/rfc4647#section-3.4).
   */
  private matchLanguage(candidate: string): NonNullable<T['language']> | undefined {
    let converted: string

    try {
      converted = this.convertDetectedLanguage(candidate).toLowerCase()
    } catch {
      // The candidate comes from the client, so a malformed one must not fail the request.
      return undefined
    }

    return this.supportedLanguages.find((language) =>
      `${converted}-`.startsWith(`${language.toLowerCase()}-`),
    )
  }

  private getCandidates(
    source: LanguageDetectorHandlerPluginSource,
    request: StandardLazyRequest,
  ): string[] {
    if (source === 'query') {
      const [, search] = parseStandardUrl(request.url)
      return new URLSearchParams(search).getAll(this.lookupQuery)
    }

    if (source === 'cookie') {
      return toArray(this.getCookie(request.headers))
    }

    return parseAcceptLanguage(flattenStandardHeader(request.headers[this.lookupHeader]) ?? '')
  }

  private getCookie(headers: StandardHeaders): string | undefined {
    return parseCookie(toArray(headers.cookie).join('; '))[this.lookupCookie]
  }
}

/**
 * Returns the languages of an `Accept-Language` header, most preferred first.
 * Leaves out `*`, languages the client refuses with `q=0`, and invalid qualities.
 */
function parseAcceptLanguage(header: string): string[] {
  const languages = header
    .split(',')
    .map((item) => {
      const [language = '', ...params] = item.split(';').map((part) => part.trim())
      const quality = params.find((param) => param.toLowerCase().startsWith('q='))

      return { language, quality: quality === undefined ? 1 : Number(quality.slice(2)) }
    })
    .filter(
      ({ language, quality }) => language !== '' && language !== '*' && quality > 0 && quality <= 1,
    )

  languages.sort((a, b) => b.quality - a.quality)

  return languages.map(({ language }) => language)
}
