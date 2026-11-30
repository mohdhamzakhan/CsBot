import { LineStyle, LineType } from 'lightweight-charts'
import type { IChartApi, IPriceLine, ISeriesApi, LineData, UTCTimestamp, WhitespaceData } from 'lightweight-charts'

/** One protected trade as the server reports it. Times are unix seconds of the candle; t1 = 0 while the trade is open. */
export type ProtSeg = {
    t0: number; t1: number; dir: number; entry: number; stop: number; take: number
    exit: string                    // 'stop' | 'take' | 'trail' | 'signal' | '' (open)
    exitPrice: number; trail: number[][]   // trail: [time, trailing-stop level] once per candle
}
type P = LineData | WhitespaceData
export type ProtSeries = { entry: P[]; stop: P[]; take: P[]; trail: P[] }

export const PROT_COLORS = { entry: '#8793ab', stop: '#ef5350', take: '#26a69a', trail: '#f5a623' }

/**
 * Points for the four lines. Each trade is drawn from its entry to its exit (an open trade to the newest candle).
 * A point with only a time is a gap, so lines never join one trade to the next. Times strictly increase inside a series.
 */
export function buildProtectionSeries(segs: ProtSeg[], lastTime: number): ProtSeries {
    const out: ProtSeries = { entry: [], stop: [], take: [], trail: [] }
    const last: Record<keyof ProtSeries, number> = { entry: -1, stop: -1, take: -1, trail: -1 }
    const push = (k: keyof ProtSeries, t: number, v?: number) => {
        const time = Math.max(t, last[k] + 1)
        last[k] = time
        out[k].push(v == null ? { time: time as UTCTimestamp } : { time: time as UTCTimestamp, value: v })
    }
    for (const g of [...segs].sort((a, b) => a.t0 - b.t0)) {
        const end = Math.max(g.t1 > 0 ? g.t1 : lastTime, g.t0 + 1)
        const level = (k: 'entry' | 'stop' | 'take', v: number) => { if (v > 0) { push(k, g.t0, v); push(k, end, v); push(k, end + 1) } }
        level('entry', g.entry); level('stop', g.stop); level('take', g.take)
        const tr = g.trail.filter(p => p[1] > 0)
        if (tr.length) {
            for (const [t, v] of tr) push('trail', t, v)
            const tail = tr[tr.length - 1]
            if (end > tail[0]) push('trail', end, tail[1])            // carry the last trailing level on to the exit (or the newest candle)
            push('trail', end + 1)
        }
    }
    return out
}

/** Adds the four lines to a chart. Call set() whenever the trades or the newest candle change. */
export function addProtectionSeries(chart: IChartApi, main: ISeriesApi<'Candlestick'>) {
    const mk = (color: string, lineStyle: LineStyle, steps = false) =>
        chart.addLineSeries({ color, lineWidth: 1, lineStyle, lineType: steps ? LineType.WithSteps : LineType.Simple, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false })
    const s = { entry: mk(PROT_COLORS.entry, LineStyle.Dotted), stop: mk(PROT_COLORS.stop, LineStyle.Dashed), take: mk(PROT_COLORS.take, LineStyle.Dashed), trail: mk(PROT_COLORS.trail, LineStyle.Solid, true) }
    let lines: IPriceLine[] = []
    const clearLines = () => { lines.forEach(l => { try { main.removePriceLine(l) } catch { /* already gone */ } }); lines = [] }
    return {
        set(segs: ProtSeg[], lastTime: number) {
            const b = buildProtectionSeries(segs, lastTime)
            s.entry.setData(b.entry); s.stop.setData(b.stop); s.take.setData(b.take); s.trail.setData(b.trail)
            clearLines()
            const open = segs.find(g => g.t1 === 0)               // the trade that is open right now: label its levels on the price axis
            if (!open) return
            const add = (price: number, color: string, title: string) => { if (price > 0) lines.push(main.createPriceLine({ price, color, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title })) }
            add(open.stop, PROT_COLORS.stop, 'stop loss'); add(open.take, PROT_COLORS.take, 'take profit')
            const tl = open.trail.length ? open.trail[open.trail.length - 1][1] : 0
            add(tl, PROT_COLORS.trail, 'trailing stop')
        },
        remove() { clearLines(); try { Object.values(s).forEach(x => chart.removeSeries(x)) } catch { /* chart already removed */ } },
    }
}