import { call } from './api'

/** One futures coin from the all-pairs ticker. Turnover and open interest are in USDT; funding is a fraction per funding interval (0.0001 = 0.01%). */
export type CoinRow = { symbol: string; coin: string; last: number; changePct: number; turnover: number; oiValue: number; funding: number | null; nextFunding: number | null }
/** Recent taker buys / sells (USDT) and the order book within +-0.5% of the mid price, for one of the busiest coins. */
export type CoinFlow = { symbol: string; takerBuy: number; takerSell: number; trades: number; windowSec: number; bidDepth: number; askDepth: number; mid: number; error: string | null }
export type FlowSnapshot = { updatedAt: number; detailAt: number; detailPending: boolean; error: string | null; coins: CoinRow[]; detail: CoinFlow[] }

export const flowApi = { get: () => call<FlowSnapshot>('/api/flow') }
