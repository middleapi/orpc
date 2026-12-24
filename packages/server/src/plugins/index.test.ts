it('exports plugins', async () => {
  await expect(import('./index')).resolves.toMatchObject({
    BatchHandlerPlugin: expect.any(Function),
    BATCH_HEADER: expect.any(String),
    DEFAULT_BATCH_MAX_SIZE: expect.any(Number),
    CORSHandlerPlugin: expect.any(Function),
    RequestHeadersHandlerPlugin: expect.any(Function),
    ResponseHeadersHandlerPlugin: expect.any(Function),
    GetMethodCsrfProtectionHandlerPlugin: expect.any(Function),
    HeadMethodHandlerPlugin: expect.any(Function),
    LanguageDetectorHandlerPlugin: expect.any(Function),
    MethodOverrideHandlerPlugin: expect.any(Function),
    RethrowHandlerPlugin: expect.any(Function),
    RequestCompressionHandlerPlugin: expect.any(Function),
    RequestLimitHandlerPlugin: expect.any(Function),
    ResponseCompressionHandlerPlugin: expect.any(Function),
    SignalSyncHandlerPlugin: expect.any(Function),
  })
})
