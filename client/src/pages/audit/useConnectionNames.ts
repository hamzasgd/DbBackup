import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { connectionsApi } from '../../services/connections.service'

/** Connection id → name, for audit rows that recorded only the id */
export function useConnectionNames(): ReadonlyMap<string, string> {
  const { data } = useQuery({ queryKey: ['connections'], queryFn: () => connectionsApi.getAll(), staleTime: 60_000 })
  return useMemo(() => new Map((data?.data.data ?? []).map((c) => [c.id, c.name])), [data])
}
