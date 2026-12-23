import { RPCHandler } from '../adapters/fetch/rpc-handler'
import { os } from '../builder'
import type { LanguageDetectorHandlerPluginContext } from './language-detector'
import { LanguageDetectorHandlerPlugin } from './language-detector'

describe('LanguageDetectorHandlerPlugin', () => {
  const procedure = os
    .$context<LanguageDetectorHandlerPluginContext<'en' | 'fr'>>()
    .handler(({ context }) => {
      expectTypeOf(context.language).toEqualTypeOf<'en' | 'fr' | undefined>()
    })

  it('accepts the languages of the handler context', () => {
    void new RPCHandler(procedure, {
      plugins: [
        new LanguageDetectorHandlerPlugin({
          supportedLanguages: ['en', 'fr'],
          fallbackLanguage: 'en',
        }),
      ],
    })
  })

  it('rejects other languages', () => {
    void new RPCHandler(procedure, {
      plugins: [
        new LanguageDetectorHandlerPlugin({
          // @ts-expect-error - de is not a language of the context
          supportedLanguages: ['en', 'de'],
          // @ts-expect-error - de is not a language of the context
          fallbackLanguage: 'de',
        }),
      ],
    })
  })
})
