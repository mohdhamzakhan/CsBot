export type Sizing = Partial<Record<'autoRisk' | 'autoAtr' | 'autoMaxNotional' | 'autoRR' | 'autoMin', number>>

/** The automatic-sizing settings that are switched on, ready to send (empty when Fixed is chosen). */
export const activeSizing = (on: boolean, s: Sizing): Record<string, number> => {
    if (!on || !((s.autoRisk ?? 0) > 0)) return {}
    const out: Record<string, number> = { autoRisk: s.autoRisk as number, autoAtr: (s.autoAtr ?? 0) > 0 ? (s.autoAtr as number) : 2 }
    if ((s.autoMaxNotional ?? 0) > 0) out.autoMaxNotional = s.autoMaxNotional as number
    if ((s.autoRR ?? 0) > 0) out.autoRR = s.autoRR as number
    if ((s.autoMin ?? 0) > 0) out.autoMin = 1
    return out
}
/** Automatic is chosen but no risk per trade has been picked yet. */
export const sizingIncomplete = (on: boolean, s: Sizing) => on && !((s.autoRisk ?? 0) > 0)

const RISKS = [0.5, 1, 2, 3, 5], RRS = [1.5, 2, 3]

type Props = {
    on: boolean; setOn: (v: boolean) => void; values: Sizing; onChange: (s: Sizing) => void
    maxLev: number | null          // the leverage you chose = the most the program may use
    capital: number; quote: string; variant: 'astra' | 'bench'
}

/** You set the limits (risk, maximum position, maximum leverage); the program decides the size of each trade inside them. */
export default function SizingFields({ on, setOn, values, onChange, maxLev, capital, quote, variant }: Props) {
    const two = variant === 'astra' ? 'a-two' : 'row', note = variant === 'astra' ? 'a-note' : 'note', chip = variant === 'astra' ? 'a-chip' : 'ghost'
    const set = (k: keyof Sizing, v: string) => onChange({ ...values, [k]: v === '' ? 0 : Math.max(0, +v) })
    const risk = values.autoRisk ?? 0, L = maxLev && maxLev >= 1 ? maxLev : 1
    const chipBtn = (label: string, active: boolean, click: () => void) => (
        <button key={label} className={variant === 'astra' ? `a-chip ${active ? 'on' : ''}` : `ghost`} style={variant === 'astra' ? undefined : { minHeight: 32, padding: '4px 10px', borderColor: active ? 'var(--accent)' : undefined }} onClick={click}>{label}</button>)
    const enable = (v: boolean) => { setOn(v); if (v) onChange({ ...values, autoAtr: values.autoAtr ?? 2 }) }
    const fmt = (x: number) => x.toLocaleString('en-US', { maximumFractionDigits: 1 })

    return (
        <div style={{ gridColumn: '1 / -1' }}>
            <label style={{ marginTop: 14 }}>Position size &mdash; who decides?</label>
            <div className={variant === 'astra' ? 'a-chips' : ''} style={variant === 'astra' ? undefined : { display: 'flex', gap: 6 }}>
                {chipBtn('Fixed: signal x your leverage', !on, () => enable(false))}
                {chipBtn('Automatic: by risk and volatility', on, () => enable(true))}
            </div>

            {on && (<>
                <div className={note}>You set the limits; the program sizes each trade inside them so a stop-out costs about the same % of capital whether the market is calm or wild.</div>
                <label>Risk per trade (% of capital lost if the stop is hit) &mdash; you choose</label>
                <div className={variant === 'astra' ? 'a-chips' : ''} style={variant === 'astra' ? undefined : { display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {RISKS.map(r => chipBtn(`${r}%`, risk === r, () => onChange({ ...values, autoRisk: r })))}
                    <input type="number" inputMode="decimal" min={0} max={50} step="any" placeholder="other" style={{ width: 90, minHeight: 32 }}
                        value={risk > 0 && !RISKS.includes(risk) ? risk : ''} onChange={e => set('autoRisk', e.target.value)} />
                </div>
                {risk <= 0 && <div className={note} style={{ color: 'var(--down)' }}>Pick a risk per trade to continue. There is no default.</div>}

                <div className={two}>
                    <div><label>Stop distance (x ATR)</label><input type="number" inputMode="decimal" min={0.5} max={10} step="any" value={values.autoAtr ?? 2} onChange={e => set('autoAtr', e.target.value)} /></div>
                    <div><label>Max position size ({quote}, empty = no limit)</label><input type="number" inputMode="decimal" min={0} step="any" placeholder="no limit" value={(values.autoMaxNotional ?? 0) > 0 ? values.autoMaxNotional : ''} onChange={e => set('autoMaxNotional', e.target.value)} /></div>
                </div>
                <label>Take profit as a multiple of the risk (optional)</label>
                <div className={variant === 'astra' ? 'a-chips' : ''} style={variant === 'astra' ? undefined : { display: 'flex', gap: 6 }}>
                    {chipBtn('off', !((values.autoRR ?? 0) > 0), () => onChange({ ...values, autoRR: 0 }))}
                    {RRS.map(r => chipBtn(`${r}x risk`, values.autoRR === r, () => onChange({ ...values, autoRR: r })))}
                </div>
                <label>If the size comes out below the exchange minimum</label>
                <select value={(values.autoMin ?? 0) > 0 ? '1' : '0'} onChange={e => onChange({ ...values, autoMin: +e.target.value })}>
                    <option value="0">Skip the trade</option>
                    <option value="1">Raise it to the minimum, if the loss at that size stays within 1.5x of my risk</option>
                </select>

                {risk > 0 && (
                    <div className={note} style={{ marginTop: 8 }}>
                        <b>What that means with {fmt(capital)} {quote} and a maximum of {L}x:</b>
                        {[0.5, 1, 2, 4].map(d => {
                            const ideal = risk / d, lev = Math.min(ideal, L, (values.autoMaxNotional ?? 0) > 0 && capital > 0 ? (values.autoMaxNotional as number) / capital : Infinity)
                            return <div key={d}>stop {d}% away &rarr; {fmt(lev)}x = {fmt(lev * capital)} {quote} position{lev < ideal - 1e-9 ? ` (capped; the ideal ${fmt(ideal)}x is above your limit)` : ''}; a stop-out costs {fmt(lev * d)}% of capital</div>
                        })}
                        The stop distance is {values.autoAtr ?? 2} x the recent average candle range, so the real distance moves with the market. In live trading the program also sets the exchange leverage to the lowest value that fits the position, so more of your capital is held as margin and liquidation is further away.
                    </div>)}
                <div className={note}>This keeps every loss about the same size; it does not make a strategy profitable. A strategy with no edge still loses, just in smaller pieces.</div>
            </>)}
        </div>
    )
}