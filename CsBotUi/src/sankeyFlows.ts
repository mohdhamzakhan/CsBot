import type { FillRow } from './FillsTable'
import type { ProtSeg } from './protectionLayer'
import type { SLink, SNode } from './sankey'

export const SK = { green: '#26a69a', red: '#ef5350', amber: '#f5a623', blue: '#4a90e2', grey: '#8793ab' }

/**
 * Where the profit and loss came from, in money. Only orders that CLOSE or reduce a position earn or lose anything; every order pays a fee.
 *   winning closes (gross profit) -> losing closes (absorbed) + fees + kept profit      (when the gains cover them)
 *   winning closes + capital drawn -> losing closes + fees                              (when they do not: the shortfall is paid from capital)
 * The fees node carries the split between opening and closing orders as a small extra line (kept out of the diagram so it stays readable on a phone).
 * Gross figures are before the order's own fee; fees are shown separately, so kept profit = wins - losses - fees.
 */
export function moneyFlows(rows: FillRow[]) {
    let wins = 0, losses = 0, feeOpen = 0, feeClose = 0
    for (const r of rows) {
        if (r.closes) { if (r.gross > 0) wins += r.gross; else losses += -r.gross; feeClose += r.fee } else feeOpen += r.fee
    }
    const fees = feeOpen + feeClose, net = wins - losses - fees
    const nodes: SNode[] = [
        { id: 'wins', label: 'Wins', col: 0, color: SK.green, sub: 'winning closes' },
        { id: 'cap', label: 'Capital', col: 0, color: SK.grey, sub: 'covers the shortfall' },
        { id: 'loss', label: 'Losses', col: 1, color: SK.red, sub: 'losing closes' },
        { id: 'fees', label: 'Fees', col: 1, color: SK.amber, sub: 'all orders' },
        { id: 'net', label: 'Kept', col: 1, color: SK.blue, sub: 'profit kept' },
    ]
    const links: SLink[] = []
    const sinks: [string, number][] = [['loss', losses], ['fees', fees], ...(net > 0 ? [['net', net] as [string, number]] : [])]
    const sinkTotal = sinks.reduce((a, [, v]) => a + v, 0)
    const sources: [string, number][] = [['wins', wins], ...(net < 0 ? [['cap', -net] as [string, number]] : [])]
    const srcTotal = sources.reduce((a, [, v]) => a + v, 0)
    const color = (id: string) => nodes.find(n => n.id === id)!.color
    for (const [s, sv] of sources) for (const [t, tv] of sinks) if (sinkTotal > 0 && srcTotal > 0) links.push({ source: s, target: t, value: sv * tv / sinkTotal, color: color(t) })   // each source feeds every sink in proportion; the ribbon takes the colour of where it ends
    return { nodes, links, totals: { wins, losses, fees, feeOpen, feeClose, net } }
}

/** How the strategy's own trades ended, as counts: trades -> how they ended -> profit or loss. Open trades are left out. */
export function tradeFlows(segs: ProtSeg[]) {
    const closed = segs.filter(g => g.t1 > 0 && g.exit)
    const kinds: [string, string, string][] = [['take', 'Take profit', SK.green], ['trail', 'Trail stop', SK.amber], ['stop', 'Stop loss', SK.red], ['signal', 'Strategy', SK.blue]]
    const nodes: SNode[] = [{ id: 'all', label: 'Trades', col: 0, color: SK.grey, sub: 'closed' }, ...kinds.map(([id, label, color]) => ({ id, label, col: 1, color })),
    { id: 'win', label: 'Profit', col: 2, color: SK.green }, { id: 'lose', label: 'Loss', col: 2, color: SK.red }]
    const links: SLink[] = []
    const count: Record<string, { win: number; lose: number }> = {}
    for (const g of closed) {
        const c = (count[g.exit] ??= { win: 0, lose: 0 })
        if (g.dir * (g.exitPrice - g.entry) > 0) c.win++; else c.lose++
    }
    for (const [id] of kinds) { const c = count[id]; if (!c) continue; links.push({ source: 'all', target: id, value: c.win + c.lose }, { source: id, target: 'win', value: c.win, color: SK.green }, { source: id, target: 'lose', value: c.lose, color: SK.red }) }
    return { nodes, links, total: closed.length, counts: count }
}