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

/**
 * Where the Language Detector Plugin can look for the language of a request.
 *
 * @see {@link https://orpc.dev/docs/plugins/language-detector#detection-order | Language Detector Plugin - Detection Order}
 */
export type LanguageDetectorHandlerPluginSource = 'query' | 'cookie' | 'header'

export interface LanguageDetectorHandlerPluginOptions<
  T extends LanguageDetectorHandlerPluginContext,
> {
  /**
   * The languages your application supports, matched case-insensitively.
   * A regional language also matches its base, such as `fr-CA` to `fr`.
   */
  supportedLanguages: readonly NonNullable<T['language']>[]

  /**
   * The language to use when no supported language is detected.
   */
  fallbackLanguage: NonNullable<T['language']>

  /**
   * Where to look for the language. The first source with a supported language wins.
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
   * A language it throws on is skipped, since clients can send malformed ones.
   */
  convertDetectedLanguage?: ((language: string) => string) | undefined

  /**
   * Saves the detected language in the `lookupCookie` cookie when a procedure succeeds.
   * Add `cookie` to `order` to read it back.
   *
   * The options are merged into `{ path: '/', sameSite: 'lax', secure: true, httpOnly: true, maxAge: 31536000 }`.
   *
   * @default false
   */
  cacheCookie?: false | SetCookieOptions | undefined
}

/**
 * Detects the language of each procedure call and injects it into the context as `language`.
 *
 * @see {@link https://orpc.dev/docs/plugins/language-detector | Language Detector Plugin}
 */
export class LanguageDetectorHandlerPlugin<
  T extends LanguageDetectorHandlerPluginContext,
> implements StandardHandlerPlugin<T> {
  readonly name = '~language-detector'

  private readonly supportedLanguages: LanguageDetectorHandlerPluginOptions<T>['supportedLanguages']
  private readonly fallbackLanguage: LanguageDetectorHandlerPluginOptions<T>['fallbackLanguage']
  private readonly order: readonly LanguageDetectorHandlerPluginSource[]
  private readonly lookupQuery: string
  private readonly lookupCookie: string
  private readonly lookupHeader: string
  private readonly convertDetectedLanguage: (language: string) => string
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
    this.convertDetectedLanguage = options.convertDetectedLanguage ?? ((language) => language)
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
      /**
       * Not a routing interceptor, so the cookie is only saved on successful procedure calls:
       * other responses, such as static files, never reach this, and failed calls throw,
       * unless another interceptor turns the error into a response.
       */
      interceptors: [
        async (interceptorOptions) => {
          const { context, request } = interceptorOptions

          if (context.language !== undefined) {
            return interceptorOptions.next()
          }

          const detected = this.detect(request)
          // Built before the procedure runs, so invalid options cannot fail a call that succeeded.
          const setCookie = this.buildSetCookie(detected, request)

          const response = await interceptorOptions.next({
            ...interceptorOptions,
            context: { ...context, language: detected ?? this.fallbackLanguage },
          })

          if (setCookie === undefined) {
            return response
          }

          return {
            ...response,
            headers: mergeStandardHeaders(response.headers, { 'set-cookie': setCookie }),
          }
        },
        ...toArray(options.interceptors),
      ],
    }
  }

  private detect(request: StandardLazyRequest): NonNullable<T['language']> | undefined {
    for (const source of this.order) {
      for (const candidate of this.getCandidates(source, request)) {
        const language = this.match(candidate)

        if (language !== undefined) {
          return language
        }
      }
    }

    return undefined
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

    return parseAcceptLanguage(flattenStandardHeader(request.headers[this.lookupHeader]))
  }

  /**
   * Returns `undefined` when there is nothing to save.
   */
  private buildSetCookie(
    detected: NonNullable<T['language']> | undefined,
    request: StandardLazyRequest,
  ): string | undefined {
    if (
      !this.cacheCookie ||
      detected === undefined ||
      detected === this.getCookie(request.headers)
    ) {
      return undefined
    }

    return stringifySetCookie(
      { ...this.cacheCookie, name: this.lookupCookie, value: detected },
      this.cacheCookie,
    )
  }

  private getCookie(headers: StandardHeaders): string | undefined {
    return parseCookie(toArray(headers.cookie).join('; '))[this.lookupCookie]
  }

  /**
   * Finds the longest supported language that is the candidate or a base of it,
   * like the lookup of [RFC 4647](https://datatracker.ietf.org/doc/html/rfc4647#section-3.4).
   */
  private match(candidate: string): NonNullable<T['language']> | undefined {
    let converted: string

    try {
      converted = this.convertDetectedLanguage(candidate).toLowerCase()
    } catch {
      return undefined
    }

    return this.supportedLanguages.find((language) =>
      `${converted}-`.startsWith(`${language.toLowerCase()}-`),
    )
  }
}

/**
 * Lists the languages of an `Accept-Language` header, most preferred first,
 * without wildcards, refused languages (`q=0`), and invalid qualities.
 */
function parseAcceptLanguage(header: string = ''): string[] {
  const languages = header
    .split(',')
    .map((item) => {
      const [language = '', ...params] = item.split(';').map((part) => part.trim())
      const quality = params.find((param) => /^q=/i.test(param))?.slice(2) ?? '1'

      return { language, quality: Number(quality) }
    })
    .filter(
      ({ language, quality }) => language !== '' && language !== '*' && quality > 0 && quality <= 1,
    )

  languages.sort((a, b) => b.quality - a.quality)

  return languages.map(({ language }) => language)
}
