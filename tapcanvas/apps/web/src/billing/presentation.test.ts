import { describe, expect, it } from 'vitest'
import { orderPayable, type Product } from './billingApi'
import {
  formatCountdown,
  groupProducts,
  orderRemainingMs,
  productBenefitLines,
  productPeriodLabel,
} from './presentation'

const pack: Product = {
  id: 'p1', sku: 'pack_basic', version: 1, name: '基础积分包', kind: 'PACK',
  priceFen: 1000, baseCredits: 1000, bonusCredits: 100, validDays: 365, terms: '',
}
const member: Product = {
  id: 'm1', sku: 'member_monthly', version: 1, name: '月度会员', kind: 'MEMBER',
  priceFen: 2900, baseCredits: 0, bonusCredits: 0, terms: '',
  benefits: { billingCycle: 'monthly', durationDays: 30, monthlyCredits: 1200, dailyGiftCredits: 10, concurrencyLimit: 2, capacityLabel: '标准' },
}

describe('billing presentation', () => {
  it('groups packs and members separately', () => {
    expect(groupProducts([pack, member])).toEqual({ packs: [pack], members: [member] })
  })

  it('describes pack and member benefits from the product snapshot', () => {
    expect(productPeriodLabel(pack)).toBe('有效期 365 天')
    expect(productBenefitLines(pack)).toEqual(['1000 基础积分', '赠 100 积分'])
    expect(productPeriodLabel(member)).toBe('月会员 · 30 天')
    expect(productBenefitLines(member)).toEqual(['每期 1200 积分', '每日赠 10 积分', '并发 2', '标准'])
  })

  it('formats remaining payment time from server clock', () => {
    const remaining = orderRemainingMs({ expiresAt: '2026-12-28T10:15:00.000Z', serverTime: '2026-12-28T10:00:00.000Z' })
    expect(remaining).toBe(15 * 60 * 1000)
    expect(formatCountdown(remaining)).toBe('15:00')
    expect(formatCountdown(59000)).toBe('00:59')
    expect(formatCountdown(0)).toBe('00:00')
  })

  it('only treats unpaid non-expired orders as payable', () => {
    const base = {
      id: 'o1', orderNo: 'S1', name: '基础积分包', amountFen: 1000, baseCredits: 1000, bonusCredits: 0,
      fulfillmentState: 'NONE', refundState: 'NONE', expiresAt: '', serverTime: '', actions: [],
    }
    expect(orderPayable({ ...base, payState: 'PENDING' })).toBe(true)
    expect(orderPayable({ ...base, payState: 'PAYING' })).toBe(true)
    expect(orderPayable({ ...base, payState: 'PAID' })).toBe(false)
    expect(orderPayable({ ...base, payState: 'EXPIRED' })).toBe(false)
    expect(orderPayable({ ...base, payState: 'PENDING', refundState: 'REQUESTED' })).toBe(false)
  })
})
