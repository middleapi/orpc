import type { AnyORPCError, ORPCErrorCode } from '@orpc/client'
import { isDefinedError, ORPCError } from '@orpc/client'
import { getOwn } from '@orpc/shared'
import type { Types } from 'effect'
import { Effect, Function } from 'effect'

type AnyEffect = Effect.Effect<any, any, any>

type ORPCErrorsOf<E> = E extends AnyORPCError
  ? E
  : AnyORPCError extends E
    ? ORPCError<ORPCErrorCode, unknown>
    : never

type ORPCErrorCodeOf<E> = ORPCErrorsOf<E>['code']

/**
 * The declared `ORPCError`s of `E`, ignoring failure types like `Error`.
 */
type DefinedORPCErrorsOf<E> = Extract<E, AnyORPCError>

type ORPCErrorWithCode<E, TCode extends ORPCErrorCode> =
  E extends ORPCError<infer UCode, infer UData>
    ? [Exclude<UCode, TCode>] extends [never]
      ? E
      : [UCode & TCode] extends [never]
        ? never
        : ORPCError<TCode extends UCode ? TCode : TCode & UCode, UData>
    : AnyORPCError extends E
      ? ORPCError<TCode, unknown>
      : never

type ExcludeORPCErrorCode<E, TCode extends string> =
  E extends ORPCError<infer UCode, any> ? ([Exclude<UCode, TCode>] extends [never] ? never : E) : E

type LiteralORPCErrorCode<TCode extends string> =
  Types.IsUnion<TCode> extends true ? never : {} extends Record<TCode, unknown> ? never : TCode

type ORPCErrorCodeCases<E, TCases> = Types.NoExcessProperties<
  {
    [K in ORPCErrorCodeOf<E>]?: {} extends Record<K, unknown>
      ? { bivarianceHack(error: ORPCErrorWithCode<E, K>): AnyEffect }['bivarianceHack']
      : (error: ORPCErrorWithCode<E, K>) => AnyEffect
  },
  TCases
>

/**
 * The codes `TCases` surely handles: required keys with a function value.
 */
type HandledORPCErrorCodes<TCases> = {
  [K in keyof TCases]-?: TCases[K] extends (...args: any[]) => any ? K : never
}[Types.RequiredKeys<TCases>] &
  string

type ORPCErrorCodeCasesEffect<TCases> = ReturnType<
  Extract<TCases[keyof TCases], (...args: any[]) => any>
>

type CatchORPCErrorCodesEffect<A, E, R, TCases> = Effect.Effect<
  A | Effect.Success<ORPCErrorCodeCasesEffect<TCases>>,
  | ExcludeORPCErrorCode<E, HandledORPCErrorCodes<TCases>>
  | Effect.Error<ORPCErrorCodeCasesEffect<TCases>>,
  R | Effect.Services<ORPCErrorCodeCasesEffect<TCases>>
>

/**
 * Recovers from `ORPCError` failures in the error channel of an effect.
 * Other failures re-fail with their original cause. Because failure types
 * like `Error` can also hold `ORPCError` instances at runtime, the handler
 * can also receive such hidden errors with unknown code and data.
 *
 * Supports both data-first `catchORPCError(effect, handler)` and data-last
 * `effect.pipe(catchORPCError(handler))` styles.
 *
 * @example
 * ```ts
 * declare const program: Effect.Effect<string, ORPCError<'NOT_FOUND', undefined> | TypeError>
 *
 * const recovered = program.pipe(
 *   catchORPCError(error => Effect.succeed(`caught ${error.code}`)),
 * )
 * ```
 *
 * @see {@link https://orpc.dev/docs/integrations/effect#catching-orpcerrors | Effect Integration - Catching ORPCErrors}
 */
export const catchORPCError: {
  <E, A2, E2, R2>(
    f: (error: ORPCErrorsOf<E>) => Effect.Effect<A2, E2, R2>,
  ): <A, R>(
    self: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A | A2, E2 | Exclude<E, AnyORPCError>, R | R2>
  <A, E, R, A2, E2, R2>(
    self: Effect.Effect<A, E, R>,
    f: (error: ORPCErrorsOf<E>) => Effect.Effect<A2, E2, R2>,
  ): Effect.Effect<A | A2, E2 | Exclude<E, AnyORPCError>, R | R2>
} = /* @__PURE__ */ Function.dual(2, (self: AnyEffect, f: (error: AnyORPCError) => AnyEffect) =>
  self.pipe(Effect.catchIf((error): error is AnyORPCError => error instanceof ORPCError, f)),
)

/**
 * Recovers from `ORPCError` failures with a matching code in the error channel of an effect.
 * Other failures re-fail with their original cause. The `code` argument is
 * suggested and restricted to the codes present in the error channel, and is
 * unrestricted when the channel contains failure types like `Error` that can
 * hold hidden `ORPCError` instances, whose data is unknown.
 *
 * Supports both data-first `catchORPCErrorCode(effect, code, handler)` and
 * data-last `effect.pipe(catchORPCErrorCode(code, handler))` styles.
 *
 * @example
 * ```ts
 * declare const program: Effect.Effect<
 *   string,
 *   ORPCError<'NOT_FOUND', { id: string }> | ORPCError<'CONFLICT', undefined>
 * >
 *
 * const recovered = program.pipe(
 *   catchORPCErrorCode('NOT_FOUND', error => Effect.succeed(error.data.id)),
 * )
 * ```
 *
 * @see {@link https://orpc.dev/docs/integrations/effect#catching-orpcerrors | Effect Integration - Catching ORPCErrors}
 */
export const catchORPCErrorCode: {
  <const TCode extends ORPCErrorCodeOf<E>, E, A2, E2, R2>(
    code: TCode,
    f: (error: ORPCErrorWithCode<E, TCode>) => Effect.Effect<A2, E2, R2>,
  ): <A, R>(
    self: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A | A2, E2 | ExcludeORPCErrorCode<E, LiteralORPCErrorCode<TCode>>, R | R2>
  <A, E, R, const TCode extends ORPCErrorCodeOf<E>, A2, E2, R2>(
    self: Effect.Effect<A, E, R>,
    code: TCode,
    f: (error: ORPCErrorWithCode<E, TCode>) => Effect.Effect<A2, E2, R2>,
  ): Effect.Effect<A | A2, E2 | ExcludeORPCErrorCode<E, LiteralORPCErrorCode<TCode>>, R | R2>
} = /* @__PURE__ */ Function.dual(
  3,
  (self: AnyEffect, code: ORPCErrorCode, f: (error: AnyORPCError) => AnyEffect) =>
    self.pipe(
      Effect.catchIf(
        (error): error is AnyORPCError => error instanceof ORPCError && error.code === code,
        f,
      ),
    ),
)

/**
 * Recovers from `ORPCError` failures using a map of codes to handlers in the
 * error channel of an effect. Other failures re-fail with their original
 * cause. The keys are suggested and restricted to the codes present in the
 * error channel, and are unrestricted when the channel contains failure types
 * like `Error` that can hold hidden `ORPCError` instances, whose data is unknown.
 *
 * Supports both data-first `catchORPCErrorCodes(effect, cases)` and data-last
 * `effect.pipe(catchORPCErrorCodes(cases))` styles.
 *
 * @example
 * ```ts
 * declare const program: Effect.Effect<
 *   string,
 *   ORPCError<'NOT_FOUND', { id: string }> | ORPCError<'CONFLICT', undefined>
 * >
 *
 * const recovered = program.pipe(
 *   catchORPCErrorCodes({
 *     NOT_FOUND: error => Effect.succeed(error.data.id),
 *     CONFLICT: error => Effect.succeed(error.message),
 *   }),
 * )
 * ```
 *
 * @see {@link https://orpc.dev/docs/integrations/effect#catching-orpcerrors | Effect Integration - Catching ORPCErrors}
 */
export const catchORPCErrorCodes: {
  <E, Cases extends ORPCErrorCodeCases<E, Cases>>(
    cases: Cases,
  ): <A, R>(self: Effect.Effect<A, E, R>) => CatchORPCErrorCodesEffect<A, E, R, Cases>
  <A, E, R, Cases extends ORPCErrorCodeCases<E, Cases>>(
    self: Effect.Effect<A, E, R>,
    cases: Cases,
  ): CatchORPCErrorCodesEffect<A, E, R, Cases>
} = /* @__PURE__ */ Function.dual(
  2,
  (self: AnyEffect, cases: Record<string, ((error: AnyORPCError) => AnyEffect) | undefined>) =>
    self.pipe(
      Effect.catchIf(
        (error): error is AnyORPCError =>
          error instanceof ORPCError && typeof getOwn(cases, error.code) === 'function',
        (error) => getOwn(cases, error.code)!(error),
      ),
    ),
)

/**
 * Like {@link catchORPCErrorCode}, but recovers only from defined errors (see `isDefinedError`).
 * The `code` argument is restricted to the declared codes, and `error.data`
 * keeps its declared type even when the channel contains failure types like `Error`.
 * Like `Effect.catchIf(isDefinedError, ...)`, caught codes are removed from the
 * error type, though undefined `ORPCError`s with those codes still fail.
 *
 * @example
 * ```ts
 * declare const program: Effect.Effect<string, ORPCError<'NOT_FOUND', { id: string }> | Error>
 *
 * const recovered = program.pipe(
 *   catchDefinedORPCErrorCode('NOT_FOUND', error => Effect.succeed(error.data.id)),
 * )
 * ```
 *
 * @see {@link https://orpc.dev/docs/integrations/effect#catching-orpcerrors | Effect Integration - Catching ORPCErrors}
 */
export const catchDefinedORPCErrorCode: {
  <const TCode extends DefinedORPCErrorsOf<E>['code'], E, A2, E2, R2>(
    code: TCode,
    f: (error: ORPCErrorWithCode<DefinedORPCErrorsOf<E>, TCode>) => Effect.Effect<A2, E2, R2>,
  ): <A, R>(
    self: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A | A2, E2 | ExcludeORPCErrorCode<E, LiteralORPCErrorCode<TCode>>, R | R2>
  <A, E, R, const TCode extends DefinedORPCErrorsOf<E>['code'], A2, E2, R2>(
    self: Effect.Effect<A, E, R>,
    code: TCode,
    f: (error: ORPCErrorWithCode<DefinedORPCErrorsOf<E>, TCode>) => Effect.Effect<A2, E2, R2>,
  ): Effect.Effect<A | A2, E2 | ExcludeORPCErrorCode<E, LiteralORPCErrorCode<TCode>>, R | R2>
} = /* @__PURE__ */ Function.dual(
  3,
  (self: AnyEffect, code: ORPCErrorCode, f: (error: AnyORPCError) => AnyEffect) =>
    self.pipe(
      Effect.catchIf(
        (error): error is AnyORPCError => isDefinedError(error) && error.code === code,
        f,
      ),
    ),
)

/**
 * Like {@link catchORPCErrorCodes}, but recovers only from defined errors (see `isDefinedError`).
 * The keys are restricted to the declared codes, and `error.data` keeps its
 * declared type even when the channel contains failure types like `Error`.
 * Like `Effect.catchIf(isDefinedError, ...)`, caught codes are removed from the
 * error type, though undefined `ORPCError`s with those codes still fail.
 *
 * @example
 * ```ts
 * declare const program: Effect.Effect<
 *   string,
 *   ORPCError<'NOT_FOUND', { id: string }> | ORPCError<'CONFLICT', undefined> | Error
 * >
 *
 * const recovered = program.pipe(
 *   catchDefinedORPCErrorCodes({
 *     NOT_FOUND: error => Effect.succeed(error.data.id),
 *     CONFLICT: error => Effect.succeed(error.message),
 *   }),
 * )
 * ```
 *
 * @see {@link https://orpc.dev/docs/integrations/effect#catching-orpcerrors | Effect Integration - Catching ORPCErrors}
 */
export const catchDefinedORPCErrorCodes: {
  <E, Cases extends ORPCErrorCodeCases<DefinedORPCErrorsOf<E>, Cases>>(
    cases: Cases,
  ): <A, R>(self: Effect.Effect<A, E, R>) => CatchORPCErrorCodesEffect<A, E, R, Cases>
  <A, E, R, Cases extends ORPCErrorCodeCases<DefinedORPCErrorsOf<E>, Cases>>(
    self: Effect.Effect<A, E, R>,
    cases: Cases,
  ): CatchORPCErrorCodesEffect<A, E, R, Cases>
} = /* @__PURE__ */ Function.dual(
  2,
  (self: AnyEffect, cases: Record<string, ((error: AnyORPCError) => AnyEffect) | undefined>) =>
    self.pipe(
      Effect.catchIf(
        (error): error is AnyORPCError =>
          isDefinedError(error) && typeof getOwn(cases, error.code) === 'function',
        (error) => getOwn(cases, error.code)!(error),
      ),
    ),
)
