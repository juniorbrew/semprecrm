// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/hooks/use-read-only', () => ({ useReadOnly: () => ({ readOnly: false }) }))

import { BookingPaymentsSettings } from './booking-payments-settings'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

interface Payments {
  connected: boolean
  env: 'production' | 'sandbox' | null
  deposit_mode: 'none' | 'fixed' | 'percent'
  deposit_fixed_cents: number | null
  deposit_percent: number | null
  hold_minutes: number
}
const off: Payments = { connected: false, env: null, deposit_mode: 'none', deposit_fixed_cents: null, deposit_percent: null, hold_minutes: 30 }

function stub(state: Payments, handler?: (url: string, init: RequestInit) => Response | null) {
  let current = state
  const calls: { url: string; method: string; body: Record<string, unknown> | undefined }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET'
      calls.push({ url, method, body: init.body ? JSON.parse(init.body as string) : undefined })
      const custom = handler?.(url, init)
      if (custom) return custom
      if (method === 'GET') return new Response(JSON.stringify(current))
      if (url.endsWith('/conexao') && method === 'POST') current = { ...current, connected: true, env: 'sandbox' }
      if (url.endsWith('/conexao') && method === 'DELETE') current = { ...off }
      return new Response(JSON.stringify({ ok: true }))
    }),
  )
  return calls
}

const mount = async () => {
  render(<BookingPaymentsSettings />)
  await act(async () => {})
}

describe('BookingPaymentsSettings', () => {
  it('not connected: asks for the environment and the key (a password field), deposit options locked', async () => {
    stub(off)
    await mount()
    expect(screen.getByText('Não conectado')).toBeTruthy()
    const key = screen.getByLabelText('Chave de API do Asaas') as HTMLInputElement
    expect(key.type).toBe('password')
    expect(key.autocomplete).toBe('new-password')
    expect((screen.getByRole('button', { name: 'Conectar' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByLabelText('Valor fixo') as HTMLInputElement).disabled).toBe(true)
    expect(screen.getByText('Conecte o seu Asaas para ligar o sinal.')).toBeTruthy()
  })

  it('connects with the chosen environment, clears the key from the screen and shows "Conectado (testes)"', async () => {
    const calls = stub(off)
    await mount()
    fireEvent.click(screen.getByLabelText('Testes (sandbox)'))
    fireEvent.change(screen.getByLabelText('Chave de API do Asaas'), { target: { value: '$aact_chave_secreta_123456789' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Conectar' }))
    })
    const post = calls.find((c) => c.method === 'POST')!
    expect(post.url).toBe('/api/agenda/pagamentos/conexao')
    expect(post.body).toEqual({ env: 'sandbox', key: '$aact_chave_secreta_123456789' })
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Conectado (testes)'))
    // The key is not on the page any more, nor anywhere in the DOM.
    expect(screen.queryByLabelText('Chave de API do Asaas')).toBeNull()
    expect(document.body.innerHTML).not.toContain('chave_secreta')
  })

  it('shows the server message when Asaas refuses the key', async () => {
    stub(off, (url, init) => (init.method === 'POST' ? new Response(JSON.stringify({ error: 'O Asaas não aceitou esta chave no ambiente de produção.' }), { status: 400 }) : null))
    await mount()
    fireEvent.change(screen.getByLabelText('Chave de API do Asaas'), { target: { value: '$aact_x_123456789012345' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Conectar' }))
    })
    expect(screen.getByRole('alert').textContent).toMatch(/não aceitou esta chave/)
  })

  it('connected: saves a percentage deposit with the hold time, validating before it calls the server', async () => {
    const calls = stub({ ...off, connected: true, env: 'production' })
    await mount()
    expect(screen.getByRole('status').textContent).toBe('Conectado (produção)')
    fireEvent.click(screen.getByLabelText('% do preço do serviço'))
    fireEvent.change(screen.getByLabelText('Porcentagem do preço (%)'), { target: { value: '150' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Salvar regras do sinal' }))
    })
    expect(screen.getByRole('alert').textContent).toMatch(/1 a 100/)
    expect(calls.some((c) => c.method === 'PUT')).toBe(false)
    fireEvent.change(screen.getByLabelText('Porcentagem do preço (%)'), { target: { value: '30' } })
    fireEvent.change(screen.getByLabelText('Prazo para pagar (minutos)'), { target: { value: '45' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Salvar regras do sinal' }))
    })
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ deposit_mode: 'percent', deposit_fixed_cents: null, deposit_percent: 30, hold_minutes: 45 })
  })

  it('a percent deposit says from which price a service has a deposit at all', async () => {
    stub({ ...off, connected: true, env: 'production' })
    await mount()
    fireEvent.click(screen.getByLabelText('% do preço do serviço'))
    fireEvent.change(screen.getByLabelText('Porcentagem do preço (%)'), { target: { value: '10' } })
    expect(screen.getByRole('note').textContent).toMatch(/abaixo de R\$\s9,95 ficam sem sinal/)
    fireEvent.change(screen.getByLabelText('Porcentagem do preço (%)'), { target: { value: '30' } })
    expect(screen.getByRole('note').textContent).toMatch(/abaixo de R\$\s3,32 ficam sem sinal/)
    fireEvent.change(screen.getByLabelText('Porcentagem do preço (%)'), { target: { value: '100' } })
    expect(screen.queryByRole('note')).toBeNull()
  })

  it('a fixed deposit goes as cents, and under R$ 1,00 is refused', async () => {
    const calls = stub({ ...off, connected: true, env: 'production' })
    await mount()
    fireEvent.click(screen.getByLabelText('Valor fixo'))
    fireEvent.change(screen.getByLabelText('Valor do sinal (R$)'), { target: { value: '0,50' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Salvar regras do sinal' }))
    })
    expect(screen.getByRole('alert').textContent).toMatch(/R\$ 1,00/)
    fireEvent.change(screen.getByLabelText('Valor do sinal (R$)'), { target: { value: '30,00' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Salvar regras do sinal' }))
    })
    expect(calls.find((c) => c.method === 'PUT')!.body).toMatchObject({ deposit_mode: 'fixed', deposit_fixed_cents: 3000 })
  })

  it('disconnecting asks first, then removes the connection', async () => {
    const calls = stub({ ...off, connected: true, env: 'production', deposit_mode: 'percent', deposit_percent: 30 })
    await mount()
    fireEvent.click(screen.getByRole('button', { name: 'Desconectar' }))
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
    expect(screen.getByText('Isso desliga o sinal e apaga a chave.')).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Sim, desconectar' }))
    })
    expect(calls.find((c) => c.method === 'DELETE')!.url).toBe('/api/agenda/pagamentos/conexao')
    await waitFor(() => expect(screen.getByText('Não conectado')).toBeTruthy())
  })

  it('the key is never asked for again once connected', async () => {
    stub({ ...off, connected: true, env: 'sandbox' })
    await mount()
    expect(screen.queryByLabelText('Chave de API do Asaas')).toBeNull()
  })
})
