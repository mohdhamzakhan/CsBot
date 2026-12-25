import { LineStyle } from 'lightweight-charts'
import type { IChartApi, IPriceLine, ISeriesPrimitivePaneRenderer, ISeriesPrimitivePaneView, ISeriesApi, ISeriesPrimitive, SeriesAttachedParameter, Time, UTCTimestamp } from 'lightweight-charts'

/** One protected trade as the server reports it. Times are unix seconds of the candle; t1 = 0 while the trade is open. */
export type ProtSeg = {
    t0: number; t1: number; dir: number; entry: number; stop: number; take: number
    exit: string                    // 'stop' | 'take' | 'trail' | 'signal' | '' (open)
    exitPrice: number; trail: number[][]   // trail: [time, trailing-stop level] once per candle
    partT?: number; partPx?: number        // a partial take profit: the candle and price at which part of the position was sold (0 / missing = none)
    live?: boolean                         // the server says this open trade is a REAL position held by the account
}

export const PROT_COLORS = { entry: '#8793ab', stop: '#ef5350', take: '#26a69a', trail: '#f5a623', signal: '#8793ab' }

export type Kind = 'entry' | 'stop' | 'take' | 'trail'
export type Path2D_ = { kind: Kind; pts: [number, number][] }
export type Mark2D = { x: number; y: number; exit: string }

/**
 * Turns trades into drawing instructions in chart coordinates. EVERY level of EVERY trade is its own path, so nothing is ever joined across trades
 * (the chart library draws a straight line between consecutive points of a series, which is why this is not done with line series).
 * toX / toY convert a time / price to a coordinate, or null when it is off the loaded data. A trade that starts before the loaded candles is drawn from the left edge.
 */
export function layoutProtection(segs: ProtSeg[], lastTime: number, toX: (t: number) => number | null, toY: (p: number) => number | null): { paths: Path2D_[]; marks: Mark2D[] } {
    const paths: Path2D_[] = [], marks: Mark2D[] = []
    for (const g of segs) {
        const x1 = toX(g.t1 > 0 ? g.t1 : lastTime)
        if (x1 == null) continue
        const x0 = toX(g.t0) ?? 0
        if (x1 < x0) continue
        const flat = (kind: 'entry' | 'stop' | 'take', price: number) => {
            if (!(price > 0)) return
            const y = toY(price); if (y == null) return
            paths.push({ kind, pts: [[x0, y], [x1, y]] })
        }
        flat('entry', g.entry); flat('stop', g.stop)
        const xPart = (g.partT ?? 0) > 0 ? toX(g.partT as number) : null
        if (g.take > 0) {                                                                  // the take-profit line stops where part of it was taken (it has done its job)
            const y = toY(g.take), xe = xPart != null ? Math.max(x0, xPart) : x1
            if (y != null) paths.push({ kind: 'take', pts: [[x0, y], [xe, y]] })
        }
        if (xPart != null && (g.partPx ?? 0) > 0) { const y = toY(g.partPx as number); if (y != null) marks.push({ x: xPart, y, exit: 'partial' }) }

        const tr = g.trail.filter(p => p[1] > 0).map(p => ({ x: toX(p[0]), y: toY(p[1]) })).filter((p): p is { x: number; y: number } => p.x != null && p.y != null)
        if (tr.length) {
            const pts: [number, number][] = [[Math.max(x0, tr[0].x), tr[0].y]]
            for (let i = 1; i < tr.length; i++) { pts.push([tr[i].x, tr[i - 1].y]); pts.push([tr[i].x, tr[i].y]) }   // steps: the level changes at the candle, not before it
            const last = tr[tr.length - 1]
            if (x1 > last.x) pts.push([x1, last.y])                                                                  // carry the last level on to the exit (or the newest candle)
            paths.push({ kind: 'trail', pts })
        }
        if (g.t1 > 0 && g.exit && g.exitPrice > 0) { const y = toY(g.exitPrice); if (y != null) marks.push({ x: x1, y, exit: g.exit }) }
    }
    return { paths, marks }
}

type Ctx2D = Pick<CanvasRenderingContext2D, 'beginPath' | 'moveTo' | 'lineTo' | 'stroke' | 'arc' | 'fill' | 'setLineDash' | 'save' | 'restore'> & { strokeStyle: unknown; fillStyle: unknown; lineWidth: number }

/** Draws the instructions. `pr` = pixel ratios, so lines are the same thickness on every screen. */
export function drawProtection(ctx: Ctx2D, hpr: number, vpr: number, g: { paths: Path2D_[]; marks: Mark2D[] }) {
    ctx.save()
    for (const p of g.paths) {
        if (p.pts.length < 2) continue
        ctx.beginPath()
        ctx.strokeStyle = PROT_COLORS[p.kind]
        ctx.lineWidth = Math.max(1, Math.round(1.2 * vpr))
        ctx.setLineDash(p.kind === 'stop' || p.kind === 'take' ? [6 * hpr, 4 * hpr] : p.kind === 'entry' ? [2 * hpr, 4 * hpr] : [])
        ctx.moveTo(p.pts[0][0] * hpr, p.pts[0][1] * vpr)
        for (let i = 1; i < p.pts.length; i++) ctx.lineTo(p.pts[i][0] * hpr, p.pts[i][1] * vpr)
        ctx.stroke()
    }
    ctx.setLineDash([])
    for (const m of g.marks) {                                       // a dot where the trade ended, coloured by what ended it; a hollow ring where PART of it was sold at the take profit
        ctx.beginPath()
        if (m.exit === 'partial') { ctx.strokeStyle = PROT_COLORS.take; ctx.lineWidth = Math.max(1, Math.round(1.6 * vpr)); ctx.arc(m.x * hpr, m.y * vpr, 4 * hpr, 0, Math.PI * 2); ctx.stroke(); continue }
        ctx.fillStyle = m.exit === 'stop' ? PROT_COLORS.stop : m.exit === 'take' ? PROT_COLORS.take : m.exit === 'trail' ? PROT_COLORS.trail : PROT_COLORS.signal
        ctx.arc(m.x * hpr, m.y * vpr, 3.5 * hpr, 0, Math.PI * 2)
        ctx.fill()
    }
    ctx.restore()
}

type Target = { useBitmapCoordinateSpace<T>(f: (scope: { context: CanvasRenderingContext2D; horizontalPixelRatio: number; verticalPixelRatio: number }) => T): T | undefined }

class ProtPrimitive implements ISeriesPrimitive<Time> {
    segs: ProtSeg[] = []; lastTime = 0
    private chart: IChartApi | null = null
    private series: ISeriesApi<'Candlestick'> | null = null
    private request: (() => void) | null = null

    attached(p: SeriesAttachedParameter<Time>) { this.chart = p.chart as IChartApi; this.series = p.series as ISeriesApi<'Candlestick'>; this.request = p.requestUpdate }
    detached() { this.chart = null; this.series = null; this.request = null }
    refresh() { this.request?.() }

    private readonly renderer: ISeriesPrimitivePaneRenderer = {
        draw: (target: Target) => {
            const chart = this.chart, series = this.series
            if (!chart || !series || this.segs.length === 0) return
            const ts = chart.timeScale()
            const geo = layoutProtection(this.segs, this.lastTime, t => ts.timeToCoordinate(t as UTCTimestamp), p => series.priceToCoordinate(p))
            target.useBitmapCoordinateSpace(s => drawProtection(s.context, s.horizontalPixelRatio, s.verticalPixelRatio, geo))
        },
    } as ISeriesPrimitivePaneRenderer
    private readonly view: ISeriesPrimitivePaneView = { zOrder: () => 'top', renderer: () => this.renderer }
    paneViews() { return [this.view] }
}

/** Adds the entry / stop loss / take profit / trailing stop layer to a chart. Call set() whenever the trades or the newest candle change. */
export function addProtectionSeries(_chart: IChartApi, main: ISeriesApi<'Candlestick'>) {   // _chart is kept so existing callers do not change; the layer attaches to the candle series
    const prim = new ProtPrimitive()
    main.attachPrimitive(prim)
    let lines: IPriceLine[] = []
    const clearLines = () => { lines.forEach(l => { try { main.removePriceLine(l) } catch { /* already gone */ } }); lines = [] }
    return {
        /** labelOpen: put the open trade's stop / take profit / trailing stop on the price axis. OFF by default: these are the strategy's own levels (a backtest, or history it replayed), not orders.
         *  Pass true only while the account really holds a position. */
        set(segs: ProtSeg[], lastTime: number, labelOpen = false) {
            prim.segs = segs; prim.lastTime = lastTime; prim.refresh()
            clearLines()
            const open = segs.find(g => g.t1 === 0)               // the trade that is open right now: label its levels on the price axis
            if (!open || !(labelOpen || open.live === true)) return         // label the open trade only when it is a real position
            const add = (price: number, color: string, title: string) => { if (price > 0) lines.push(main.createPriceLine({ price, color, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title })) }
            add(open.stop, PROT_COLORS.stop, 'stop loss'); add(open.take, PROT_COLORS.take, 'take profit')
            const tl = open.trail.length ? open.trail[open.trail.length - 1][1] : 0
            add(tl, PROT_COLORS.trail, 'trailing stop')
        },
        remove() { clearLines(); try { main.detachPrimitive(prim) } catch { /* chart already removed */ } },
    }
}