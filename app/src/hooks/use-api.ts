import { useCallback, useEffect, useRef, useState, useLayoutEffect } from 'react'
import { ApiError } from '@/lib/api'

export function useApiData<T>(loader: () => Promise<T>, dependencies: unknown[] = []) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<ApiError | null>(null)
  const [loading, setLoading] = useState(true)
  const sequence = useRef(0)
  const loaderRef = useRef(loader)
  useLayoutEffect(() => {
    loaderRef.current = loader
  })
  const refresh = useCallback(async (quiet = false) => {
    const id = ++sequence.current
    if (!quiet) {
      setLoading(true)
      setError(null)
    }
    try {
      const result = await loaderRef.current()
      if (sequence.current !== id) return null
      setError(null)
      setData(result)
      return result
    } catch (cause) {
      if (id === sequence.current)
        setError(
          cause instanceof ApiError ? cause : new ApiError(cause instanceof Error ? cause.message : '请求失败'),
        )
      return null
    } finally {
      if (id === sequence.current) setLoading(false)
    }
  }, [])
  const invalidate = useCallback(() => {
    sequence.current += 1
  }, [])
  useEffect(() => {
    const update = () => {
      void refresh()
    }
    update()
    window.addEventListener('studio:token', update)
    return () => {
      invalidate()
      window.removeEventListener('studio:token', update)
    }
    // The caller controls when a changed request should invalidate its previous response.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refresh, invalidate, ...dependencies])
  return { data, setData, error, loading, refresh }
}
export function useLive(refresh: (quiet?: boolean) => Promise<unknown>) {
  useEffect(() => {
    let pending = 0
    const changed = () => {
      if (!pending)
        pending = window.setTimeout(() => {
          pending = 0
          void refresh(true)
        }, 500)
    }
    window.addEventListener('dsh:execution', changed)
    window.addEventListener('focus', changed)
    const timer = setInterval(changed, 30000)
    return () => {
      clearTimeout(pending)
      clearInterval(timer)
      window.removeEventListener('dsh:execution', changed)
      window.removeEventListener('focus', changed)
    }
  }, [refresh])
}
