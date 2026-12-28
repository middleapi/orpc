import { onError, os, type } from '@orpc/server'
import { act, renderHook } from '@testing-library/react'
import { notFound, redirect } from 'next/navigation.js'
import type { ReactNode } from 'react'
import { Component } from 'react'

import { createServerFunction } from '../server-function'
import { useOptimisticServerFunction } from './optimistic-server-function'
import { useServerFunction } from './server-function'

const caught = vi.fn()

class ErrorBoundary extends Component<{ children: ReactNode }> {
  override state = { hasError: false }

  static getDerivedStateFromError() {
    return { hasError: true }
  }

  override componentDidCatch(error: unknown) {
    caught(error)
  }

  override render() {
    return this.state.hasError ? null : this.props.children
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  // React logs errors caught by a boundary
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

const hooks: Record<string, typeof useServerFunction> = {
  useServerFunction,
  useOptimisticServerFunction: (fn: any, options: any): any =>
    useOptimisticServerFunction(fn, {
      ...options,
      optimisticPassthrough: [],
      optimisticReducer: (state: unknown[]) => state,
    }),
}

describe.each(Object.entries(hooks))('%s: Next.js navigation errors', (_, useHook) => {
  it.each([
    ['notFound', notFound, 'NEXT_HTTP_ERROR_FALLBACK;404'],
    ['redirect', () => redirect('/login'), expect.stringContaining('NEXT_REDIRECT;')],
  ])('%s() reaches the error boundary after interceptors', async (_, navigate, digest) => {
    const onErrorCallback = vi.fn()
    const fn = createServerFunction(os.handler(async () => navigate()))

    const { result } = renderHook(
      () => useHook(fn, { interceptors: [onError((error) => onErrorCallback(error))] }),
      { wrapper: ErrorBoundary },
    )

    let executed: any
    await act(async () => {
      executed = await result.current.execute()
    })

    expect(executed.error).toMatchObject({ digest })
    expect(onErrorCallback).toHaveBeenCalledExactlyOnceWith(executed.error)
    expect(caught).toHaveBeenCalledExactlyOnceWith(executed.error)
  })

  it.each([
    ['reset', (result: any) => result.current.reset()],
    ['a newer execute', (result: any) => void result.current.execute(false)],
  ])('ignores an outdated call after %s', async (_, supersede) => {
    const fn = createServerFunction(
      os.input(type<boolean>()).handler(async ({ input }) => {
        if (input) {
          await new Promise((resolve) => setTimeout(resolve, 20))
          notFound()
        }
      }),
    )

    const { result } = renderHook(() => useHook(fn, {}), { wrapper: ErrorBoundary })

    let promise: any
    act(() => {
      promise = result.current.execute(true)
    })
    act(() => {
      supersede(result)
    })

    await act(async () => {
      expect((await promise).error).toMatchObject({ digest: 'NEXT_HTTP_ERROR_FALLBACK;404' })
    })

    expect(caught).not.toHaveBeenCalled()
  })
})
