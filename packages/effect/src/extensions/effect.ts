import type {
  AnySchema,
  ErrorMap,
  InferSchemaInput,
  InferSchemaOutput,
  InitialInputSchema,
  Schema,
} from '@orpc/contract'
import type {
  Context,
  DecoratedProcedure,
  ImplementedProcedure,
  MergedContext,
  ORPCErrorConstructorMap,
} from '@orpc/server'
import { Builder, ProcedureImplementer } from '@orpc/server'

import type { HandlerGen, HandlerGenYield } from '../handler'
import { handlerGen } from '../handler'

declare module '@orpc/server' {
  interface Builder<TInitialContext extends Context, TErrorMap extends ErrorMap> {
    effect<
      TYield extends HandlerGenYield<TInitialContext, ORPCErrorConstructorMap<TErrorMap>>,
      TReturn,
    >(
      handler: HandlerGen<
        TInitialContext,
        InferSchemaOutput<InitialInputSchema>,
        TReturn,
        ORPCErrorConstructorMap<TErrorMap>,
        TYield
      >,
    ): DecoratedProcedure<TInitialContext, object, InitialInputSchema, Schema<TReturn>, TErrorMap>
  }

  interface BuilderWithMiddlewares<
    TInitialContext extends Context,
    TInjectedContext extends Context,
    TErrorMap extends ErrorMap,
  > {
    effect<
      TYield extends HandlerGenYield<
        MergedContext<TInitialContext, TInjectedContext>,
        ORPCErrorConstructorMap<TErrorMap>
      >,
      TReturn,
    >(
      handler: HandlerGen<
        MergedContext<TInitialContext, TInjectedContext>,
        InferSchemaOutput<InitialInputSchema>,
        TReturn,
        ORPCErrorConstructorMap<TErrorMap>,
        TYield
      >,
    ): DecoratedProcedure<
      TInitialContext,
      TInjectedContext,
      InitialInputSchema,
      Schema<TReturn>,
      TErrorMap
    >
  }

  interface BuilderWithInput<
    TInitialContext extends Context,
    TInjectedContext extends Context,
    TInputSchema extends AnySchema,
    TErrorMap extends ErrorMap,
  > {
    effect<
      TYield extends HandlerGenYield<
        MergedContext<TInitialContext, TInjectedContext>,
        ORPCErrorConstructorMap<TErrorMap>
      >,
      TReturn,
    >(
      handler: HandlerGen<
        MergedContext<TInitialContext, TInjectedContext>,
        InferSchemaOutput<TInputSchema>,
        TReturn,
        ORPCErrorConstructorMap<TErrorMap>,
        TYield
      >,
    ): DecoratedProcedure<
      TInitialContext,
      TInjectedContext,
      TInputSchema,
      Schema<TReturn>,
      TErrorMap
    >
  }

  interface BuilderWithOutput<
    TInitialContext extends Context,
    TInjectedContext extends Context,
    TOutputSchema extends AnySchema,
    TErrorMap extends ErrorMap,
  > {
    effect<
      TYield extends HandlerGenYield<
        MergedContext<TInitialContext, TInjectedContext>,
        ORPCErrorConstructorMap<TErrorMap>
      >,
      TReturn extends InferSchemaInput<TOutputSchema>,
    >(
      handler: HandlerGen<
        MergedContext<TInitialContext, TInjectedContext>,
        InferSchemaOutput<InitialInputSchema>,
        TReturn,
        ORPCErrorConstructorMap<TErrorMap>,
        TYield
      >,
    ): DecoratedProcedure<
      TInitialContext,
      TInjectedContext,
      InitialInputSchema,
      TOutputSchema,
      TErrorMap
    >
  }

  interface BuilderWithInputOutput<
    TInitialContext extends Context,
    TInjectedContext extends Context,
    TInputSchema extends AnySchema,
    TOutputSchema extends AnySchema,
    TErrorMap extends ErrorMap,
  > {
    effect<
      TYield extends HandlerGenYield<
        MergedContext<TInitialContext, TInjectedContext>,
        ORPCErrorConstructorMap<TErrorMap>
      >,
      TReturn extends InferSchemaInput<TOutputSchema>,
    >(
      handler: HandlerGen<
        MergedContext<TInitialContext, TInjectedContext>,
        InferSchemaOutput<TInputSchema>,
        TReturn,
        ORPCErrorConstructorMap<TErrorMap>,
        TYield
      >,
    ): DecoratedProcedure<TInitialContext, TInjectedContext, TInputSchema, TOutputSchema, TErrorMap>
  }

  interface ProcedureImplementer<
    TInitialContext extends Context,
    TInjectedContext extends Context,
    TInputSchema extends AnySchema,
    TOutputSchema extends AnySchema,
    TErrorMap extends ErrorMap,
  > {
    effect(
      handler: HandlerGen<
        MergedContext<TInitialContext, TInjectedContext>,
        InferSchemaOutput<TInputSchema>,
        InferSchemaInput<TOutputSchema>,
        ORPCErrorConstructorMap<TErrorMap>,
        HandlerGenYield<
          MergedContext<TInitialContext, TInjectedContext>,
          ORPCErrorConstructorMap<TErrorMap>
        >
      >,
    ): ImplementedProcedure<
      TInitialContext,
      TInjectedContext,
      TInputSchema,
      TOutputSchema,
      TErrorMap
    >
  }
}

Builder.prototype.effect = function effect(handler) {
  return this.handler(handlerGen(handler))
}

ProcedureImplementer.prototype.effect = function effect(handler) {
  return this.handler(handlerGen(handler))
}
