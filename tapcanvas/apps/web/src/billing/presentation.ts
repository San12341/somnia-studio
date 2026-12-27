import type { BillingOrder, Product, ProductKind } from './billingApi'

const CYCLE_LABEL: Record<string, string> = { monthly: '月', quarterly: '季', annual: '年' }

export function productKind(p: Product): ProductKind {
  return p.kind === 'MEMBER' ? 'MEMBER' : 'PACK'
}

export function formatPriceFen(fen: number): string {
  return `¥${(fen / 100).toFixed(2)}`
}

export function cycleLabel(cycle?: string): string {
  return cycle ? CYCLE_LABEL[cycle] || cycle : ''
}

export function productPeriodLabel(p: Product): string {
  if (productKind(p) === 'MEMBER') {
    const cycle = cycleLabel(p.benefits?.billingCycle)
    const days = p.benefits?.durationDays ?? p.validDays
    return `${cycle ? `${cycle}会员` : '周期会员'}${days ? ` · ${days} 天` : ''}`
  }
  return p.validDays ? `有效期 ${p.validDays} 天` : '永久有效'
}

export function productBenefitLines(p: Product): string[] {
  if (productKind(p) === 'MEMBER') {
    const b = p.benefits || {}
    return [
      b.monthlyCredits ? `每期 ${b.monthlyCredits} 积分` : '',
      b.dailyGiftCredits ? `每日赠 ${b.dailyGiftCredits} 积分` : '',
      b.concurrencyLimit ? `并发 ${b.concurrencyLimit}` : '',
      b.capacityLabel || '',
    ].filter(Boolean)
  }
  return [
    `${p.baseCredits} 基础积分`,
    p.bonusCredits ? `赠 ${p.bonusCredits} 积分` : '',
  ].filter(Boolean)
}

export function groupProducts(products: readonly Product[]): { packs: Product[]; members: Product[] } {
  return {
    packs: products.filter(p => productKind(p) === 'PACK'),
    members: products.filter(p => productKind(p) === 'MEMBER'),
  }
}

/** 以服务端时钟为准，计算订单在快照时刻的剩余支付时间。 */
export function orderRemainingMs(order: Pick<BillingOrder, 'expiresAt' | 'serverTime'>): number {
  const expires = Date.parse(order.expiresAt)
  const server = Date.parse(order.serverTime)
  if (!Number.isFinite(expires) || !Number.isFinite(server)) return 0
  return Math.max(0, expires - server)
}

export function formatCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}
