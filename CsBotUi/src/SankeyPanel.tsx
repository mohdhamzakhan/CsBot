import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { layoutSankey } from './sankey'
import type { SLink, SNode } from './sankey'
import { moneyFlows, tradeFlows } from './sankeyFlows'
import type { FillRow } from './FillsTable'
import type { ProtSeg } from './protectionLayer'

const fmtMoney = (x: number) => x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

// ---------- colour helpers ----------
const rgb = (hex: string) => { const n = parseInt(hex.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255] }
const lum = (hex: string) => { const [r, g, b] = rgb(hex); return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 }
const shade = (hex: string, amt: number) => { const [r, g, b] = rgb(hex).map(v => Math.round(Math.max(0, Math.min(255, v + (amt < 0 ? v * amt : (255 - v) * amt))))); return `#${[r, g, b].map(v => v.toString(16).padStart(2, '0')).join('')}` }
/** Text colour that reads on a solid block of this colour. */
const textOn = (hex: string) => (lum(hex) > 0.62 ? '#1b1f2a' : '#ffffff')
/** Is the page behind this element light? Looks at the nearest ancestor with a solid background. */
function isLightBackground(el: Element | null): boolean {
    try {
        for (let e: Element | null = el; e; e = e.parentElement) {
            const m = window.getComputedStyle(e).backgroundColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/)
            if (m && (m[4] === undefined || +m[4] > 0.5)) return (0.2126 * +m[1] + 0.7152 * +m[2] + 0.0722 * +m[3]) / 255 > 0.6
        }
    } catch { /* colour unknown: assume a dark page */ }
    return false
}
const clip = (s: string, max: number) => (s.length <= max ? s : s.slice(0, Math.max(1, max - 1)) + '\u2026')

const HEAD = 22        // room for the column headings

/**
 * A data pipeline drawn as a Sankey: solid blocks with their labels INSIDE (nothing sits on the ribbons, so it reads on any page colour),
 * column headings for the stages, pipe-like ribbons with a highlight, and dots that flow through them (switch off with animate = false;
 * they are also off when the device asks for reduced motion). Ribbon widths are exact; blocks have a minimum height so a label fits.
 */
export function SankeyChart({ nodes, links, fmt, columns, width = 360, height = 260, nodeWidth = 74, animate = true, theme }: {
    nodes: SNode[]; links: SLink[]; fmt: (v: number) => string; columns?: string[]; width?: number; height?: number; nodeWidth?: number; animate?: boolean; theme?: 'light' | 'dark'   // theme: leave out to follow the page colour
}) {
    const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
    const ref = useRef<SVGSVGElement>(null)
    const [lightAuto, setLight] = useState(false), [reduced, setReduced] = useState(false)
    const light = theme ? theme === 'light' : lightAuto
    useLayoutEffect(() => { setLight(isLightBackground(ref.current)); setReduced(!!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) }, [])
    const top = columns ? HEAD : 0
    const g = useMemo(() => layoutSankey(nodes, links, width, height - top, { nodeWidth, gap: 8, minNodeHeight: 30 }), [nodes, links, width, height, nodeWidth, top])
    if (g.nodes.length === 0) return null
    const moving = animate && !reduced
    const byId = new Map(g.nodes.map(n => [n.id, n]))
    const colX = [...new Map(g.nodes.map(n => [n.col, n.x])).entries()].sort((a, b) => a[0] - b[0])
    const maxChars = Math.floor((nodeWidth - 10) / 6.2)

    return (
        <svg ref={ref} viewBox={`0 0 ${width} ${height}`} width="100%" role="img" aria-label="Flow diagram" style={{ display: 'block', maxWidth: width * 1.7, overflow: 'visible' }}>
            <defs>
                {g.links.map((l, i) => (
                    <linearGradient key={i} id={`${uid}g${i}`} gradientUnits="userSpaceOnUse" x1={l.x0} x2={l.x1} y1={0} y2={0}>
                        <stop offset="0" stopColor={byId.get(l.source)!.color} stopOpacity={light ? 0.62 : 0.5} />
                        <stop offset="1" stopColor={l.color} stopOpacity={light ? 0.62 : 0.5} />
                    </linearGradient>))}
            </defs>
            {columns && colX.map(([c, x]) => columns[c] && (
                <text key={c} x={x + nodeWidth / 2} y={12} textAnchor="middle" fontSize={9} letterSpacing={1.2} fontWeight={600} fill="currentColor" fillOpacity={0.6} fontFamily="system-ui, sans-serif">{columns[c].toUpperCase()}</text>))}
            <g transform={`translate(0,${top})`}>
                {g.links.map((l, i) => {
                    const thick = Math.max(l.w, 1.2), dot = Math.max(2, Math.min(thick * 0.5, 5)), tip = `${byId.get(l.source)!.label} \u2192 ${byId.get(l.target)!.label}: ${fmt(l.value)}`
                    return (
                        <g key={i}>
                            <path d={l.band} fill={`url(#${uid}g${i})`} stroke={l.color} strokeOpacity={0.45} strokeWidth={0.8}><title>{tip}</title></path>
                            <path d={l.d} fill="none" stroke="#ffffff" strokeOpacity={light ? 0.55 : 0.2} strokeWidth={Math.max(1, thick * 0.16)} pointerEvents="none" />
                            {moving && thick >= 1.5 && (
                                <path d={l.d} fill="none" stroke={light ? shade(l.color, -0.3) : '#ffffff'} strokeOpacity={0.92} strokeWidth={dot} strokeLinecap="round" strokeDasharray="0.1 15" pointerEvents="none">
                                    <animate attributeName="stroke-dashoffset" from="0" to="-15.1" dur="1.5s" repeatCount="indefinite" />
                                </path>)}
                        </g>)
                })}
                {g.nodes.map(n => {
                    const fg = textOn(n.color), cy = n.y + n.h / 2
                    const three = n.h >= 46 && !!n.sub
                    const first = three ? n.label : (n.sub && n.sub.length <= 9 && (n.label + ' ' + n.sub).length <= maxChars ? `${n.label} ${n.sub}` : n.label)   // a short extra ("+2.9%", "38% buy") joins the title; longer ones only show in tall blocks and the tooltip
                    const lines: [string, number, number, number][] = three
                        ? [[clip(n.label, maxChars), 10.5, 700, 1], [clip(fmt(n.value), maxChars), 10, 600, 0.95], [clip(n.sub!, maxChars + 2), 9, 500, 0.85]]
                        : [[clip(first, maxChars), 10.5, 700, 1], [clip(fmt(n.value), maxChars), 10, 600, 0.95]]
                    const y0 = cy - ((lines.length - 1) * 12) / 2 + 3.6
                    return (
                        <g key={n.id}>
                            <title>{`${n.label}${n.sub ? ' \u00b7 ' + n.sub : ''}: ${fmt(n.value)}`}</title>
                            <rect x={n.x} y={n.y} width={nodeWidth} height={Math.max(2, n.h)} rx={6} fill={n.color} stroke="#ffffff" strokeOpacity={light ? 0.7 : 0.18} strokeWidth={1} />
                            {lines.map(([t, fs, fw, op], i) => <text key={i} x={n.x + nodeWidth / 2} y={y0 + i * 12} textAnchor="middle" fontSize={fs} fontWeight={fw} fill={fg} fillOpacity={op} fontFamily="system-ui, sans-serif">{t}</text>)}
                        </g>)
                })}
            </g>
        </svg>
    )
}

/** The "Animate flow" switch shared by the diagrams. */
export function AnimToggle({ on, set }: { on: boolean; set: (v: boolean) => void }) {
    return (
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, textTransform: 'none', letterSpacing: 0, margin: 0, cursor: 'pointer' }}>
            <input type="checkbox" style={{ width: 'auto', minHeight: 0, margin: 0 }} checked={on} onChange={e => set(e.target.checked)} /> Animate flow
        </label>)
}

/** Two views for analysing results: where the money came from (your orders), and how the strategy's own trades ended. */
export default function SankeyPanel({ rows, segments, quote }: { rows?: FillRow[]; segments?: ProtSeg[]; quote?: string }) {
    const [view, setView] = useState<'money' | 'trades'>('money')
    const [anim, setAnim] = useState(true)
    const money = useMemo(() => moneyFlows(rows ?? []), [rows])
    const trades = useMemo(() => tradeFlows(segments ?? []), [segments])
    const unit = quote ? ` ${quote}` : ''
    const btn = (id: 'money' | 'trades', label: string) => (
        <button key={id} className="ghost" style={{ minHeight: 32, padding: '4px 12px', borderColor: view === id ? 'var(--accent, #4a90e2)' : undefined }} onClick={() => setView(id)}>{label}</button>)
    const t = money.totals
    return (
        <div className="sankey">
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', margin: '6px 0 8px' }}>{btn('money', 'Where the money went')}{btn('trades', 'How trades ended')}<AnimToggle on={anim} set={setAnim} /></div>
            {view === 'money' ? (
                (rows?.length ?? 0) === 0 ? <div className="note">No orders yet.</div> : (<>
                    <SankeyChart nodes={money.nodes} links={money.links} fmt={v => fmtMoney(v) + unit} columns={['Gains', 'Where it went']} nodeWidth={104} height={270} animate={anim} />
                    <div className="note" style={{ fontSize: 12, lineHeight: 1.5 }}>
                        Wins {fmtMoney(t.wins)} &minus; losses {fmtMoney(t.losses)} &minus; fees {fmtMoney(t.fees)} = <b>{t.net >= 0 ? '+' : '\u2212'}{fmtMoney(Math.abs(t.net))}{unit}</b> realised.
                        Fees: opening orders {fmtMoney(t.feeOpen)}, closing orders {fmtMoney(t.feeClose)}.
                        Each ribbon is that share of the winnings. Profit is counted when an order closes or reduces a position; the opening orders only cost their fee.
                    </div></>)
            ) : (
                trades.total === 0 ? <div className="note">No closed trades to show yet.</div> : (<>
                    <SankeyChart nodes={trades.nodes} links={trades.links} fmt={v => String(Math.round(v))} columns={['Trades', 'Ended by', 'Result']} height={270} animate={anim} />
                    <div className="note" style={{ fontSize: 12, lineHeight: 1.5 }}>
                        The last {trades.total} closed trades <b>as the strategy computes them</b> (its own bookkeeping, including history it replayed at start-up), not necessarily trades your account took. The widths are counts.
                    </div></>)
            )}
        </div>
    )
}