/** A small, dependency-free Sankey layout. Nodes sit in columns; every link is a ribbon whose thickness is proportional to its value. */
export type SNode = { id: string; label: string; col: number; color: string; sub?: string }   // sub: a small extra line under the value
export type SLink = { source: string; target: string; value: number; color?: string }
export type PNode = SNode & { x: number; y: number; h: number; value: number }
export type PLink = { source: string; target: string; value: number; color: string; w: number; d: string; sy: number; ty: number }

export function layoutSankey(nodes: SNode[], links: SLink[], width: number, height: number, o: { nodeWidth?: number; gap?: number } = {}): { nodes: PNode[]; links: PLink[]; k: number } {
    const nw = o.nodeWidth ?? 12, gap = o.gap ?? 14
    const L = links.filter(l => Number.isFinite(l.value) && l.value > 0)
    const inV = new Map<string, number>(), outV = new Map<string, number>()
    for (const l of L) { outV.set(l.source, (outV.get(l.source) ?? 0) + l.value); inV.set(l.target, (inV.get(l.target) ?? 0) + l.value) }
    const live = nodes.filter(n => (inV.get(n.id) ?? 0) > 0 || (outV.get(n.id) ?? 0) > 0)
    const val = (id: string) => Math.max(inV.get(id) ?? 0, outV.get(id) ?? 0)
    const cols = [...new Set(live.map(n => n.col))].sort((a, b) => a - b)
    if (cols.length === 0) return { nodes: [], links: [], k: 0 }
    const byCol = cols.map(c => live.filter(n => n.col === c))
    const k = Math.min(...byCol.map(ns => (height - gap * (ns.length - 1)) / ns.reduce((a, n) => a + val(n.id), 0)))    // one scale for the whole diagram
    const xStep = cols.length > 1 ? (width - nw) / (cols.length - 1) : 0
    const pn = new Map<string, PNode>()
    byCol.forEach((ns, ci) => {
        const total = ns.reduce((a, n) => a + val(n.id) * k, 0) + gap * (ns.length - 1)
        let y = (height - total) / 2
        for (const n of ns) { const h = val(n.id) * k; pn.set(n.id, { ...n, x: ci * xStep, y, h, value: val(n.id) }); y += h + gap }
    })
    const ok = L.filter(l => pn.has(l.source) && pn.has(l.target))
    const sy = new Map<SLink, number>(), ty = new Map<SLink, number>()
    for (const n of pn.values()) {                                    // stack each node's outgoing ribbons by target height, incoming by source height
        let cur = n.y
        for (const l of ok.filter(l => l.source === n.id).sort((a, b) => pn.get(a.target)!.y - pn.get(b.target)!.y)) { sy.set(l, cur); cur += l.value * k }
        cur = n.y
        for (const l of ok.filter(l => l.target === n.id).sort((a, b) => pn.get(a.source)!.y - pn.get(b.source)!.y)) { ty.set(l, cur); cur += l.value * k }
    }
    const pl: PLink[] = ok.map(l => {
        const s = pn.get(l.source)!, t = pn.get(l.target)!, w = l.value * k
        const x0 = s.x + nw, x1 = t.x, y0 = sy.get(l)! + w / 2, y1 = ty.get(l)! + w / 2, xm = (x0 + x1) / 2
        return { source: l.source, target: l.target, value: l.value, color: l.color ?? s.color, w, d: `M${x0},${y0} C${xm},${y0} ${xm},${y1} ${x1},${y1}`, sy: sy.get(l)!, ty: ty.get(l)! }
    })
    return { nodes: [...pn.values()], links: pl, k }
}