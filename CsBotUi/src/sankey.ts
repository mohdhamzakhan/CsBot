/** A small, dependency-free Sankey layout. Nodes sit in columns; every link is a ribbon whose thickness is proportional to its value. */
export type SNode = { id: string; label: string; col: number; color: string; sub?: string }
export type SLink = { source: string; target: string; value: number; color?: string }
export type PNode = SNode & { x: number; y: number; h: number; value: number }
/** d = centre line (for the flowing dots), band = the ribbon as a filled shape. sy / ty = where it starts / ends on its nodes, w = thickness. */
export type PLink = { source: string; target: string; value: number; color: string; w: number; d: string; band: string; sy: number; ty: number; x0: number; x1: number }

/**
 * minNodeHeight: every node is at least this tall so a label fits inside it (a thin node would otherwise be unreadable). Ribbon widths stay exact;
 * the ribbons are centred on the taller node. The minimum is reduced automatically when a column has too many nodes to fit.
 */
export function layoutSankey(nodes: SNode[], links: SLink[], width: number, height: number, o: { nodeWidth?: number; gap?: number; minNodeHeight?: number } = {}): { nodes: PNode[]; links: PLink[]; k: number } {
    const nw = o.nodeWidth ?? 12, gap = o.gap ?? 14, minH0 = o.minNodeHeight ?? 0
    const L = links.filter(l => Number.isFinite(l.value) && l.value > 0)
    const inV = new Map<string, number>(), outV = new Map<string, number>()
    for (const l of L) { outV.set(l.source, (outV.get(l.source) ?? 0) + l.value); inV.set(l.target, (inV.get(l.target) ?? 0) + l.value) }
    const live = nodes.filter(n => (inV.get(n.id) ?? 0) > 0 || (outV.get(n.id) ?? 0) > 0)
    const val = (id: string) => Math.max(inV.get(id) ?? 0, outV.get(id) ?? 0)
    const cols = [...new Set(live.map(n => n.col))].sort((a, b) => a - b)
    if (cols.length === 0) return { nodes: [], links: [], k: 0 }
    const byCol = cols.map(c => live.filter(n => n.col === c))
    const minHOf = (ns: SNode[]) => Math.max(0, Math.min(minH0, (height - gap * (ns.length - 1)) / ns.length))
    const fit = (ns: SNode[], k: number, minH: number) => ns.reduce((a, n) => a + Math.max(val(n.id) * k, minH), 0) + gap * (ns.length - 1)
    const kFor = (ns: SNode[]) => {                                       // the largest scale at which this column still fits the height
        const minH = minHOf(ns), sum = ns.reduce((a, n) => a + val(n.id), 0)
        let lo = 0, hi = (height - gap * (ns.length - 1)) / sum
        if (fit(ns, hi, minH) <= height + 1e-9) return hi
        for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (fit(ns, mid, minH) <= height) lo = mid; else hi = mid }
        return lo
    }
    const k = Math.min(...byCol.map(kFor))                                // one scale for the whole diagram
    const xStep = cols.length > 1 ? (width - nw) / (cols.length - 1) : 0
    const pn = new Map<string, PNode>()
    byCol.forEach((ns, ci) => {
        const minH = minHOf(ns), total = fit(ns, k, minH)
        let y = (height - total) / 2
        for (const n of ns) { const h = Math.max(val(n.id) * k, minH); pn.set(n.id, { ...n, x: ci * xStep, y, h, value: val(n.id) }); y += h + gap }
    })
    const ok = L.filter(l => pn.has(l.source) && pn.has(l.target))
    const sy = new Map<SLink, number>(), ty = new Map<SLink, number>()
    for (const n of pn.values()) {                                        // stack each node's outgoing ribbons by target height, incoming by source height, centred on the node
        const outs = ok.filter(l => l.source === n.id).sort((a, b) => pn.get(a.target)!.y - pn.get(b.target)!.y)
        let cur = n.y + (n.h - outs.reduce((a, l) => a + l.value * k, 0)) / 2
        for (const l of outs) { sy.set(l, cur); cur += l.value * k }
        const ins = ok.filter(l => l.target === n.id).sort((a, b) => pn.get(a.source)!.y - pn.get(b.source)!.y)
        cur = n.y + (n.h - ins.reduce((a, l) => a + l.value * k, 0)) / 2
        for (const l of ins) { ty.set(l, cur); cur += l.value * k }
    }
    const pl: PLink[] = ok.map(l => {
        const s = pn.get(l.source)!, t = pn.get(l.target)!, w = l.value * k
        const x0 = s.x + nw, x1 = t.x, a = sy.get(l)!, b = ty.get(l)!, xm = (x0 + x1) / 2
        return {
            source: l.source, target: l.target, value: l.value, color: l.color ?? s.color, w, sy: a, ty: b, x0, x1,
            d: `M${x0},${a + w / 2} C${xm},${a + w / 2} ${xm},${b + w / 2} ${x1},${b + w / 2}`,
            band: `M${x0},${a} C${xm},${a} ${xm},${b} ${x1},${b} L${x1},${b + w} C${xm},${b + w} ${xm},${a + w} ${x0},${a + w} Z`,
        }
    })
    return { nodes: [...pn.values()], links: pl, k }
}