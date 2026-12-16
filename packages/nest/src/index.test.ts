import { expect, it } from 'vitest'

it('exports ORPCModule, Impl, Implement, toNestPath', async () => {
  await expect(import('../src/index')).resolves.toMatchObject({
    ORPCModule: expect.any(Function),
    Impl: expect.any(Function),
    Implement: expect.any(Function),
    toNestPath: expect.any(Function),
  })
})
