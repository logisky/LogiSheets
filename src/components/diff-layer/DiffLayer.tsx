/**
 * DiffLayer — marks what the open review changed, on the grid.
 *
 * One canvas over the engine's, painted with `mix-blend-mode: multiply` so
 * a tint darkens the cell beneath it instead of covering its text. Four
 * marks, one per kind of change (see `TempChangeKind`):
 *
 *   - written:      amber fill; touching cells merge into one region with a
 *                   single hairline round the outside and none inside.
 *   - cleared:      the same fill, plus the old value in grey, struck through,
 *                   so an emptied cell does not look untouched.
 *   - recalculated: no fill, a small amber corner at the bottom right (Excel
 *                   puts comments top right; this keeps clear of them).
 *   - styleOnly:    a dashed hairline only.
 *
 * Rows and columns get two more, kept off the cells so they cover no data:
 *
 *   - inserted:     the run's row numbers / column letters tinted amber.
 *   - removed:      a red seam where the run was, across headers and grid,
 *                   with a small "N rows deleted" tag on it. The engine
 *                   places a gap after the nearest line before it that still
 *                   exists, so it does not drift as lines shift; removals
 *                   that meet at one gap are one seam (see `LineMark`).
 *
 * Blocks the branch created, removed or moved get an outline of their own,
 * with a tag on its top edge naming what happened:
 *
 *   - created:      a dashed amber outline round the block.
 *   - moved:        the same where it is now, and a grey dashed outline
 *                   where it was.
 *   - removed:      a dashed red outline, faintly tinted, where it was.
 *
 * While a step is singled out in the review panel, every other step's marks
 * fade. Hovering a mark opens a card with before/after, the formula and the
 * step that made it. The layer never takes a pointer event: hover is a
 * document-level hit test, so clicks and drags reach the grid untouched.
 */

import {FC, useEffect, useMemo, useRef, useState} from 'react'
import {observer} from 'mobx-react-lite'
import {useTranslation} from 'react-i18next'
import type {Grid} from 'logisheets-engine'
import {
    toA1notation,
    xForColEnd,
    xForColStart,
    yForRowEnd,
    yForRowStart,
} from 'logisheets-engine'
import type {
    TempBlockChange,
    TempCellChange,
    TempLineChange,
} from 'logisheets-web'
import {globalStore} from '@/store'
import {useHostWindow} from '@/ui/popout-window'
import {
    outlineEdges,
    stepMadeChange,
    stepMadeLine,
    type LineMark,
} from '@/components/temp-mode/review-model'
import {
    authorKind,
    authorText,
    stepLabel,
} from '@/components/temp-mode/step-text'
import {valueToString} from './types'
import styles from './diff-layer.module.scss'

/** Matches LeftTop in EngineCanvas: the row/column header sizes. */
const LeftTop = {width: 32, height: 24}

/** Temp mode's amber (see temp-mode.module.scss). */
const FILL = '#fcefd4'
const EDGE = '#e9b44c'
const GHOST = '#98a2b3'
/** How far the marks of steps not in focus fade. */
const FADED = 0.3
const CORNER = 6
const HOVER_DELAY_MS = 300
/** An inserted run's header tint, a shade stronger than the cell fill. */
const HEADER_FILL = '#f7dca4'
const SEAM = '#d14343'
/** How close (px) the pointer must come to a seam to hover it. */
const SEAM_REACH = 3
/** The seam's tag: where it sits along the seam, and roughly how big. */
const TAG_INSET = 6
const TAG_SIZE = {w: 110, h: 16}

export interface DiffLayerProps {
    grid: Grid | null
    sheetIdx: number
}

interface Rect {
    x: number
    y: number
    w: number
    h: number
}

function cellRect(grid: Grid, row: number, col: number): Rect {
    const x = LeftTop.width + xForColStart(col, grid)
    const y = LeftTop.height + yForRowStart(row, grid)
    return {
        x,
        y,
        w: Math.max(0, LeftTop.width + xForColEnd(col, grid) - x),
        h: Math.max(0, LeftTop.height + yForRowEnd(row, grid) - y),
    }
}

function visible(grid: Grid, c: {row: number; col: number}): boolean {
    const r0 = grid.rows[0]?.idx
    const r1 = grid.rows[grid.rows.length - 1]?.idx
    const c0 = grid.columns[0]?.idx
    const c1 = grid.columns[grid.columns.length - 1]?.idx
    if (r0 === undefined || c0 === undefined) return false
    return c.row >= r0 && c.row <= r1! && c.col >= c0 && c.col <= c1!
}

/** How close (px) the pointer must come to a block's outline to hover it. */
const BLOCK_REACH = 4
/** A removed block's tint, under its red outline. */
const REMOVED_FILL = '#fdecea'
/** The block tag's rough size, for hovering it. */
const BLOCK_TAG = {w: 140, h: 16}

type Sides = {top: boolean; right: boolean; bottom: boolean; left: boolean}

/**
 * Where a block-sized area sits on screen, clipped to the view, and which of
 * its sides are in view (a side scrolled away is not drawn). `null` when
 * none of it shows.
 */
function areaBox(
    grid: Grid,
    a: {row: number; col: number; rowCount: number; colCount: number}
): {r: Rect; sides: Sides} | null {
    const r0 = grid.rows[0]?.idx
    const r1 = grid.rows[grid.rows.length - 1]?.idx
    const c0 = grid.columns[0]?.idx
    const c1 = grid.columns[grid.columns.length - 1]?.idx
    if (r0 === undefined || r1 === undefined) return null
    if (c0 === undefined || c1 === undefined) return null
    const lastRow = a.row + a.rowCount - 1
    const lastCol = a.col + a.colCount - 1
    const rlo = Math.max(a.row, r0)
    const rhi = Math.min(lastRow, r1)
    const clo = Math.max(a.col, c0)
    const chi = Math.min(lastCol, c1)
    if (rlo > rhi || clo > chi) return null
    const x = LeftTop.width + xForColStart(clo, grid)
    const y = LeftTop.height + yForRowStart(rlo, grid)
    return {
        r: {
            x,
            y,
            w: LeftTop.width + xForColEnd(chi, grid) - x,
            h: LeftTop.height + yForRowEnd(rhi, grid) - y,
        },
        sides: {
            top: a.row >= r0,
            right: lastCol <= c1,
            bottom: lastRow <= r1,
            left: a.col >= c0,
        },
    }
}

/** Where a moved block used to be, as an area. */
function fromArea(b: TempBlockChange) {
    if (b.kind !== 'moved' || b.fromRow === undefined) return null
    if (b.fromCol === undefined) return null
    return {
        row: b.fromRow,
        col: b.fromCol,
        rowCount: b.rowCount,
        colCount: b.colCount,
    }
}

function strokeSides(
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

function paintBlocks(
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

/** Where a block's tag sits: on its top edge, a little in from the left. */
function blockTagPlace(r: Rect): {x: number; y: number} {
    return {x: r.x + TAG_INSET, y: r.y}
}

/** Whether (x, y) is on a block change's outline (either place) or tag. */
function hitsBlock(grid: Grid, b: TempBlockChange, x: number, y: number) {
    const near = (box: {r: Rect; sides: Sides}) => {
        const {r, sides} = box
        const inX = x >= r.x - BLOCK_REACH && x <= r.x + r.w + BLOCK_REACH
        const inY = y >= r.y - BLOCK_REACH && y <= r.y + r.h + BLOCK_REACH
        return (
            (sides.top && inX && Math.abs(y - r.y) <= BLOCK_REACH) ||
            (sides.bottom && inX && Math.abs(y - (r.y + r.h)) <= BLOCK_REACH) ||
            (sides.left && inY && Math.abs(x - r.x) <= BLOCK_REACH) ||
            (sides.right && inY && Math.abs(x - (r.x + r.w)) <= BLOCK_REACH)
        )
    }
    const box = areaBox(grid, b)
    if (box) {
        if (near(box)) return box.r
        if (box.sides.top) {
            const tag = blockTagPlace(box.r)
            if (
                x >= tag.x &&
                x < tag.x + BLOCK_TAG.w &&
                Math.abs(y - tag.y) <= BLOCK_TAG.h / 2
            )
                return box.r
        }
    }
    const from = fromArea(b)
    const was = from && areaBox(grid, from)
    if (was && near(was)) return was.r
    return null
}

/** Width of the bar on a block's edge that marks its inserted lines. */
const BLOCK_BAR = 3

/**
 * Where a line mark shows on screen. A sheet's lines: for `inserted`, the
 * band in the header strip; for `removed`, a zero-thickness seam spanning the
 * layer. A block's lines stay inside the block: `inserted` is a thin bar on
 * its left edge (rows) or top edge (columns), `removed` a seam across just
 * the block. `null` when scrolled out of view.
 */
function lineRect(
    grid: Grid,
    l: LineMark,
    host: {w: number; h: number}
): Rect | null {
    const along = l.isRow ? grid.rows : grid.columns
    const first = along[0]?.idx
    const last = along[along.length - 1]?.idx
    if (first === undefined || last === undefined) return null
    const start = l.isRow ? yForRowStart : xForColStart
    const end = l.isRow ? yForRowEnd : xForColEnd
    const offset = l.isRow ? LeftTop.height : LeftTop.width

    // The extent across: the whole layer, or the block's visible part.
    let across: {a: number; b: number} = l.isRow
        ? {a: 0, b: host.w}
        : {a: 0, b: host.h}
    if (l.blockId !== undefined) {
        const other = l.isRow ? grid.columns : grid.rows
        const o0 = other[0]?.idx
        const o1 = other[other.length - 1]?.idx
        if (o0 === undefined || o1 === undefined) return null
        const lo = Math.max(l.crossStart, o0)
        const hi = Math.min(l.crossStart + l.crossCount - 1, o1)
        if (lo > hi) return null
        const oStart = l.isRow ? xForColStart : yForRowStart
        const oEnd = l.isRow ? xForColEnd : yForRowEnd
        const oOffset = l.isRow ? LeftTop.width : LeftTop.height
        across = {a: oOffset + oStart(lo, grid), b: oOffset + oEnd(hi, grid)}
        // The bar sits on the block's own edge; off-screen edge, no bar.
        if (l.kind === 'inserted' && lo !== l.crossStart) return null
    }
    const box = (pa: number, pb: number, qa: number, qb: number): Rect =>
        l.isRow
            ? {x: qa, y: pa, w: qb - qa, h: pb - pa}
            : {x: pa, y: qa, w: pb - pa, h: qb - qa}

    if (l.kind === 'removed') {
        if (l.start < first || l.start > last + 1) return null
        const at =
            offset + (l.start > last ? end(last, grid) : start(l.start, grid))
        return box(at, at, across.a, across.b)
    }
    const lo = Math.max(l.start, first)
    const hi = Math.min(l.start + l.count - 1, last)
    if (lo > hi) return null
    const a = offset + start(lo, grid)
    const b = offset + end(hi, grid)
    if (l.blockId !== undefined)
        return box(a, b, across.a, across.a + BLOCK_BAR)
    return l.isRow
        ? {x: 0, y: a, w: LeftTop.width, h: b - a}
        : {x: a, y: 0, w: b - a, h: LeftTop.height}
}

function paintLines(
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

/** Size a canvas for the screen's pixel ratio and clear it. */
function prepare(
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

function paint(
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

function line(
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
function ghostText(ctx: CanvasRenderingContext2D, r: Rect, text: string) {
    if (!text) return
    const size = Math.max(9, Math.min(12, r.h - 6))
    ctx.save()
    ctx.beginPath()
    ctx.rect(r.x, r.y, r.w, r.h)
    ctx.clip()
    ctx.font = `${size}px system-ui, sans-serif`
    ctx.fillStyle = GHOST
    ctx.textBaseline = 'middle'
    const x = r.x + 3
    const y = r.y + r.h / 2
    ctx.fillText(text, x, y)
    const w = Math.min(ctx.measureText(text).width, r.w - 6)
    ctx.fillRect(x, Math.round(y), w, 1)
    ctx.restore()
}

export const DiffLayer: FC<DiffLayerProps> = observer(function DiffLayer({
    grid,
    sheetIdx,
}) {
    const hostWin = useHostWindow()
    const rootRef = useRef<HTMLDivElement>(null)
    const cellsCanvasRef = useRef<HTMLCanvasElement>(null)
    const headersCanvasRef = useRef<HTMLCanvasElement>(null)
    const [size, setSize] = useState({w: 0, h: 0})

    const show = globalStore.isTempMode && globalStore.showTempChanges
    const all = globalStore.tempChanges
    const allLines = globalStore.tempLineMarks
    const allBlocks = globalStore.tempBlocks
    const changes = useMemo(
        () => (show ? all.filter((c) => c.sheetIdx === sheetIdx) : []),
        [show, all, sheetIdx]
    )
    const lines = useMemo(
        () => (show ? allLines.filter((l) => l.sheetIdx === sheetIdx) : []),
        [show, allLines, sheetIdx]
    )
    const blocks = useMemo(
        () => (show ? allBlocks.filter((b) => b.sheetIdx === sheetIdx) : []),
        [show, allBlocks, sheetIdx]
    )
    const focus = globalStore.focusedTempStep

    useEffect(() => {
        const root = rootRef.current
        if (!root) return
        const measure = () =>
            setSize((prev) =>
                prev.w === root.clientWidth && prev.h === root.clientHeight
                    ? prev
                    : {w: root.clientWidth, h: root.clientHeight}
            )
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(root)
        return () => observer.disconnect()
    }, [])

    useEffect(() => {
        const cells = prepare(cellsCanvasRef.current, size, hostWin)
        const headers = prepare(headersCanvasRef.current, size, hostWin)
        if (!cells || !headers) return
        if (
            !grid ||
            (changes.length === 0 && lines.length === 0 && blocks.length === 0)
        )
            return
        const inView = changes.filter((c) => visible(grid, c))
        // Cell marks and the grid part of a seam: never over the headers.
        cells.save()
        cells.beginPath()
        cells.rect(LeftTop.width, LeftTop.height, size.w, size.h)
        cells.clip()
        paintBlocks(cells, grid, blocks, focus)
        paint(cells, grid, inView, focus)
        paintLines(cells, grid, lines, focus, size)
        cells.restore()
        // Header tints and the header part of a seam: only over the two
        // header strips, not the corner.
        headers.save()
        headers.beginPath()
        headers.rect(0, LeftTop.height, LeftTop.width, size.h)
        headers.rect(LeftTop.width, 0, size.w, LeftTop.height)
        headers.clip()
        paintLines(headers, grid, lines, focus, size)
        headers.restore()
    }, [grid, changes, lines, blocks, focus, size, hostWin])

    const card = useHoverCard(rootRef, grid, changes, lines, blocks, hostWin)

    // The card is a sibling, not a child: the root multiplies onto the grid,
    // and a card inside it would let the cells show through. The headers are
    // DOM strips stacked above the grid canvas, so their marks need a layer
    // of their own above them; the cell marks stay below charts.
    return (
        <>
            <div ref={rootRef} className={styles['diff-root']}>
                <canvas
                    ref={cellsCanvasRef}
                    className={styles['diff-canvas']}
                    style={{width: size.w, height: size.h}}
                />
            </div>
            <div className={`${styles['diff-root']} ${styles['diff-headers']}`}>
                <canvas
                    ref={headersCanvasRef}
                    className={styles['diff-canvas']}
                    style={{width: size.w, height: size.h}}
                />
            </div>
            {grid && (
                <SeamTags grid={grid} lines={lines} focus={focus} host={size} />
            )}
            {grid && <BlockTags grid={grid} blocks={blocks} focus={focus} />}
            {card && <ChangeCard {...card} />}
        </>
    )
})

/**
 * Where a seam's tag sits: just inside the grid, on the seam — after the
 * row numbers for a row seam, under the column letters for a column seam.
 */
function tagPlace(l: LineMark, r: Rect): {x: number; y: number} {
    if (l.blockId !== undefined)
        return l.isRow
            ? {x: r.x + TAG_INSET, y: r.y}
            : {x: r.x, y: r.y + TAG_INSET}
    return l.isRow
        ? {x: LeftTop.width + TAG_INSET, y: r.y}
        : {x: r.x, y: LeftTop.height + TAG_INSET}
}

/**
 * The words on each seam in view. DOM, not canvas: the canvas multiplies
 * onto the grid, and text there would blend into the cell beneath.
 */
function SeamTags({
    grid,
    lines,
    focus,
    host,
}: {
    grid: Grid
    lines: readonly LineMark[]
    focus: number | null
    host: {w: number; h: number}
}) {
    const {t} = useTranslation()
    return (
        <>
            {lines.map((l) => {
                if (l.kind !== 'removed') return null
                const r = lineRect(grid, l, host)
                if (!r) return null
                const at = tagPlace(l, r)
                const faded = focus !== null && !stepMadeLine(l, focus)
                return (
                    <span
                        key={`${l.blockId ?? '-'}:${l.isRow}:${l.start}`}
                        className={`${styles['seam-tag']} ${
                            l.isRow
                                ? styles['seam-tag-row']
                                : styles['seam-tag-col']
                        }`}
                        style={{
                            left: at.x,
                            top: at.y,
                            opacity: faded ? FADED : 1,
                        }}
                        data-testid="temp-seam-tag"
                    >
                        {t(`ui.tempMode.line.${lineAxis(l)}.tag`, {
                            count: l.count,
                        })}
                    </span>
                )
            })}
        </>
    )
}

/** The words on each changed block in view, on its top edge. */
function BlockTags({
    grid,
    blocks,
    focus,
}: {
    grid: Grid
    blocks: readonly TempBlockChange[]
    focus: number | null
}) {
    const {t} = useTranslation()
    return (
        <>
            {blocks.map((b) => {
                const box = areaBox(grid, b)
                if (!box || !box.sides.top) return null
                const at = blockTagPlace(box.r)
                const faded = focus !== null && b.step !== focus
                return (
                    <span
                        key={`${b.kind}:${b.blockId}`}
                        className={`${styles['block-tag']} ${
                            b.kind === 'removed'
                                ? styles['block-tag-removed']
                                : ''
                        }`}
                        style={{
                            left: at.x,
                            top: at.y,
                            opacity: faded ? FADED : 1,
                        }}
                        data-testid="temp-block-tag"
                    >
                        {t(`ui.tempMode.block.${b.kind}`)}
                        {b.refName ? ` · ${b.refName}` : ''}
                    </span>
                )
            })}
        </>
    )
}

interface CardState {
    change?: TempCellChange
    line?: LineMark
    block?: TempBlockChange
    rect: Rect
    /** Width of the layer, to flip the card left near the right edge. */
    hostWidth: number
}

/**
 * Which change the pointer rests on, after a short delay so the card does
 * not chase the mouse across the grid.
 */
function useHoverCard(
    rootRef: React.RefObject<HTMLDivElement | null>,
    grid: Grid | null,
    changes: readonly TempCellChange[],
    lines: readonly LineMark[],
    blocks: readonly TempBlockChange[],
    hostWin: Window
): CardState | null {
    const [card, setCard] = useState<CardState | null>(null)

    useEffect(() => {
        // New data or a scrolled grid: whatever the card showed may be gone
        // or elsewhere. The next mouse move opens it again. (The pointed step
        // this layer set was released by the previous run's cleanup.)
        setCard(null)
        if (
            !grid ||
            (changes.length === 0 && lines.length === 0 && blocks.length === 0)
        )
            return
        let timer: ReturnType<typeof setTimeout> | undefined
        let pending: TempCellChange | LineMark | TempBlockChange | null = null
        // Whether this layer set the pointed step. Each view has a layer of
        // its own, all listening to the same window: one the pointer is not
        // over must not clear what another one is showing.
        let owned = false
        const clear = () => {
            if (timer) clearTimeout(timer)
            timer = undefined
            pending = null
        }
        const release = () => {
            clear()
            setCard(null)
            if (owned) globalStore.setPointedTempStep(null)
            owned = false
        }
        const onMove = (e: MouseEvent) => {
            const root = rootRef.current
            if (!root) return
            const box = root.getBoundingClientRect()
            const x = e.clientX - box.left
            const y = e.clientY - box.top
            if (x < 0 || y < 0 || x >= box.width || y >= box.height) {
                release()
                return
            }
            const inCells =
                x >= LeftTop.width &&
                y >= LeftTop.height &&
                x < box.width &&
                y < box.height
            const host = {w: box.width, h: box.height}
            // A seam is thin, so it wins over the cell beneath it.
            let hit: CardState | undefined
            for (const l of lines) {
                const r = lineRect(grid, l, host)
                if (!r) continue
                const within = (b: Rect) =>
                    x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h
                let near: boolean
                if (l.kind === 'removed') {
                    // The seam itself, or its tag.
                    const tag = tagPlace(l, r)
                    const tagBox = l.isRow
                        ? {
                              x: tag.x,
                              y: tag.y - TAG_SIZE.h / 2,
                              ...TAG_SIZE,
                          }
                        : {
                              x: tag.x - TAG_SIZE.w / 2,
                              y: tag.y,
                              ...TAG_SIZE,
                          }
                    // Along the seam only as far as it runs: a block's seam
                    // spans the block, not the sheet.
                    const onSeam = l.isRow
                        ? Math.abs(y - r.y) <= SEAM_REACH &&
                          x >= r.x &&
                          x < r.x + r.w
                        : Math.abs(x - r.x) <= SEAM_REACH &&
                          y >= r.y &&
                          y < r.y + r.h
                    near = onSeam || within(tagBox)
                } else if (l.blockId !== undefined) {
                    // The bar is thin: reach a little either side of it.
                    near = within(
                        l.isRow
                            ? {...r, x: r.x - 3, w: r.w + 6}
                            : {...r, y: r.y - 3, h: r.h + 6}
                    )
                } else {
                    near = within(r)
                }
                if (near) {
                    hit = {line: l, rect: r, hostWidth: box.width}
                    break
                }
            }
            if (!hit && inCells) {
                const c = changes.find((c) => {
                    if (!visible(grid, c)) return false
                    const r = cellRect(grid, c.row, c.col)
                    return (
                        x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h
                    )
                })
                if (c)
                    hit = {
                        change: c,
                        rect: cellRect(grid, c.row, c.col),
                        hostWidth: box.width,
                    }
            }
            // A block's outline last: a cell on its edge is the closer
            // change.
            if (!hit && inCells) {
                for (const b of blocks) {
                    const r = hitsBlock(grid, b, x, y)
                    if (r) {
                        hit = {block: b, rect: r, hostWidth: box.width}
                        break
                    }
                }
            }
            if (!hit) {
                release()
                return
            }
            const target = (hit.change ?? hit.line ?? hit.block)!
            if (target === pending) return
            clear()
            pending = target
            const found = hit
            // A seam's card sits by the pointer, not at the layer's edge.
            if (found.line?.kind === 'removed') {
                found.rect = found.line.isRow
                    ? {x, y: found.rect.y, w: 0, h: 0}
                    : {x: found.rect.x, y, w: 0, h: 0}
            }
            const step = found.change
                ? found.change.step
                : found.line
                  ? found.line.parts[0].step
                  : found.block!.step
            timer = setTimeout(() => {
                setCard(found)
                globalStore.setPointedTempStep(step)
                owned = true
            }, HOVER_DELAY_MS)
        }
        const doc = hostWin.document
        doc.addEventListener('mousemove', onMove)
        return () => {
            clear()
            if (owned) globalStore.setPointedTempStep(null)
            doc.removeEventListener('mousemove', onMove)
        }
    }, [rootRef, grid, changes, lines, blocks, hostWin])

    return card
}

const CARD_WIDTH = 240

const ChangeCard = observer(function ChangeCard({
    change,
    line,
    block,
    rect,
    hostWidth,
}: CardState) {
    const right = rect.x + rect.w + 8
    const left =
        right + CARD_WIDTH > hostWidth ? rect.x - CARD_WIDTH - 8 : right
    return (
        <div
            className={styles['diff-card']}
            style={{
                left: Math.max(LeftTop.width, left),
                top: Math.max(0, rect.y),
            }}
            data-testid="temp-change-card"
        >
            {change && (
                <>
                    <CellCardBody change={change} />
                    <StepLine
                        idx={change.step}
                        caused={change.kind === 'recalculated'}
                    />
                </>
            )}
            {line && <LineCardBody line={line} />}
            {block && (
                <>
                    <BlockCardBody block={block} />
                    <StepLine idx={block.step} caused={false} />
                </>
            )}
        </div>
    )
})

function CellCardBody({change}: {change: TempCellChange}) {
    const {t} = useTranslation()
    const where = `${toA1notation(change.col)}${change.row + 1}`
    const valueText = (v: TempCellChange['oldValue']) =>
        valueToString(v) || String(t('ui.tempMode.card.blank'))
    const formulaChanged = change.oldFormula !== change.newFormula
    return (
        <>
            <div className={styles['card-head']}>
                <b>{where}</b> · {t(`ui.tempMode.kind.${change.kind}`)}
            </div>
            {change.kind !== 'styleOnly' && (
                <div className={styles['card-values']}>
                    <span className={styles['card-key']}>
                        {t('ui.tempMode.card.before')}
                    </span>
                    <span className={styles['card-old']}>
                        {valueText(change.oldValue)}
                    </span>
                    <span className={styles['card-key']}>
                        {t('ui.tempMode.card.after')}
                    </span>
                    <span>{valueText(change.newValue)}</span>
                </div>
            )}
            {formulaChanged ? (
                <>
                    {change.oldFormula !== undefined && (
                        <div
                            className={`${styles['card-formula']} ${styles['card-old']}`}
                        >
                            ={change.oldFormula}
                        </div>
                    )}
                    {change.newFormula !== undefined && (
                        <div className={styles['card-formula']}>
                            ={change.newFormula}
                        </div>
                    )}
                </>
            ) : (
                change.newFormula !== undefined && (
                    <div className={styles['card-formula']}>
                        ={change.newFormula}
                    </div>
                )
            )}
        </>
    )
}

/** A block-sized area in A1 notation: `B2:D9`. */
function areaName(a: {
    row: number
    col: number
    rowCount: number
    colCount: number
}): string {
    const end = `${toA1notation(a.col + a.colCount - 1)}${a.row + a.rowCount}`
    return `${toA1notation(a.col)}${a.row + 1}:${end}`
}

function BlockCardBody({block}: {block: TempBlockChange}) {
    const {t} = useTranslation()
    const here = areaName(block)
    const from = fromArea(block)
    let where: string
    if (block.kind === 'removed')
        where = t('ui.tempMode.block.was', {range: here})
    else if (block.kind === 'moved')
        where = from
            ? t('ui.tempMode.block.from', {from: areaName(from), to: here})
            : t('ui.tempMode.block.fromGone', {to: here})
    else where = t('ui.tempMode.block.at', {range: here})
    return (
        <>
            <div className={styles['card-head']}>
                <b>{t(`ui.tempMode.block.${block.kind}`)}</b>
                {block.refName ? ` · ${block.refName}` : ''}
            </div>
            <div className={styles['card-label']}>{where}</div>
        </>
    )
}

/** A row number or column letter, as the headers show it. */
function lineName(isRow: boolean, idx: number): string {
    return isRow ? String(idx + 1) : toA1notation(idx)
}

/**
 * A line mark's card: what happened in all, then each part with the step
 * that made it — a gap several removals met at lists them all.
 */
/** Which set of line strings: the sheet's rows/columns or a block's. */
function lineAxis(l: {isRow: boolean; blockId?: number}): string {
    if (l.blockId !== undefined) return l.isRow ? 'blockRows' : 'blockCols'
    return l.isRow ? 'rows' : 'cols'
}

function LineCardBody({line}: {line: LineMark}) {
    const {t} = useTranslation()
    const axis = lineAxis(line)
    const rangeOf = (p: TempLineChange) => {
        const from = p.kind === 'removed' ? p.originalStart! : p.start
        // A block's old place is its own row / column number in the block.
        const name = (i: number) =>
            p.kind === 'removed' && p.blockId !== undefined
                ? String(i + 1)
                : lineName(p.isRow, i)
        return {count: p.count, from: name(from), to: name(from + p.count - 1)}
    }
    return (
        <>
            <div className={styles['card-head']}>
                <b>
                    {t(`ui.tempMode.line.${axis}.${line.kind}`, {
                        count: line.count,
                    })}
                </b>
            </div>
            {line.parts.map((p, i) => (
                <div key={i} className={styles['card-part']}>
                    <div className={styles['card-label']}>
                        {t(
                            p.kind === 'removed'
                                ? `ui.tempMode.line.${axis}.was`
                                : `ui.tempMode.line.${axis}.at`,
                            rangeOf(p)
                        )}
                    </div>
                    <StepLine idx={p.step} caused={false} />
                </div>
            ))}
        </>
    )
}

const StepLine = observer(function StepLine({
    idx,
    caused,
}: {
    idx: number
    caused: boolean
}) {
    const {t} = useTranslation()
    const step = globalStore.tempSteps[idx]
    if (!step) return null
    return (
        <div className={styles['card-step']}>
            {t(
                caused
                    ? 'ui.tempMode.card.causedBy'
                    : 'ui.tempMode.card.madeBy',
                {
                    n: step.idx + 1,
                }
            )}
            <span
                className={`${styles['card-author']} ${
                    styles[`author-${authorKind(step.author)}`]
                }`}
            >
                {authorText(step.author, t)}
            </span>
            <span className={styles['card-label']}>
                {stepLabel(step.label, t)}
            </span>
        </div>
    )
})

export default DiffLayer
