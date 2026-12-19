/** One order as the server reports it (oldest first). t = unix seconds. See CsBot/FillPnl.cs for how the numbers are worked out. */
export type FillRow = { t: number; side: string; price: number; qty: number; fee: number; gross: number; net: number; posAfter: number; closes: boolean }

const UP = 'var(--up, #26a69a)', DOWN = 'var(--down, #ef5350)', DIM = 'var(--muted, #8793ab)'
const num = (x: number, d: number) => x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })
const signed = (x: number, d = 2) => (x > 0 ? '+' : x < 0 ? '\u2212' : '') + num(Math.abs(x), d)
const feeText = (x: number) => num(x, Math.abs(x) < 1 ? 3 : 2)
const price = (x: number) => num(x, x >= 1000 ? 2 : 4)
const qty = (x: number) => x.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')

/**
 * Every order with what it cost and what it earned, newest first.
 *   Fee    = that order's own fee (trading fee + GST).
 *   P&L    = profit realised by that order after its own fee. An order that opens or adds to a position has nothing to realise yet, so it shows its fee as a small loss.
 *            An order that closes or reduces a position shows the profit on the part closed, minus its own fee.
 * The totals add up every row shown, so they match the Fees paid figure when all orders are listed.
 */
export default function FillsTable({ rows, quote }: { rows?: FillRow[]; quote?: string }) {
    if (!rows || rows.length === 0) return null
    const list = [...rows].reverse()
    const fees = rows.reduce((a, r) => a + r.fee, 0), net = rows.reduce((a, r) => a + r.net, 0)
    const wins = rows.filter(r => r.closes && r.net > 0).length, closes = rows.filter(r => r.closes).length
    const unit = quote ? ` ${quote}` : ''

    return (
        <div className="fills2">
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 16px', margin: '2px 0 8px', font: '12px var(--mono, monospace)' }}>
                <span>Fees <b>{feeText(fees)}{unit}</b></span>
                <span>Realised after fees <b style={{ color: net >= 0 ? UP : DOWN }}>{signed(net)}{unit}</b></span>
                <span style={{ color: DIM }}>{closes} closing order{closes === 1 ? '' : 's'}, {wins} profitable &middot; last {rows.length} orders</span>
            </div>
            {list.map((r, i) => {
                const buy = r.side === 'buy', col = r.net > 0 ? UP : r.net < 0 ? DOWN : DIM
                return (
                    <div key={`${r.t}-${i}`} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '8px 0', borderTop: '1px solid var(--line, rgba(135,147,171,.18))' }}>
                        <div style={{ minWidth: 0 }}>
                            <div style={{ font: '13px var(--mono, monospace)' }}>
                                <b style={{ color: buy ? UP : DOWN }}>{buy ? 'BUY' : 'SELL'}</b> {qty(r.qty)} @ {price(r.price)}
                            </div>
                            <div style={{ color: DIM, font: '11px var(--mono, monospace)' }}>{new Date(r.t * 1000).toLocaleString('en-GB')}{r.closes ? '' : ' \u00b7 opens / adds'}</div>
                        </div>
                        <div style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                            <div style={{ color: col, font: '600 14px var(--mono, monospace)' }} title={r.closes ? `profit ${signed(r.gross)} minus fee ${feeText(r.fee)}` : 'opening order: only its fee'}>{signed(r.net)}{unit}</div>
                            <div style={{ color: DIM, font: '11px var(--mono, monospace)' }}>fee {feeText(r.fee)}{r.closes ? ` \u00b7 gross ${signed(r.gross)}` : ''}</div>
                        </div>
                    </div>)
            })}
            <div style={{ color: DIM, font: '11px var(--mono, monospace)', marginTop: 6, lineHeight: 1.5 }}>
                P&amp;L is after that order&rsquo;s own fee. An order that opens or adds to a position shows just its fee; a closing order shows the profit on the part it closed minus its fee. TDS is not included here (see TDS withheld above); slippage is already in the price.
            </div>
        </div>
    )
}