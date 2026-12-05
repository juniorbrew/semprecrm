// Pure money formatting, safe for the browser (no node imports).

/** "R$ 1.234,56" without Intl (pt-BR texts built on the server and in the closing screen). */
export function brl(cents: number): string {
  const sign = cents < 0 ? '-' : ''
  const abs = Math.abs(Math.round(cents))
  const reais = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')
  return `${sign}R$ ${reais},${String(abs % 100).padStart(2, '0')}`
}
