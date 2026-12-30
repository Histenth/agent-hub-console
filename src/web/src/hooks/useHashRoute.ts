import { useCallback, useEffect, useState } from 'react'

export const ROUTES = ['overview', 'sessions', 'projects', 'platforms'] as const
export type Route = (typeof ROUTES)[number]

function readRoute(): Route {
  if (typeof window === 'undefined') return 'overview'
  const raw = window.location.hash.replace(/^#\/?/, '').split(/[/?]/)[0] ?? ''
  return (ROUTES as readonly string[]).includes(raw) ? (raw as Route) : 'overview'
}

/** Tiny hash router (#/sessions) so refreshing keeps the current section. */
export function useHashRoute(): [Route, (route: Route) => void] {
  const [route, setRoute] = useState<Route>(readRoute)

  useEffect(() => {
    const handleHashChange = () => setRoute(readRoute())
    window.addEventListener('hashchange', handleHashChange)
    return () => window.removeEventListener('hashchange', handleHashChange)
  }, [])

  const navigate = useCallback((next: Route) => {
    if (readRoute() === next) {
      setRoute(next)
      return
    }
    window.location.hash = `/${next}`
    setRoute(next)
  }, [])

  return [route, navigate]
}
