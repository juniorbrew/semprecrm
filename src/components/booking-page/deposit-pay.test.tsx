// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

import { CpfStep, maskCpf, PixPay, type PixDeposit } from './deposit-pay'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('maskCpf', () => {
  it('formats while typing and keeps only 11 digits', () => {
    expect(maskCpf('5')).toBe('5')
    expect(maskCpf('5299')).toBe('529.9')
    expect(maskCpf('5299822')).toBe('529.982.2')
    expect(maskCpf('52998224725')).toBe('529.982.247-25')
    expect(maskCpf('529.982.247-25999')).toBe('529.982.247-25')
    expect(maskCpf('abc')).toBe('')
  })
})

describe('CpfStep', () => {
  const setup = (over: Partial<Parameters<typeof CpfStep>[0]> = {}) => {
    const onSubmit = vi.fn()
    render(<CpfStep summary="Corte — segunda" cents={2400} holdMinutes={30} busy={false} error={null} onSubmit={onSubmit} {...over} />)
    return onSubmit
  }

  it('says how much and for how long the time is held', () => {
    setup()
    expect(screen.getByRole('heading', { name: /Sinal de R\$\s24,00 para confirmar/ })).toBeTruthy()
    expect(screen.getByText(/reservado por 30 minutos/)).toBeTruthy()
  })

  it('explains why the CPF is asked and that it is not kept', () => {
    setup()
    expect(screen.getByText(/não fica guardado aqui/)).toBeTruthy()
  })

  it('does not submit until the CPF has 11 digits, then sends only the digits', () => {
    const onSubmit = setup()
    const input = screen.getByLabelText('Seu CPF') as HTMLInputElement
    const button = screen.getByRole('button', { name: /Gerar o Pix/ }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    fireEvent.change(input, { target: { value: '5299822472' } })
    expect(button.disabled).toBe(true)
    fireEvent.change(input, { target: { value: '52998224725' } })
    expect(input.value).toBe('529.982.247-25')
    expect(button.disabled).toBe(false)
    fireEvent.click(button)
    expect(onSubmit).toHaveBeenCalledWith('52998224725')
  })

  it('shows an error to the screen reader and blocks a second tap while busy', () => {
    const onSubmit = setup({ busy: true, error: 'O CPF informado não foi aceito.' })
    expect(screen.getByRole('alert').textContent).toMatch(/não foi aceito/)
    fireEvent.change(screen.getByLabelText('Seu CPF'), { target: { value: '52998224725' } })
    expect((screen.getByRole('button', { name: /Gerar o Pix/ }) as HTMLButtonElement).disabled).toBe(true)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('the CPF field is numeric, not autofilled, and never a password-like secret on screen', () => {
    setup()
    const input = screen.getByLabelText('Seu CPF') as HTMLInputElement
    expect(input.inputMode).toBe('numeric')
    expect(input.autocomplete).toBe('off')
    expect(input.getAttribute('aria-describedby')).toBeTruthy()
  })
})

describe('PixPay', () => {
  const pending = (over: Partial<PixDeposit> = {}): PixDeposit => ({
    status: 'pending',
    cents: 2400,
    expires_at: new Date(Date.now() + 25 * 60_000).toISOString(),
    pix_payload: '00020126580014br.gov.bcb.pix0136abc',
    pix_qr: 'QUJD',
    ...over,
  })

  const stubFetch = (...answers: { status?: number; body: unknown }[]) => {
    const f = vi.fn<(url: string) => Promise<Response>>(async () => {
      const a = answers.length > 1 ? answers.shift()! : answers[0]
      return new Response(JSON.stringify(a.body), { status: a.status ?? 200 })
    })
    vi.stubGlobal('fetch', f)
    return f
  }

  const mount = (initial: PixDeposit | null, fns = { onPaid: vi.fn(), onGone: vi.fn() }) => {
    render(<PixPay slug="barbearia" appointmentId="11111111-1111-4111-8111-111111111111" initial={initial} {...fns} />)
    return fns
  }

  it('shows the QR, the copy-and-paste code, the time left and a status line', () => {
    vi.useFakeTimers()
    stubFetch({ body: pending() })
    mount(pending())
    expect(screen.getByRole('heading', { name: /Pague o sinal de R\$\s24,00 por Pix/ })).toBeTruthy()
    const img = screen.getByAltText('QR Code do Pix') as HTMLImageElement
    expect(img.src).toBe('data:image/png;base64,QUJD')
    expect((screen.getByLabelText('Pix copia e cola') as HTMLTextAreaElement).value).toContain('br.gov.bcb.pix')
    expect(screen.getByText(/Tempo para pagar/)).toBeTruthy()
    expect(screen.getByRole('status').textContent).toMatch(/Aguardando o pagamento/)
  })

  it('does not put a QR that is not base64 into the page', () => {
    vi.useFakeTimers()
    stubFetch({ body: pending() })
    mount(pending({ pix_qr: '"><script>x</script>' }))
    expect(screen.queryByAltText('QR Code do Pix')).toBeNull()
  })

  it('copies the code on tap and says so', async () => {
    vi.useFakeTimers()
    stubFetch({ body: pending() })
    const writeText = vi.fn(async () => undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    mount(pending())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Copiar código/ }))
    })
    expect(writeText).toHaveBeenCalledWith('00020126580014br.gov.bcb.pix0136abc')
    expect(screen.getByRole('button', { name: /Código copiado/ })).toBeTruthy()
  })

  it('counts down every second', async () => {
    vi.useFakeTimers()
    stubFetch({ body: pending() })
    mount(pending({ expires_at: new Date(Date.now() + 90_000).toISOString() }))
    expect(screen.getByText('1:30')).toBeTruthy()
    await act(async () => {
      vi.advanceTimersByTime(2000)
    })
    expect(screen.getByText('1:28')).toBeTruthy()
  })

  it('flips to done by itself when the server says it was paid (polls every few seconds)', async () => {
    vi.useFakeTimers()
    const f = stubFetch({ body: { ...pending(), appointment: 'scheduled' } }, { body: { ...pending({ pix_payload: null, pix_qr: null }), status: 'paid', appointment: 'confirmed' } })
    const fns = mount(pending())
    await act(async () => {
      vi.advanceTimersByTime(3100)
    })
    expect(fns.onPaid).not.toHaveBeenCalled()
    await act(async () => {
      vi.advanceTimersByTime(4100)
    })
    expect(fns.onPaid).toHaveBeenCalledTimes(1)
    expect(fns.onPaid.mock.calls[0][0]).toMatchObject({ status: 'paid', cents: 2400 })
    expect(f.mock.calls[0][0]).toBe('/api/agendar/barbearia/sinal/11111111-1111-4111-8111-111111111111')
    // Stops asking after it is paid.
    const calls = f.mock.calls.length
    await act(async () => {
      vi.advanceTimersByTime(20_000)
    })
    expect(f.mock.calls.length).toBe(calls)
  })

  it('tells the page when the hold ran out (the appointment is gone or the deposit expired)', async () => {
    vi.useFakeTimers()
    stubFetch({ status: 404, body: { error: 'Agendamento não encontrado.' } })
    const fns = mount(pending())
    await act(async () => {
      vi.advanceTimersByTime(3100)
    })
    expect(fns.onGone).toHaveBeenCalledTimes(1)

    cleanup()
    stubFetch({ body: { ...pending({ pix_payload: null, pix_qr: null }), status: 'expired', appointment: 'cancelled' } })
    const second = mount(pending())
    await act(async () => {
      vi.advanceTimersByTime(3100)
    })
    expect(second.onGone).toHaveBeenCalledTimes(1)
  })

  it('keeps trying through a lost connection and says so', async () => {
    vi.useFakeTimers()
    const f = vi.fn(async () => {
      throw new Error('offline')
    })
    vi.stubGlobal('fetch', f)
    const fns = mount(pending())
    await act(async () => {
      vi.advanceTimersByTime(3100)
    })
    expect(screen.getByRole('status').textContent).toMatch(/Sem conexão/)
    await act(async () => {
      vi.advanceTimersByTime(4100)
    })
    expect(f.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(fns.onGone).not.toHaveBeenCalled()
  })

  it('coming back from "Meus horários" (no initial data) loads the Pix first', async () => {
    vi.useFakeTimers()
    stubFetch({ body: { ...pending(), appointment: 'scheduled' } })
    mount(null)
    expect(screen.getByText(/Carregando o Pix/)).toBeTruthy()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(screen.getByAltText('QR Code do Pix')).toBeTruthy()
  })
})

beforeEach(() => {
  // the polling helpers use document visibility; jsdom reports "visible"
})
