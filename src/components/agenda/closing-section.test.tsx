// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

import { ClosingSection } from './closing-section'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

interface Info {
  status: string
  service: { name: string; price_cents: number | null } | null
  deposit: { cents: number; status: string; expires_at: string } | null
  closing: unknown
  can_close: boolean
  can_reopen: boolean
  discount_limit_pct?: number | null
  packages?: { item_id: string; package_name: string; qty: number; used: number; remaining: number; expires_at: string | null }[]
}

const info = (over: Partial<Info> = {}): Info => ({
  status: 'confirmed',
  service: { name: 'Corte', price_cents: 8000 },
  deposit: null,
  closing: null,
  can_close: true,
  can_reopen: false,
  ...over,
})

function stub(initial: Info, after?: Info) {
  let current = initial
  const calls: { url: string; method: string; body: unknown }[] = []
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({ url, method, body: init?.body ? JSON.parse(init.body as string) : undefined })
    if (method === 'GET') return new Response(JSON.stringify(current))
    if (after) current = after
    return new Response(JSON.stringify({ closing: {} }))
  })
  vi.stubGlobal('fetch', f)
  return calls
}

const mount = async (onStatusChange = vi.fn(), props: { readOnly?: boolean } = {}) => {
  render(<ClosingSection eventId="11111111-1111-4111-8111-111111111111" onStatusChange={onStatusChange} {...props} />)
  await act(async () => {})
  return onStatusChange
}

describe('ClosingSection', () => {
  it('shows the deposit with its value and situation, in Portuguese', async () => {
    stub(info({ deposit: { cents: 2400, status: 'paid', expires_at: 'x' } }))
    await mount()
    expect(screen.getByTestId('deposit-line').textContent).toMatch(/Sinal:\s*R\$\s24,00\s—\spago/)
  })

  it('shows each situation: waiting, refunded, kept', async () => {
    for (const [status, text] of [['pending', 'aguardando pagamento'], ['refunded', 'devolvido'], ['kept', 'retido pela empresa']] as const) {
      stub(info({ deposit: { cents: 1500, status, expires_at: 'x' }, can_close: false }))
      await mount()
      expect(screen.getByTestId('deposit-line').textContent).toContain(text)
      cleanup()
    }
  })

  it('opens with the service and its price already filled in, and the payment follows the total', async () => {
    stub(info())
    await mount()
    fireEvent.click(screen.getByRole('button', { name: 'Fechar conta' }))
    expect((screen.getAllByLabelText('Nome do item')[0] as HTMLInputElement).value).toBe('Corte')
    expect((screen.getAllByLabelText('Preço (R$)')[0] as HTMLInputElement).value).toBe('80,00')
    expect(screen.getByTestId('closing-total').textContent).toBe('R$ 80,00')
    expect((screen.getByLabelText('Valor (R$)') as HTMLInputElement).value).toBe('80,00')
    expect((screen.getByRole('button', { name: /^Fechar conta$/, hidden: false }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('takes the paid deposit off by itself and lets extra lines and a discount change the total', async () => {
    stub(info({ deposit: { cents: 2400, status: 'paid', expires_at: 'x' } }))
    await mount()
    fireEvent.click(screen.getByRole('button', { name: 'Fechar conta' }))
    expect(screen.getByTestId('closing-total').textContent).toBe('R$ 56,00')
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar linha' }))
    fireEvent.change(screen.getAllByLabelText('Nome do item')[1], { target: { value: 'Gel' } })
    fireEvent.change(screen.getAllByLabelText('Preço (R$)')[1], { target: { value: '15,00' } })
    fireEvent.change(screen.getByLabelText('Desconto (R$)'), { target: { value: '5,00' } })
    // 80 + 15 - 5 - 24 = 66
    expect(screen.getByTestId('closing-total').textContent).toBe('R$ 66,00')
    expect((screen.getByLabelText('Valor (R$)') as HTMLInputElement).value).toBe('66,00')
  })

  it('splits the payment across methods and refuses to close while the parts do not add up', async () => {
    const calls = stub(info(), info({ status: 'completed', can_close: false }))
    const onStatus = await mount()
    fireEvent.click(screen.getByRole('button', { name: 'Fechar conta' }))
    fireEvent.change(screen.getByLabelText('Valor (R$)'), { target: { value: '50,00' } })
    expect(screen.getByRole('status').textContent).toMatch(/Falta distribuir: R\$ 30,00/)
    const submit = () => screen.getAllByRole('button', { name: 'Fechar conta' }).at(-1) as HTMLButtonElement
    expect(submit().disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar forma de pagamento' }))
    const amounts = screen.getAllByLabelText('Valor (R$)') as HTMLInputElement[]
    expect(amounts[1].value).toBe('30,00') // the missing part comes filled in
    fireEvent.change(screen.getAllByLabelText('Forma de pagamento')[1], { target: { value: 'card' } })
    expect(screen.queryByRole('status')).toBeNull()
    expect(submit().disabled).toBe(false)
    await act(async () => {
      fireEvent.click(submit())
    })
    const post = calls.find((c) => c.method === 'POST')!
    expect(post.url).toBe('/api/agenda/appointments/11111111-1111-4111-8111-111111111111/fechar')
    expect(post.body).toEqual({
      items: [{ label: 'Corte', cents: 8000 }],
      discount_cents: 0,
      payments: [
        { method: 'pix', cents: 5000 },
        { method: 'card', cents: 3000 },
      ],
    })
    // never sends the deposit or the account: the server knows them
    expect(JSON.stringify(post.body)).not.toMatch(/deposit|account/)
    await waitFor(() => expect(onStatus).toHaveBeenCalledWith('completed'))
  })

  it('a deposit that covers everything needs no payment line', async () => {
    stub(info({ deposit: { cents: 8000, status: 'paid', expires_at: 'x' } }))
    await mount()
    fireEvent.click(screen.getByRole('button', { name: 'Fechar conta' }))
    expect(screen.getByTestId('closing-total').textContent).toBe('R$ 0,00')
    expect(screen.queryByLabelText('Forma de pagamento')).toBeNull()
    expect((screen.getAllByRole('button', { name: 'Fechar conta' }).at(-1) as HTMLButtonElement).disabled).toBe(false)
  })

  it('a discount bigger than the bill cannot be closed', async () => {
    stub(info())
    await mount()
    fireEvent.click(screen.getByRole('button', { name: 'Fechar conta' }))
    fireEvent.change(screen.getByLabelText('Desconto (R$)'), { target: { value: '90,00' } })
    expect((screen.getAllByRole('button', { name: 'Fechar conta' }).at(-1) as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows the server refusal', async () => {
    const f = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'POST' ? new Response(JSON.stringify({ error: 'Os valores do fechamento não conferem.' }), { status: 400 }) : new Response(JSON.stringify(info())),
    )
    vi.stubGlobal('fetch', f)
    await mount()
    fireEvent.click(screen.getByRole('button', { name: 'Fechar conta' }))
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Fechar conta' }).at(-1)!)
    })
    expect(screen.getByRole('alert').textContent).toMatch(/não conferem/)
  })

  it('a pending deposit says to wait before closing', async () => {
    stub(info({ deposit: { cents: 2400, status: 'pending', expires_at: 'x' } }))
    await mount()
    expect(screen.getByText(/espere o pagamento ou o vencimento/)).toBeTruthy()
  })

  describe('closed bill', () => {
    const closed = {
      items: [{ label: 'Corte', cents: 8000 }],
      discount_cents: 500,
      deposit_cents: 2400,
      total_cents: 5100,
      payments: [{ method: 'cash', cents: 5100 }],
      closed_at: '2030-01-07T15:00:00Z',
    }

    it('summarises it; only an admin gets "Reabrir conta"', async () => {
      stub(info({ status: 'completed', can_close: false, closing: closed, can_reopen: false }))
      await mount()
      expect(screen.getByText('Conta fechada')).toBeTruthy()
      expect(screen.getAllByText('R$ 51,00')).toHaveLength(2) // the total and the cash line
      expect(screen.getByText('Dinheiro')).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Reabrir conta' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Fechar conta' })).toBeNull()
    })

    it('an admin reopens after confirming, and the dialog is told it is confirmed again', async () => {
      const calls = stub(info({ status: 'completed', can_close: false, closing: closed, can_reopen: true }), info())
      const onStatus = await mount()
      fireEvent.click(screen.getByRole('button', { name: 'Reabrir conta' }))
      expect(screen.getByText(/Isso fica registrado/)).toBeTruthy()
      expect(calls.some((c) => c.method === 'POST')).toBe(false) // nothing yet
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Sim, reabrir' }))
      })
      expect(calls.find((c) => c.method === 'POST')!.url).toMatch(/\/reabrir$/)
      await waitFor(() => expect(onStatus).toHaveBeenCalledWith('confirmed'))
    })

    it('read-only accounts get no buttons', async () => {
      stub(info({ status: 'completed', can_close: false, closing: closed, can_reopen: true }))
      await mount(vi.fn(), { readOnly: true })
      expect(screen.queryByRole('button', { name: 'Reabrir conta' })).toBeNull()
    })
  })

  it('a refund that never completed is shown to staff as an alert: return it manually', async () => {
    stub(info({ deposit: { cents: 2400, status: 'refund_failed', expires_at: 'x' }, can_close: false }))
    await mount()
    const line = screen.getByTestId('deposit-line')
    expect(line.getAttribute('role')).toBe('alert')
    expect(line.textContent).toMatch(/Estorno não concluído — confira no Asaas se ele aguarda sua autorização; se não houver pedido lá, devolva manualmente/)
  })

  it('a typo in a price is invalid and blocks closing; it never becomes zero', async () => {
    stub(info())
    await mount()
    fireEvent.click(screen.getByRole('button', { name: 'Fechar conta' }))
    const price = screen.getAllByLabelText('Preço (R$)')[0] as HTMLInputElement
    fireEvent.change(price, { target: { value: '8o,00' } })
    expect(price.getAttribute('aria-invalid')).toBe('true')
    expect((screen.getAllByRole('button', { name: 'Fechar conta' }).at(-1) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(price, { target: { value: '' } })
    expect(price.getAttribute('aria-invalid')).toBe('true') // an empty price is not "free" either
    expect((screen.getAllByRole('button', { name: 'Fechar conta' }).at(-1) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(price, { target: { value: '80,00' } })
    expect(price.getAttribute('aria-invalid')).toBe('false')
    // a bad discount or a bad payment amount blocks too
    fireEvent.change(screen.getByLabelText('Desconto (R$)'), { target: { value: 'dez' } })
    expect((screen.getAllByRole('button', { name: 'Fechar conta' }).at(-1) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Desconto (R$)'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('Valor (R$)'), { target: { value: '8x' } })
    expect((screen.getAllByRole('button', { name: 'Fechar conta' }).at(-1) as HTMLButtonElement).disabled).toBe(true)
  })

  it('an attendant sees the 20% cap and cannot close above it; an admin has none', async () => {
    stub(info({ discount_limit_pct: 20 }))
    await mount()
    fireEvent.click(screen.getByRole('button', { name: 'Fechar conta' }))
    expect(screen.getByText(/até 20% do total dos itens/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Desconto (R$)'), { target: { value: '16,01' } })
    expect((screen.getAllByRole('button', { name: 'Fechar conta' }).at(-1) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Desconto (R$)'), { target: { value: '16,00' } })
    expect((screen.getAllByRole('button', { name: 'Fechar conta' }).at(-1) as HTMLButtonElement).disabled).toBe(false)
    cleanup()
    stub(info({ discount_limit_pct: null }))
    await mount()
    fireEvent.click(screen.getByRole('button', { name: 'Fechar conta' }))
    fireEvent.change(screen.getByLabelText('Desconto (R$)'), { target: { value: '70,00' } })
    expect((screen.getAllByRole('button', { name: 'Fechar conta' }).at(-1) as HTMLButtonElement).disabled).toBe(false)
  })

  it('an appointment already marked completed by hand, with no closing, can be closed', async () => {
    stub(info({ status: 'completed', can_close: true }))
    await mount()
    expect(screen.getByRole('button', { name: 'Fechar conta' })).toBeTruthy()
  })

  it('when the reload fails AFTER closing, the section stays and shows the closed bill with a warning', async () => {
    let posted = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'POST') {
          posted = true
          return new Response(JSON.stringify({ closing: {} }))
        }
        if (posted) throw new Error('offline')
        return new Response(JSON.stringify(info()))
      }),
    )
    const onStatus = await mount()
    fireEvent.click(screen.getByRole('button', { name: 'Fechar conta' }))
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Fechar conta' }).at(-1)!)
    })
    await waitFor(() => expect(screen.getByText('Conta fechada')).toBeTruthy())
    expect(screen.getByRole('alert').textContent).toMatch(/não conseguiu atualizar/)
    expect(onStatus).toHaveBeenCalledWith('completed')
    expect(screen.queryByRole('button', { name: 'Fechar conta' })).toBeNull()
  })

  it('shows nothing when the information cannot be loaded (the dialog still works)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })))
    await mount()
    expect(screen.queryByRole('button', { name: 'Fechar conta' })).toBeNull()
  })

  describe('package session (migration 120)', () => {
    const pkg = { item_id: '22222222-2222-4222-8222-222222222222', package_name: '10 cortes', qty: 10, used: 2, remaining: 8, expires_at: null }

    it('using the session turns the service line into a marked R$ 0 line and sends the session', async () => {
      const calls = stub(info({ packages: [pkg] }))
      await mount()
      fireEvent.click(screen.getByRole('button', { name: 'Fechar conta' }))
      fireEvent.click(screen.getByTestId('use-package'))
      expect((screen.getAllByLabelText('Preço (R$)')[0] as HTMLInputElement).value).toBe('0,00')
      expect(screen.getByTestId('closing-total').textContent).toBe('R$ 0,00')
      fireEvent.click(screen.getAllByRole('button', { name: /^Fechar conta$/ }).at(-1)!)
      await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true))
      const post = calls.find((c) => c.method === 'POST')!.body as { items: Record<string, unknown>[]; package_item_ids: string[] }
      expect(post.package_item_ids).toEqual([pkg.item_id])
      expect(post.items[0]).toMatchObject({ cents: 0, package: true })
    })

    it('a service line the person edited is kept: turning the session off brings THEIR value back, not the catalog price', async () => {
      stub(info({ packages: [pkg] }))
      await mount()
      fireEvent.click(screen.getByRole('button', { name: 'Fechar conta' }))
      fireEvent.change(screen.getAllByLabelText('Preço (R$)')[0], { target: { value: '65,00' } })
      fireEvent.change(screen.getAllByLabelText('Nome do item')[0], { target: { value: 'Corte especial' } })
      fireEvent.click(screen.getByTestId('use-package'))
      expect((screen.getAllByLabelText('Preço (R$)')[0] as HTMLInputElement).value).toBe('0,00')
      fireEvent.click(screen.getByTestId('use-package'))
      expect((screen.getAllByLabelText('Preço (R$)')[0] as HTMLInputElement).value).toBe('65,00')
      expect((screen.getAllByLabelText('Nome do item')[0] as HTMLInputElement).value).toBe('Corte especial')
    })

    it('a PAID deposit hides the session and says why', async () => {
      stub(info({ packages: [pkg], deposit: { cents: 1000, status: 'paid', expires_at: 'x' } }))
      await mount()
      fireEvent.click(screen.getByRole('button', { name: 'Fechar conta' }))
      expect(screen.queryByTestId('use-package')).toBeNull()
      expect(screen.getByTestId('package-blocked').textContent).toBe('Sinal já pago neste atendimento — a sessão do pacote não pode ser usada aqui')
    })
  })
})
