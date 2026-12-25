import type { SLink, SNode } from './sankey'
import { SK } from './sankeyFlows'
import type { CoinFlow, CoinRow } from './flowApi'

/** 8,970,000,000 -> "8.97B", 45,600,000 -> "45.6M". */
export const compact = (x: number) => {
    const a = Math.abs(x)
    if (a >= 1e9) return (x / 1e9).toFixed(a >= 1e10 ? 1 : 2) + 'B'
    if (a >= 1e6) return (x / 1e6).toFixed(a >= 1e8 ? 0 : 1) + 'M'
    if (a >= 1e3) return (x / 1e3).toFixed(a >= 1e5 ? 0 : 1) + 'K'
    return x.toFixed(a >= 100 ? 0 : 2)
}
export const pct = (x: number, d = 1) => (x > 0 ? '+' : x < 0 ? '\u2212' : '') + Math.abs(x).toFixed(d) + '%'

/**
 * Where the money is trading (24h turnover). All futures turnover splits into coins that are RISING and coins that are FALLING over 24h, then into the biggest coins.
 * The coins beyond the top `top` are grouped as "Other rising" / "Other falling". Ribbon width = turnover in USDT.
 */
export function moneyByCoin(coins: CoinRow[], top = 10) {
    const sorted = [...coins].filter(c => c.turnover > 0).sort((a, b) => b.turnover - a.turnover)
    const main = sorted.slice(0, top), rest = sorted.slice(top)
    const up = (c: CoinRow) => c.changePct >= 0
    const sum = (l: CoinRow[]) => l.reduce((a, c) => a + c.turnover, 0)
    const nodes: SNode[] = [
        { id: 'all', label: 'Turnover', col: 0, color: SK.grey, sub: 'last 24 hours' },
        { id: 'up', label: 'Rising', col: 1, color: SK.green, sub: 'up 24h' },
        { id: 'down', label: 'Falling', col: 1, color: SK.red, sub: 'down 24h' },
    ]
    const links: SLink[] = [
        { source: 'all', target: 'up', value: sum(sorted.filter(up)), color: SK.green },
        { source: 'all', target: 'down', value: sum(sorted.filter(c => !up(c))), color: SK.red },
    ]
    const ru = rest.filter(up), rd = rest.filter(c => !up(c))
    const group = (isUp: boolean, others: CoinRow[]) => {                         // rising coins sit above falling ones, matching the two middle nodes, so ribbons cross as little as possible
        for (const c of main.filter(c => up(c) === isUp)) {
            nodes.push({ id: 'c:' + c.coin, label: c.coin, sub: pct(c.changePct), col: 2, color: isUp ? SK.green : SK.red })
            links.push({ source: isUp ? 'up' : 'down', target: 'c:' + c.coin, value: c.turnover, color: isUp ? SK.green : SK.red })
        }
        if (others.length) { const id = isUp ? 'oth-up' : 'oth-down'; nodes.push({ id, label: isUp ? 'Other \u2191' : 'Other \u2193', sub: `${others.length} coins`, col: 2, color: isUp ? SK.green : SK.red }); links.push({ source: isUp ? 'up' : 'down', target: id, value: sum(others), color: isUp ? SK.green : SK.red }) }
    }
    group(true, ru); group(false, rd)
    const total = sum(sorted), rising = sum(sorted.filter(up))
    return { nodes, links, total, risingShare: total > 0 ? rising / total : 0, coinsShown: main.length, coinsTotal: sorted.length }
}

/** Taker flow per minute over the coin's recent-trades window, so coins are comparable even though busy coins have a shorter window. */
export const perMinute = (f: CoinFlow) => {
    const minutes = Math.max(f.windowSec, 1) / 60
    return { buy: f.takerBuy / minutes, sell: f.takerSell / minutes }
}

/**
 * Who is pushing, coin by coin. Left: all TAKER BUYS (buyers lifting offers) and all TAKER SELLS (sellers hitting bids); right: each coin, with a ribbon from each side
 * sized by its USDT per minute. A coin's colour shows which side is stronger (more than 10% apart), otherwise grey.
 */
export function buyersSellers(detail: CoinFlow[], top = 12) {
    const rows = detail.filter(f => f.trades > 1 && f.windowSec > 0 && f.takerBuy + f.takerSell > 0)
        .map(f => ({ f, ...perMinute(f) })).sort((a, b) => (b.buy + b.sell) - (a.buy + a.sell)).slice(0, top)
    const buyTotal = rows.reduce((a, r) => a + r.buy, 0), sellTotal = rows.reduce((a, r) => a + r.sell, 0)
    const nodes: SNode[] = [
        { id: 'buy', label: 'Buyers', col: 0, color: SK.green, sub: 'taker buys' },
        { id: 'sell', label: 'Sellers', col: 0, color: SK.red, sub: 'taker sells' },
        { id: 'v-buy', label: 'Buy side', col: 2, color: SK.green, sub: 'buyers ahead' },
        { id: 'v-even', label: 'Even', col: 2, color: SK.grey, sub: 'balanced' },
        { id: 'v-sell', label: 'Sell side', col: 2, color: SK.red, sub: 'sellers ahead' },
    ]
    const links: SLink[] = []
    for (const r of rows) {
        const coin = r.f.symbol.replace(/USDT$/, ''), net = (r.buy - r.sell) / (r.buy + r.sell)
        const verdict = net > 0.1 ? 'v-buy' : net < -0.1 ? 'v-sell' : 'v-even', vcolor = net > 0.1 ? SK.green : net < -0.1 ? SK.red : SK.grey
        nodes.push({ id: 'c:' + coin, label: coin, col: 1, color: vcolor, sub: `${Math.round(100 * r.buy / (r.buy + r.sell))}% buy` })
        links.push({ source: 'buy', target: 'c:' + coin, value: r.buy, color: SK.green }, { source: 'sell', target: 'c:' + coin, value: r.sell, color: SK.red }, { source: 'c:' + coin, target: verdict, value: r.buy + r.sell, color: vcolor })
    }
    return { nodes, links, buyTotal, sellTotal, coins: rows.length }
}

export type Pressure = {
    coin: string; symbol: string; last: number; changePct: number; turnover: number; oiValue: number; funding: number | null
    takerPct: number | null      // share of taker volume that was buying, 0..100
    bookPct: number | null       // share of resting depth that is bids (buyers waiting), 0..100
    windowSec: number
    push: 'buyers' | 'sellers' | 'balanced' | null
    wait: 'buyers' | 'sellers' | 'balanced' | null
    fundingText: string
}
const side = (p: number | null): Pressure['push'] => (p == null ? null : p > 57.5 ? 'buyers' : p < 42.5 ? 'sellers' : 'balanced')    // more than 15% apart

/** One row per coin, the busiest first; coins with detail carry the taker and book readings. */
export function ranking(coins: CoinRow[], detail: CoinFlow[]): Pressure[] {
    const d = new Map(detail.map(x => [x.symbol, x]))
    return [...coins].sort((a, b) => b.turnover - a.turnover).map(c => {
        const f = d.get(c.symbol)
        const tk = f && f.takerBuy + f.takerSell > 0 ? 100 * f.takerBuy / (f.takerBuy + f.takerSell) : null
        const bk = f && f.bidDepth + f.askDepth > 0 ? 100 * f.bidDepth / (f.bidDepth + f.askDepth) : null
        const fr = c.funding == null ? null : c.funding
        return {
            coin: c.coin, symbol: c.symbol, last: c.last, changePct: c.changePct, turnover: c.turnover, oiValue: c.oiValue, funding: fr,
            takerPct: tk, bookPct: bk, windowSec: f?.windowSec ?? 0, push: side(tk), wait: side(bk),
            fundingText: fr == null ? 'n/a' : Math.abs(fr) < 0.00005 ? 'neutral' : fr > 0 ? 'longs pay shorts' : 'shorts pay longs',
        }
    })
}