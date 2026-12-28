/**
 * Where the review's marks sit on screen, and which one a point is on. Pure:
 * everything here takes the grid's layout and returns rectangles, so it can
 * be tested without a canvas.
 */

import type {Grid} from 'logisheets-engine'
import {
    isCellInGridWindow,
    toA1notation,
    xForColEnd,
    xForColStart,
    yForRowEnd,
    yForRowStart,
} from 'logisheets-engine'
import type {
    TempBlockChange,
    TempCellChange,
    TempPropChange,
} from 'logisheets-web'
import type {LineMark} from '@/components/temp-mode/review-model'

/** Matches LeftTop in EngineCanvas: the row/column header sizes. */
export const LeftTop = {width: 32, height: 24}

/** How close (px) the pointer must come to a seam to hover it. */
const SEAM_REACH = 3
/** How far in along its seam or edge a tag sits. */
const TAG_INSET = 6
/** How close (px) the pointer must come to a block's outline to hover it. */
const BLOCK_REACH = 4
/** Width of the bar on a block's edge that marks its inserted lines. */
export const BLOCK_BAR = 3

export interface Rect {
    x: number
    y: number
    w: number
    h: number
}

export function cellRect(grid: Grid, row: number, col: number): Rect {
    const x = LeftTop.width + xForColStart(col, grid)
    const y = LeftTop.height + yForRowStart(row, grid)
    return {
        x,
        y,
        w: Math.max(0, LeftTop.width + xForColEnd(col, grid) - x),
        h: Math.max(0, LeftTop.height + yForRowEnd(row, grid) - y),
    }
}

export function visible(grid: Grid, c: {row: number; col: number}): boolean {
    return isCellInGridWindow(grid, c.row, c.col)
}

/** Whether any line of `from..=to` is on screen: with frozen lines, the ones
 *  between the grid's first and last can all be scrolled past. */
const anyShown = (
    lines: readonly {idx: number}[],
    from: number,
    to: number
): boolean => lines.some((l) => l.idx >= from && l.idx <= to)

export type Sides = {
    top: boolean
    right: boolean
    bottom: boolean
    left: boolean
}

/**
 * Where a block-sized area sits on screen, clipped to the view, and which of
 * its sides are in view (a side scrolled away is not drawn). `null` when
 * none of it shows.
 */
export function areaBox(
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
    if (!anyShown(grid.rows, rlo, rhi) || !anyShown(grid.columns, clo, chi))
        return null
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
export function fromArea(b: TempBlockChange) {
    if (b.kind !== 'moved' || b.fromRow === undefined) return null
    if (b.fromCol === undefined) return null
    return {
        row: b.fromRow,
        col: b.fromCol,
        rowCount: b.rowCount,
        colCount: b.colCount,
    }
}

/** Where a block's tag sits: on its top edge, a little in from the left. */
export function blockTagPlace(r: Rect): {x: number; y: number} {
    return {x: r.x + TAG_INSET, y: r.y}
}

/**
 * A block settings tag: where a block's own tag goes, or on its bottom edge
 * when the block has that tag too (it was moved).
 */
export function blockSettingsTagPlace(
    r: Rect,
    taken: boolean
): {x: number; y: number} {
    return {x: r.x + TAG_INSET, y: taken ? r.y + r.h : r.y}
}

/** The header cell of a row (`rowHeight`) or column (`colWidth`) change. */
export function sizeRect(
    grid: Grid,
    p: TempPropChange,
    host: {w: number; h: number}
): Rect | null {
    const isRow = p.kind === 'rowHeight'
    return lineRect(
        grid,
        {
            sheetIdx: p.sheetIdx ?? 0,
            crossStart: 0,
            crossCount: 0,
            isRow,
            kind: 'inserted',
            start: isRow ? p.row : p.col,
            count: 1,
            parts: [],
        },
        host
    )
}

/**
 * A run of lines hidden or shown, as the line mark it is drawn like: a hidden
 * run takes no space, so it is a seam where it was, as deleted lines are; a
 * shown run is there again, filled on the header as inserted lines are.
 */
export function visibilityLine(p: TempPropChange): LineMark {
    const isRow = p.kind === 'rowsHidden' || p.kind === 'rowsShown'
    return {
        sheetIdx: p.sheetIdx ?? 0,
        crossStart: 0,
        crossCount: 0,
        isRow,
        kind:
            p.kind === 'rowsHidden' || p.kind === 'colsHidden'
                ? 'removed'
                : 'inserted',
        start: isRow ? p.row : p.col,
        count: isRow ? p.rowCount : p.colCount,
        parts: [],
    }
}

/** Whether (x, y) is on a block change's outline, where it is or was. */
export function hitsBlock(
    grid: Grid,
    b: TempBlockChange,
    x: number,
    y: number
) {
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
    }
    const from = fromArea(b)
    const was = from && areaBox(grid, from)
    if (was && near(was)) return was.r
    return null
}

/**
 * Where a line mark shows on screen. A sheet's lines: for `inserted`, the
 * band in the header strip; for `removed`, a zero-thickness seam spanning the
 * layer. A block's lines stay inside the block: `inserted` is a thin bar on
 * its left edge (rows) or top edge (columns), `removed` a seam across just
 * the block. `null` when scrolled out of view.
 */
export function lineRect(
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
        if (lo > hi || !anyShown(other, lo, hi)) return null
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
        if (!anyShown(along, l.start - 1, l.start)) return null
        const at =
            offset + (l.start > last ? end(last, grid) : start(l.start, grid))
        return box(at, at, across.a, across.b)
    }
    const lo = Math.max(l.start, first)
    const hi = Math.min(l.start + l.count - 1, last)
    if (lo > hi || !anyShown(along, lo, hi)) return null
    const a = offset + start(lo, grid)
    const b = offset + end(hi, grid)
    if (l.blockId !== undefined)
        return box(a, b, across.a, across.a + BLOCK_BAR)
    return l.isRow
        ? {x: 0, y: a, w: LeftTop.width, h: b - a}
        : {x: a, y: 0, w: b - a, h: LeftTop.height}
}

/**
 * Where a seam's tag sits: just inside the grid, on the seam — after the
 * row numbers for a row seam, under the column letters for a column seam.
 */
export function tagPlace(l: LineMark, r: Rect): {x: number; y: number} {
    if (l.blockId !== undefined)
        return l.isRow
            ? {x: r.x + TAG_INSET, y: r.y}
            : {x: r.x, y: r.y + TAG_INSET}
    return l.isRow
        ? {x: LeftTop.width + TAG_INSET, y: r.y}
        : {x: r.x, y: LeftTop.height + TAG_INSET}
}

/** Which set of line strings: the sheet's rows/columns or a block's. */
export function lineAxis(l: {isRow: boolean; blockId?: number}): string {
    if (l.blockId !== undefined) return l.isRow ? 'blockRows' : 'blockCols'
    return l.isRow ? 'rows' : 'cols'
}

/** A mark the pointer is on, and where that mark is drawn. */
export type HitTarget = {rect: Rect} & (
    | {change: TempCellChange; line?: never; block?: never; props?: never}
    | {line: LineMark; change?: never; block?: never; props?: never}
    | {block: TempBlockChange; change?: never; line?: never; props?: never}
    /** Sheet-place changes sharing one mark: a merge, a size, or the
     * settings of one block (several on one tag). */
    | {
          props: readonly TempPropChange[]
          change?: never
          line?: never
          block?: never
      }
)

/**
 * The mark at (x, y), layer coordinates: a seam or line bar first (they are
 * thin and sit over cells), then a changed cell, then a block's outline (a
 * cell on the outline is the closer change). Tags are not here: they are
 * DOM, and are hit by their real size (see `hover`).
 */
export function hitTest(
    grid: Grid,
    x: number,
    y: number,
    host: {w: number; h: number},
    marks: {
        changes: readonly TempCellChange[]
        lines: readonly LineMark[]
        blocks: readonly TempBlockChange[]
        props?: readonly TempPropChange[]
    }
): HitTarget | null {
    const within = (b: Rect) =>
        x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h
    for (const l of marks.lines) {
        const r = lineRect(grid, l, host)
        if (!r) continue
        let near: boolean
        if (l.kind === 'removed') {
            // Along the seam only as far as it runs: a block's seam spans
            // the block, not the sheet.
            near = l.isRow
                ? Math.abs(y - r.y) <= SEAM_REACH && x >= r.x && x < r.x + r.w
                : Math.abs(x - r.x) <= SEAM_REACH && y >= r.y && y < r.y + r.h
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
        if (near) return {line: l, rect: r}
    }
    const props = marks.props ?? []
    for (const p of props) {
        if (p.kind !== 'rowHeight' && p.kind !== 'colWidth') continue
        const r = sizeRect(grid, p, host)
        if (r && within(r)) return {props: [p], rect: r}
    }
    // Lines shown again: their header cells. (A hidden run is found by its
    // tag, as a deleted run is.)
    for (const p of props) {
        if (p.kind !== 'rowsShown' && p.kind !== 'colsShown') continue
        const r = lineRect(grid, visibilityLine(p), host)
        if (r && within(r)) return {props: [p], rect: r}
    }
    const inCells = x >= LeftTop.width && y >= LeftTop.height
    if (!inCells) return null
    for (const c of marks.changes) {
        if (!visible(grid, c)) continue
        const r = cellRect(grid, c.row, c.col)
        if (within(r)) return {change: c, rect: r}
    }
    for (const p of props) {
        if (p.kind !== 'merged' && p.kind !== 'unmerged') continue
        const box = areaBox(grid, p)
        if (box && within(box.r)) return {props: [p], rect: box.r}
    }
    for (const b of marks.blocks) {
        const r = hitsBlock(grid, b, x, y)
        if (r) return {block: b, rect: r}
    }
    return null
}

/** A block-sized area in A1 notation: `B2:D9`. */
export function areaName(a: {
    row: number
    col: number
    rowCount: number
    colCount: number
}): string {
    const end = `${toA1notation(a.col + a.colCount - 1)}${a.row + a.rowCount}`
    return `${toA1notation(a.col)}${a.row + 1}:${end}`
}
