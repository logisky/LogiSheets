/**
 * Painting the review's marks onto the layer's two canvases: the cells' and
 * the headers'. Positions come from `geometry`.
 */

import type {Grid} from 'logisheets-engine'
import type {
    TempBlockChange,
    TempCellChange,
    TempPropChange,
} from 'logisheets-web'
import {
    outlineEdges,
    stepMadeChange,
    stepMadeLine,
    type LineMark,
} from '@/components/temp-mode/review-model'
import {
    areaBox,
    cellRect,
    fromArea,
    LeftTop,
    lineRect,
    sizeRect,
    visible,
    type Rect,
    type Sides,
    visibilityLine,
} from './geometry'
import {valueToString} from './types'
import {tokens} from '@/ui/theme'

const {color, font} = tokens

const FILL = color.reviewTint
const EDGE = color.reviewMark
const GHOST = color.inkFaint
/** How far the marks of steps not in focus fade. */
export const FADED = 0.3
const CORNER = 6
/** An inserted run's header tint, a shade stronger than the cell fill. */
const HEADER_FILL = color.reviewLine
const SEAM = color.warning
/** A removed block's tint, under its red outline. */
const REMOVED_FILL = color.warningTint
/** The bar on a header edge whose row height or column width was set. */
const SIZE_BAR = 3

export function strokeSides(
    ctx: CanvasRenderingContext2D,
    {r, sides}: {r: Rect; sides: Sides}
) {
    // Just inside the box, so the line is not cut by the cells' clip.
    const x0 = Math.round(r.x) + 1
    const y0 = Math.round(r.y) + 1
    const x1 = Math.round(r.x + r.w) - 1
    const y1 = Math.round(r.y + r.h) - 1
    ctx.beginPath()
    if (sides.top) line(ctx, x0, y0, x1, y0)
    if (sides.right) line(ctx, x1, y0, x1, y1)
    if (sides.bottom) line(ctx, x0, y1, x1, y1)
    if (sides.left) line(ctx, x0, y0, x0, y1)
    ctx.stroke()
}

export function paintBlocks(
    ctx: CanvasRenderingContext2D,
    grid: Grid,
    blocks: readonly TempBlockChange[],
    focus: number | null
) {
    for (const b of blocks) {
        ctx.globalAlpha = focus === null || b.step === focus ? 1 : FADED
        const from = fromArea(b)
        const was = from && areaBox(grid, from)
        if (was) {
            ctx.strokeStyle = GHOST
            ctx.lineWidth = 1
            ctx.setLineDash([3, 3])
            strokeSides(ctx, was)
        }
        const box = areaBox(grid, b)
        if (!box) continue
        if (b.kind === 'removed') {
            ctx.fillStyle = REMOVED_FILL
            ctx.fillRect(box.r.x, box.r.y, box.r.w, box.r.h)
        }
        ctx.strokeStyle = b.kind === 'removed' ? SEAM : EDGE
        ctx.lineWidth = 2
        ctx.setLineDash([6, 3])
        strokeSides(ctx, box)
    }
    ctx.setLineDash([])
    ctx.globalAlpha = 1
}

export function paintLines(
    ctx: CanvasRenderingContext2D,
    grid: Grid,
    lines: readonly LineMark[],
    focus: number | null,
    host: {w: number; h: number}
) {
    for (const l of lines) {
        const r = lineRect(grid, l, host)
        if (!r) continue
        ctx.globalAlpha = focus === null || stepMadeLine(l, focus) ? 1 : FADED
        if (l.kind === 'inserted') {
            ctx.fillStyle = l.blockId !== undefined ? EDGE : HEADER_FILL
            ctx.fillRect(r.x, r.y, r.w, r.h)
            continue
        }
        ctx.fillStyle = SEAM
        // 2px, centred on the boundary between the lines either side.
        if (l.isRow) ctx.fillRect(r.x, Math.round(r.y) - 1, r.w, 2)
        else ctx.fillRect(Math.round(r.x) - 1, r.y, 2, r.h)
    }
    ctx.globalAlpha = 1
}

/**
 * Rows and columns hidden: an amber dashed seam across the layer where they
 * went, on the cells canvas. A deleted run's seam is solid red; these are
 * still there, only out of sight.
 */
export function paintHidden(
    ctx: CanvasRenderingContext2D,
    grid: Grid,
    props: readonly TempPropChange[],
    focus: number | null,
    host: {w: number; h: number}
) {
    ctx.strokeStyle = EDGE
    ctx.lineWidth = 2
    ctx.setLineDash([6, 3])
    for (const p of props) {
        if (p.kind !== 'rowsHidden' && p.kind !== 'colsHidden') continue
        const l = visibilityLine(p)
        const r = lineRect(grid, l, host)
        if (!r) continue
        ctx.globalAlpha = focus === null || p.steps.includes(focus) ? 1 : FADED
        ctx.beginPath()
        if (l.isRow) {
            const y = Math.round(r.y)
            ctx.moveTo(r.x, y)
            ctx.lineTo(r.x + r.w, y)
        } else {
            const x = Math.round(r.x)
            ctx.moveTo(x, r.y)
            ctx.lineTo(x, r.y + r.h)
        }
        ctx.stroke()
    }
    ctx.setLineDash([])
    ctx.globalAlpha = 1
}

/**
 * Rows and columns shown again: their header cells filled, as inserted
 * lines' are, on the headers canvas.
 */
export function paintShown(
    ctx: CanvasRenderingContext2D,
    grid: Grid,
    props: readonly TempPropChange[],
    focus: number | null,
    host: {w: number; h: number}
) {
    ctx.fillStyle = HEADER_FILL
    for (const p of props) {
        if (p.kind !== 'rowsShown' && p.kind !== 'colsShown') continue
        const r = lineRect(grid, visibilityLine(p), host)
        if (!r) continue
        ctx.globalAlpha = focus === null || p.steps.includes(focus) ? 1 : FADED
        ctx.fillRect(r.x, r.y, r.w, r.h)
    }
    ctx.globalAlpha = 1
}

/**
 * Merges made (amber dashes round the area) and split (red dashes round
 * where the merge was), on the cells canvas.
 */
export function paintMerges(
    ctx: CanvasRenderingContext2D,
    grid: Grid,
    props: readonly TempPropChange[],
    focus: number | null
) {
    for (const p of props) {
        if (p.kind !== 'merged' && p.kind !== 'unmerged') continue
        const box = areaBox(grid, p)
        if (!box) continue
        ctx.globalAlpha = focus === null || p.steps.includes(focus) ? 1 : FADED
        ctx.strokeStyle = p.kind === 'merged' ? EDGE : SEAM
        ctx.lineWidth = p.kind === 'merged' ? 2 : 1
        ctx.setLineDash(p.kind === 'merged' ? [4, 2] : [2, 2])
        strokeSides(ctx, box)
    }
    ctx.setLineDash([])
    ctx.globalAlpha = 1
}

/**
 * Row heights and column widths set: a bar on the header's moving edge —
 * the bottom of a row number, the right of a column letter.
 */
export function paintSizes(
    ctx: CanvasRenderingContext2D,
    grid: Grid,
    props: readonly TempPropChange[],
    focus: number | null,
    host: {w: number; h: number}
) {
    ctx.fillStyle = EDGE
    for (const p of props) {
        if (p.kind !== 'rowHeight' && p.kind !== 'colWidth') continue
        const r = sizeRect(grid, p, host)
        if (!r) continue
        ctx.globalAlpha = focus === null || p.steps.includes(focus) ? 1 : FADED
        if (p.kind === 'rowHeight')
            ctx.fillRect(r.x, Math.round(r.y + r.h) - SIZE_BAR, r.w, SIZE_BAR)
        else ctx.fillRect(Math.round(r.x + r.w) - SIZE_BAR, r.y, SIZE_BAR, r.h)
    }
    ctx.globalAlpha = 1
}

/** Size a canvas for the screen's pixel ratio and clear it. */
export function prepare(
    canvas: HTMLCanvasElement | null,
    size: {w: number; h: number},
    hostWin: Window
): CanvasRenderingContext2D | null {
    if (!canvas) return null
    // The window this view is in: a popped-out view can be on another screen.
    const dpr = hostWin.devicePixelRatio || 1
    canvas.width = Math.round(size.w * dpr)
    canvas.height = Math.round(size.h * dpr)
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, size.w, size.h)
    return ctx
}

export function paint(
    ctx: CanvasRenderingContext2D,
    grid: Grid,
    changes: readonly TempCellChange[],
    focus: number | null
) {
    const alphaOf = (c: TempCellChange) =>
        focus === null || stepMadeChange(c, focus) ? 1 : FADED

    // Cells, then the outline over them, then the corners on top.
    for (const c of changes) {
        if (c.kind !== 'written' && c.kind !== 'cleared') continue
        const r = cellRect(grid, c.row, c.col)
        ctx.globalAlpha = alphaOf(c)
        ctx.fillStyle = FILL
        ctx.fillRect(r.x, r.y, r.w, r.h)
        if (c.kind === 'cleared') ghostText(ctx, r, valueToString(c.oldValue))
    }

    const outline = (
        group: readonly TempCellChange[],
        dash: number[]
    ): void => {
        const byPlace = new Map(group.map((c) => [`${c.row}:${c.col}`, c]))
        ctx.strokeStyle = EDGE
        ctx.lineWidth = 1
        ctx.setLineDash(dash)
        for (const e of outlineEdges(group)) {
            const c = byPlace.get(`${e.row}:${e.col}`)!
            const r = cellRect(grid, e.row, e.col)
            // Half-pixel offsets keep a 1px line crisp.
            const x0 = Math.round(r.x) + 0.5
            const y0 = Math.round(r.y) + 0.5
            const x1 = Math.round(r.x + r.w) - 0.5
            const y1 = Math.round(r.y + r.h) - 0.5
            ctx.globalAlpha = alphaOf(c)
            ctx.beginPath()
            if (e.side === 'top') line(ctx, x0, y0, x1 + 1, y0)
            if (e.side === 'bottom') line(ctx, x0, y1, x1 + 1, y1)
            if (e.side === 'left') line(ctx, x0, y0, x0, y1 + 1)
            if (e.side === 'right') line(ctx, x1, y0, x1, y1 + 1)
            ctx.stroke()
        }
        ctx.setLineDash([])
    }
    outline(
        changes.filter((c) => c.kind === 'written' || c.kind === 'cleared'),
        []
    )
    outline(
        changes.filter((c) => c.kind === 'styleOnly'),
        [3, 2]
    )

    ctx.fillStyle = EDGE
    for (const c of changes) {
        if (c.kind !== 'recalculated') continue
        const r = cellRect(grid, c.row, c.col)
        const size = Math.min(CORNER, r.w / 2, r.h / 2)
        ctx.globalAlpha = alphaOf(c)
        ctx.beginPath()
        ctx.moveTo(r.x + r.w - 1, r.y + r.h - 1 - size)
        ctx.lineTo(r.x + r.w - 1, r.y + r.h - 1)
        ctx.lineTo(r.x + r.w - 1 - size, r.y + r.h - 1)
        ctx.closePath()
        ctx.fill()
    }
    ctx.globalAlpha = 1
}

export function line(
    ctx: CanvasRenderingContext2D,
    x0: number,
    y0: number,
    x1: number,
    y1: number
) {
    ctx.moveTo(x0, y0)
    ctx.lineTo(x1, y1)
}

/** The old value of a cleared cell, grey and struck through. */
export function ghostText(
    ctx: CanvasRenderingContext2D,
    r: Rect,
    text: string
) {
    if (!text) return
    const size = Math.max(9, Math.min(12, r.h - 6))
    ctx.save()
    ctx.beginPath()
    ctx.rect(r.x, r.y, r.w, r.h)
    ctx.clip()
    ctx.font = `${size}px ${font.interface}`
    ctx.fillStyle = GHOST
    ctx.textBaseline = 'middle'
    const x = r.x + 3
    const y = r.y + r.h / 2
    ctx.fillText(text, x, y)
    const w = Math.min(ctx.measureText(text).width, r.w - 6)
    ctx.fillRect(x, Math.round(y), w, 1)
    ctx.restore()
}

/**
 * Paint every mark: on `cells`, the blocks, cells and the grid part of each
 * seam, never over the headers; on `headers`, the header tints and the
 * header part of each seam, over the two strips but not the corner.
 */
export function paintAll(
    cells: CanvasRenderingContext2D,
    headers: CanvasRenderingContext2D,
    grid: Grid,
    marks: {
        changes: readonly TempCellChange[]
        lines: readonly LineMark[]
        blocks: readonly TempBlockChange[]
        props: readonly TempPropChange[]
    },
    focus: number | null,
    size: {w: number; h: number}
) {
    const inView = marks.changes.filter((c) => visible(grid, c))
    cells.save()
    cells.beginPath()
    cells.rect(LeftTop.width, LeftTop.height, size.w, size.h)
    cells.clip()
    paintBlocks(cells, grid, marks.blocks, focus)
    paintMerges(cells, grid, marks.props, focus)
    paint(cells, grid, inView, focus)
    paintLines(cells, grid, marks.lines, focus, size)
    paintHidden(cells, grid, marks.props, focus, size)
    cells.restore()
    headers.save()
    headers.beginPath()
    headers.rect(0, LeftTop.height, LeftTop.width, size.h)
    headers.rect(LeftTop.width, 0, size.w, LeftTop.height)
    headers.clip()
    paintLines(headers, grid, marks.lines, focus, size)
    paintSizes(headers, grid, marks.props, focus, size)
    paintShown(headers, grid, marks.props, focus, size)
    headers.restore()
}
