import { useMemo, useState } from 'react'
import { layoutSankey } from './sankey'
import type { SLink, SNode } from './sankey'
import { moneyFlows, tradeFlows } from './sankeyFlows'
import type { FillRow } from './FillsTable'
import type { ProtSeg } from './protectionLayer'

const fmtMoney = (x: number) => x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** The drawing only: nodes and ribbons for a set of flows. */
export function SankeyChart({ nodes, links, fmt, width = 360, height = 250, text = '#d7dde8', halo = '#0b0e14' }: {
    nodes: SNode[]; links: SLink[]; fmt: (v: number) => string; width?: number; height?: number; text?: string; halo?: string
}) {
    const padX = 4, padY = 6, labelRoom = 0
    const perCol = Math.max(...Object.values(nodes.reduce((a, n) => { a[n.col] = (a[n.col] ?? 0) + 1; return a }, {} as Record<number, number>)), 0)
    const compactLabels = perCol > 6                                        // many nodes in a column: one-line labels with a fixed gap so they never overlap
    const g = useMemo(() => layoutSankey(nodes, links, width - 2 * padX - labelRoom, height - 2 * padY, { nodeWidth: 10, gap: compactLabels ? 15 : 16 }), [nodes, links, width, height, compactLabels])
    if (g.nodes.length === 0) return null
    const last = Math.max(...g.nodes.map(n => n.col))
    return (
        <svg viewBox={`0 0 ${width} ${height}`} width="100%" role="img" aria-label="Sankey diagram" style={{ display: 'block', maxWidth: width * 1.6 }}>
            <g transform={`translate(${padX},${padY})`}>
                {g.links.map((l, i) => <path key={i} d={l.d} fill="none" stroke={l.color} strokeOpacity={0.35} strokeWidth={Math.max(1, l.w)}><title>{`${g.nodes.find(n => n.id === l.source)?.label} \u2192 ${g.nodes.find(n => n.id === l.target)?.label}: ${fmt(l.value)}`}</title></path>)}
                {g.nodes.map(n => {
                    const mid = n.col > 0 && n.col < last
                    const right = (n.col === last && last > 0) || (compactLabels && mid)     // the last column's labels sit to the left of the node, the others to the right (middle ones go left too when the diagram is crowded)
                    const tx = right ? n.x - 5 : n.x + 15, cy = n.y + n.h / 2
                    if (compactLabels && n.h < 40) return (                       // one line: label (and small extra) then the value
                        <g key={n.id}>
                            <rect x={n.x} y={n.y} width={10} height={Math.max(1.5, n.h)} fill={n.color} rx={2} />
                            <text x={tx} y={cy + 4} textAnchor={right ? 'end' : 'start'} fontSize={11} fill={text} stroke={halo} strokeWidth={3} paintOrder="stroke" fontFamily="system-ui, sans-serif">{n.label}{n.sub ? ` \u00b7 ${n.sub}` : ''} <tspan fontWeight={600} fill={n.color}>{fmt(n.value)}</tspan></text>
                        </g>)
                    return (
                        <g key={n.id}>
                            <rect x={n.x} y={n.y} width={10} height={Math.max(1, n.h)} fill={n.color} rx={2} />
                            <text x={tx} y={cy - (n.sub ? 9 : 2)} textAnchor={right ? 'end' : 'start'} fontSize={11} fill={text} stroke={halo} strokeWidth={3} paintOrder="stroke" fontFamily="system-ui, sans-serif">{n.label}</text>
                            <text x={tx} y={cy + (n.sub ? 4 : 11)} textAnchor={right ? 'end' : 'start'} fontSize={11} fontWeight={600} fill={n.color} stroke={halo} strokeWidth={3} paintOrder="stroke" fontFamily="system-ui, sans-serif">{fmt(n.value)}</text>
                            {n.sub && <text x={tx} y={cy + 17} textAnchor={right ? 'end' : 'start'} fontSize={10} fill={text} fillOpacity={0.75} stroke={halo} strokeWidth={3} paintOrder="stroke" fontFamily="system-ui, sans-serif">{n.sub}</text>}
                        </g>)
                })}
            </g>
        </svg>
    )
}

/** Two views for analysing results: where the money came from (your orders), and how the strategy's own trades ended. */
export default function SankeyPanel({ rows, segments, quote }: { rows?: FillRow[]; segments?: ProtSeg[]; quote?: string }) {
    const [view, setView] = useState<'money' | 'trades'>('money')
    const money = useMemo(() => moneyFlows(rows ?? []), [rows])
    const trades = useMemo(() => tradeFlows(segments ?? []), [segments])
    const unit = quote ? ` ${quote}` : ''
    const btn = (id: 'money' | 'trades', label: string) => (
        <button key={id} className="ghost" style={{ minHeight: 32, padding: '4px 12px', borderColor: view === id ? 'var(--accent, #4a90e2)' : undefined }} onClick={() => setView(id)}>{label}</button>)
    const t = money.totals
    return (
        <div className="sankey">
            <div style={{ display: 'flex', gap: 6, margin: '6px 0 8px' }}>{btn('money', 'Where the money went')}{btn('trades', 'How trades ended')}</div>
            {view === 'money' ? (
                (rows?.length ?? 0) === 0 ? <div className="note">No orders yet.</div> : (<>
                    <SankeyChart nodes={money.nodes} links={money.links} fmt={v => fmtMoney(v) + unit} />
                    <div className="note" style={{ fontSize: 12, lineHeight: 1.5 }}>
                        Wins {fmtMoney(t.wins)} &minus; losses {fmtMoney(t.losses)} &minus; fees {fmtMoney(t.fees)} = <b>{t.net >= 0 ? '+' : '\u2212'}{fmtMoney(Math.abs(t.net))}{unit}</b> realised.
                        Each ribbon is that share of the winnings. Profit is counted when an order closes or reduces a position; the opening orders only cost their fee.
                    </div></>)
            ) : (
                trades.total === 0 ? <div className="note">No closed trades to show yet.</div> : (<>
                    <SankeyChart nodes={trades.nodes} links={trades.links} fmt={v => String(Math.round(v))} />
                    <div className="note" style={{ fontSize: 12, lineHeight: 1.5 }}>
                        The last {trades.total} closed trades <b>as the strategy computes them</b> (its own bookkeeping, including history it replayed at start-up), not necessarily trades your account took. The widths are counts.
                    </div></>)
            )}
        </div>
    )
}
