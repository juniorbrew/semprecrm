// Shared fetch helper of the customer-facing booking page: /api/agendar/<slug>/*.
// Customer-facing, Brazil only: pt-BR text, no app i18n.

import type { Slot } from '@/lib/agenda/types'

export interface ApiError {
  error?: string
  signed_out?: boolean
  alternatives?: Slot[]
  reason?: string
}

/** Never throws: no connection comes back as status 0 (common on phones). */
export async function api<T>(slug: string, path: string, init?: RequestInit): Promise<{ ok: boolean; status: number; data: T & ApiError }> {
  let res: Response
  try {
    res = await fetch(`/api/agendar/${slug}${path}`, {
      ...init,
      headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
      cache: 'no-store',
    })
  } catch {
    return { ok: false, status: 0, data: { error: 'Sem conexão. Verifique a internet e tente novamente.' } as T & ApiError }
  }
  const data = (await res.json().catch(() => ({ error: 'Não foi possível concluir. Tente novamente.' }))) as T & ApiError
  return { ok: res.ok, status: res.status, data }
}
