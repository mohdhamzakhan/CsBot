import { useEffect, useMemo, useState } from 'react'
import { AnimToggle, SankeyChart } from './SankeyPanel'
import { buyersSellers, compact, moneyByCoin, pct, ranking } from './flowFlows'
import type { Pressure } from './flowFlows'
import { flowApi } from './flowApi'
import type { FlowSnapshot } from './flowApi'

const G = 'var(--up, #26a69a)', R = 'var(--down, #ef5350)', DIM = 'var(--muted, #8793ab)'

/** A two-colour bar: the green part is the share on the buying side. */
function Bar({ buyPct }: { buyPct: number }) {
    return (
        <div style={{ display: 'flex', height: 8, borderRadius: 4, overflow: 'hidden', background: R }} title={`${buyPct.toFixed(0)}% buying side`}>
            <div style={{ width: `${buyPct}%`, background: G }} />
        </div>)
}

function Card({ p }: { p: Pressure }) {
    const word = (s: Pressure['push']) => (s === 'buyers' ? 'buyers' : s === 'sellers' ? 'sellers' : 'balanced')
    return (
        <div style={{ padding: '10px 0', borderTop: '1px solid var(--line, rgba(135,147,171,.18))' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                <b style={{ font: '600 14px var(--mono, monospace)' }}>{p.coin}</b>
                <span style={{ color: p.changePct >= 0 ? G : R, font: '13px var(--mono, monospace)' }}>{pct(p.changePct, 2)} 24h</span>
            </div>
            <div style={{ color: DIM, font: '11px var(--mono, monospace)', margin: '2px 0 6px' }}>
                turnover {compact(p.turnover)} &middot; open interest {compact(p.oiValue)} &middot; funding {p.funding == null ? 'n/a' : `${(p.funding * 100).toFixed(4)}% (${p.fundingText})`}
            </div>
            {p.takerPct != null ? (<>
                <div style={{ font: '12px var(--mono, monospace)' }}>Trades: <b>{p.takerPct.toFixed(0)}% buying</b> &mdash; {word(p.push)} pushing</div>
                <Bar buyPct={p.takerPct} />
            </>) : <div style={{ color: DIM, font: '11px var(--mono, monospace)' }}>No trade / book reading (only the busiest coins are read)</div>}
            {p.bookPct != null && (<>
                <div style={{ font: '12px var(--mono, monospace)', marginTop: 6 }}>Order book: <b>{p.bookPct.toFixed(0)}% bids</b> &mdash; {p.wait === 'balanced' ? 'balanced' : `more ${word(p.wait)} waiting`}</div>
                <Bar buyPct={p.bookPct} />
            </>)}
        </div>)
}

/** Market-wide view: where the money is trading, and who is pushing, from CoinSwitch's public futures data. */
export default function FlowPanel() {
    const [snap, setSnap] = useState<FlowSnapshot | null>(null)
    const [err, setErr] = useState('')
    const [view, setView] = useState<'money' | 'buyers' | 'rank'>('money')
    const [now, setNow] = useState(Date.now())
    const [anim, setAnim] = useState(true)

    useEffect(() => {
        let alive = true
        const load = () => flowApi.get().then(s => { if (alive) { setSnap(s); setErr('') } }).catch(e => { if (alive) setErr(String(e?.message ?? e)) })
        load()
        const t = setInterval(() => { if (document.visibilityState !== 'hidden') load() }, 15000)
        const c = setInterval(() => setNow(Date.now()), 5000)
        return () => { alive = false; clearInterval(t); clearInterval(c) }
    }, [])

    const money = useMemo(() => moneyByCoin(snap?.coins ?? [], 10), [snap])
    const bs = useMemo(() => buyersSellers(snap?.detail ?? [], 12), [snap])
    const rows = useMemo(() => ranking(snap?.coins ?? [], snap?.detail ?? []), [snap])
    const btn = (id: typeof view, label: string) => <button key={id} className="ghost" style={{ minHeight: 32, padding: '4px 10px', borderColor: view === id ? 'var(--accent, #4a90e2)' : undefined }} onClick={() => setView(id)}>{label}</button>
    const age = snap?.updatedAt ? Math.max(0, Math.round(now / 1000 - snap.updatedAt)) : null
    const detailCoins = rows.filter(r => r.takerPct != null)

    return (
        <div className="flowpanel" style={{ padding: '4px 2px' }}>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', margin: '6px 0 8px' }}>{btn('money', 'Where money trades')}{btn('buyers', 'Buyers vs sellers')}{btn('rank', 'Ranking')}{view !== 'rank' && <AnimToggle on={anim} set={setAnim} />}</div>
            {err && <div className="note" style={{ color: 'var(--down)' }}>{err}</div>}
            {snap?.error && <div className="note" style={{ color: 'var(--down)' }}>{snap.error}</div>}
            {!snap && !err && <div className="note">Reading CoinSwitch market data&hellip;</div>}
            {snap && (<div className="note" style={{ fontSize: 11 }}>{snap.coins.length} futures coins{age != null ? ` · updated ${age}s ago` : ''}{snap.detailPending ? ' · reading trades and order books of the busiest coins…' : ''}</div>)}

            {snap && view === 'money' && (money.coinsTotal === 0 ? <div className="note">No coins yet.</div> : (<>
                <SankeyChart nodes={money.nodes} links={money.links} fmt={v => compact(v)} columns={['Market', 'Direction', 'Coins']} nodeWidth={84} height={Math.max(300, 38 * (money.coinsShown + 2) + 34)} animate={anim} />
                <div className="note" style={{ fontSize: 12, lineHeight: 1.5 }}>
                    Turnover is the money traded in the last 24 hours (USDT). <b>{(money.risingShare * 100).toFixed(0)}%</b> of it is in coins that are up over 24h, <b>{(100 - money.risingShare * 100).toFixed(0)}%</b> in coins that are down. Wide ribbons are where the money is trading, not necessarily who is winning: every trade has a buyer and a seller.
                </div></>))}

            {snap && view === 'buyers' && (bs.coins === 0 ? <div className="note">{snap.detailPending ? 'Reading recent trades…' : 'No trade readings yet.'}</div> : (<>
                <SankeyChart nodes={bs.nodes} links={bs.links} fmt={v => compact(v) + '/min'} columns={['Taker flow', 'Coin', 'Verdict']} nodeWidth={84} height={Math.max(300, 38 * bs.coins + 34)} animate={anim} />
                <div className="note" style={{ fontSize: 12, lineHeight: 1.5 }}>
                    Recent trades of the {bs.coins} busiest coins, in USDT per minute. <b style={{ color: G }}>Buyers</b> = trades where a buyer lifted the offer; <b style={{ color: R }}>sellers</b> = trades where a seller hit the bid.
                    A coin is green when buyers are more than 10% ahead, red when sellers are, grey when about even. Together: buying {compact(bs.buyTotal)}/min vs selling {compact(bs.sellTotal)}/min.
                </div></>))}

            {snap && view === 'rank' && (<>
                {detailCoins.map(p => <Card key={p.symbol} p={p} />)}
                {rows.filter(r => r.takerPct == null).slice(0, 15).map(p => <Card key={p.symbol} p={p} />)}
            </>)}

            <div className="note" style={{ fontSize: 11, lineHeight: 1.5, marginTop: 8 }}>
                These are pressure indicators from short snapshots, not predictions or signals. Trade readings cover only the most recent trades of each coin (the window differs by coin), the order book is the buyers and sellers waiting within 0.5% of the price, and funding shows which side is paying: positive means longs pay shorts.
            </div>
        </div>
    )
}