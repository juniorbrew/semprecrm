import { describe, expect, it } from 'vitest'

import { checkSale, packageLine, packageStatusLabel, sessionLine } from './ui'

const t = (k: string) => k

describe('checkSale', () => {
  it('is fine when the payments add up to the price', () => {
    expect(checkSale(30000, [10000, 20000], t)).toBeNull()
  })
  it('says what is missing or over, and refuses a field that is not money', () => {
    expect(checkSale(30000, [10000], t)).toBe('Still to split: R$ 200,00')
    expect(checkSale(30000, [30001], t)).toBe('Over the total by: R$ 0,01')
    expect(checkSale(30000, [null, 30000], t)).toBe('Fix the amounts marked in red.')
    expect(checkSale(30000, [0, 30000], t)).toBe('Fix the amounts marked in red.')
    expect(checkSale(30000, [], t)).toBe('Fix the amounts marked in red.')
  })
})

describe('lines', () => {
  it('shows what is left of a session item', () => {
    expect(sessionLine('Corte', 10, 3, t)).toBe('Corte: 7 of 10 left')
  })
  it('the appointment line counts THIS session (used + 1) and the validity date', () => {
    expect(packageLine({ package_name: '10 cortes', qty: 10, used: 2 }, 'Corte', '15/03', t)).toBe('Package: 10 cortes, Corte 3 of 10, valid until 15/03')
    expect(packageLine({ package_name: '10 cortes', qty: 10, used: 2 }, 'Corte', null, t)).toBe('Package: 10 cortes, Corte 3 of 10')
  })
  it('names every state', () => {
    expect((['active', 'pending', 'expired', 'exhausted', 'cancelled'] as const).map((s) => packageStatusLabel(s, t))).toEqual([
      'Active',
      'Waiting for payment',
      'Expired',
      'Used up',
      'Cancelled',
    ])
  })
})
