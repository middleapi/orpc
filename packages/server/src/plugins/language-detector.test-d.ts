import { RPCHandler } from '../adapters/fetch/rpc-handler'
import { os } from '../builder'
import type { LanguageDetectorHandlerPluginContext } from './language-detector'
import { LanguageDetectorHandlerPlugin } from './language-detector'

const router = os
  .$context<LanguageDetectorHandlerPluginContext<'en' | 'fr'>>()
  .handler(({ context }) => {
    expectTypeOf(context.language).toEqualTypeOf<'en' | 'fr' | undefined>()
  })

it('LanguageDetectorHandlerPlugin infers languages from the handler context', () => {
  void new RPCHandler(router, {
    plugins: [
      new LanguageDetectorHandlerPlugin({
        supportedLanguages: ['en', 'fr'],
        fallbackLanguage: 'en',
      }),
    ],
  })

  void new RPCHandler(router, {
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
