import { PiniaColada, useMutation, useMutationCache } from '@pinia/colada'
import { createPinia } from 'pinia'
import { createApp } from 'vue'

import { createPiniaColadaUtils } from '../src/index'
import { orpc } from './__shared__/orpc'
import { createQueryCache } from './__shared__/utils'

it('loads infinite options through the query cache', async () => {
  const queryCache = createQueryCache()
  const entry = queryCache.ensure(
    orpc.list.infiniteOptions({
      input: (cursor: number) => ({ cursor }),
      initialPageParam: 0,
      getNextPageParam: (lastPage) => lastPage.next,
    }),
  )

  await queryCache.refresh(entry)

  expect(entry.state.value.data).toEqual({
    pages: [{ items: ['item-0'], next: 1 }],
    pageParams: [0],
  })
})

it('aborts the request when a mutation is cancelled', async () => {
  const create = vi.fn(
    (_input: { name: string }, { signal }: { signal?: AbortSignal } = {}) =>
      new Promise<string>((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason))
      }),
  )
  const utils = createPiniaColadaUtils({ create })
  const { mutation, mutationCache } = createApp({ render: () => null })
    .use(createPinia())
    .use(PiniaColada)
    .runWithContext(() => ({
      mutation: useMutation(utils.create.mutationOptions()),
      mutationCache: useMutationCache(),
    }))

  const mutating = mutation.mutateAsync({ name: 'Earth' })
  await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))

  mutationCache.cancel(mutationCache.getEntries()[0]!, new Error('__cancelled__'))

  await expect(mutating).rejects.toThrow('__cancelled__')
  expect(mutation.asyncStatus.value).toBe('idle')
})
