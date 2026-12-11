/**
 * Where a formula trace sits on screen: the boxes around traced ranges and
 * the arrows between them. Pure — everything takes the grid's layout and
 * returns coordinates, so it can be tested without a canvas.
 *
 * Coordinates are in the overlay's space, the same as the review layer's:
 * (0, 0) is the canvas's top-left, so cells start at `LeftTop`.
 */

import type {Grid} from 'logisheets-engine'
import {
    quoteSheetName,
    toA1notation,
    xForColEnd,
    xForColStart,
    yForRowEnd,
    yForRowStart,
} from 'logisheets-engine'
import {LeftTop, areaBox, type Rect, type Sides} from '../diff-layer/geometry'
import type {TraceRect} from '@/store'

/** The sheet's size: a whole-column reference spans every row, and so on. */
export const MAX_ROWS = 1048576
export const MAX_COLS = 16384

export interface Point {
    x: number
    y: number
}

/** A traced range as rows and columns, whole rows/columns made finite. */
export function traceArea(r: TraceRect): {
    row: number
    col: number
    rowCount: number
    colCount: number
} {
    const row = r.allRows ? 0 : r.startRow
    const col = r.allCols ? 0 : r.startCol
    const endRow = r.allRows ? MAX_ROWS - 1 : r.endRow
    const endCol = r.allCols ? MAX_COLS - 1 : r.endCol
    return {row, col, rowCount: endRow - row + 1, colCount: endCol - col + 1}
}

/**
 * The part of a traced range in view, and which of its sides are (a side
 * scrolled away, or a whole column's missing ends, is not drawn). `null`
 * when none of it shows — even if its top-left cell is out of view, a range
 * still shows as long as some of it is in view.
 */
export function traceBox(
    grid: Grid,
    r: TraceRect
): {r: Rect; sides: Sides} | null {
    return areaBox(grid, traceArea(r))
}

/**
 * The cell of `r` nearest to `p`: where an arrow to or from the range
 * starts, so it never crosses the range itself. For a whole column that is
 * the column's cell in `p`'s row, and the arrow runs straight across.
 */
export function nearestCell(
    r: TraceRect,
    p: {row: number; col: number}
): {row: number; col: number} {
    const a = traceArea(r)
    const clamp = (v: number, lo: number, hi: number) =>
        Math.min(Math.max(v, lo), hi)
    return {
        row: clamp(p.row, a.row, a.row + a.rowCount - 1),
        col: clamp(p.col, a.col, a.col + a.colCount - 1),
    }
}

/**
 * A cell's centre on screen. A cell out of view gets a position extrapolated
 * past the edge with the visible cells' average size, so an arrow towards it
 * leaves the view in the right direction (the overlay clips it there).
 */
export function cellCentre(grid: Grid, row: number, col: number): Point {
    return {
        x:
            LeftTop.width +
            axisCentre(col, grid.columns, xForColStart, xForColEnd, grid),
        y:
            LeftTop.height +
            axisCentre(row, grid.rows, yForRowStart, yForRowEnd, grid),
    }
}

function axisCentre(
    idx: number,
    lines: readonly {idx: number}[],
    start: (i: number, g: Grid) => number,
    end: (i: number, g: Grid) => number,
    grid: Grid
): number {
    const first = lines[0]?.idx
    const last = lines[lines.length - 1]?.idx
    if (first === undefined || last === undefined) return 0
    const span = end(last, grid) - start(first, grid)
    const avg = span / lines.length || 20
    if (idx < first) return start(first, grid) - (first - idx - 0.5) * avg
    if (idx > last) return end(last, grid) + (idx - last - 0.5) * avg
    return (start(idx, grid) + end(idx, grid)) / 2
}

/** How far past the view an extrapolated end may go. SVG copes with far
 * more, but a line a million pixels long buys nothing. */
const FAR = 20000

/**
 * An arrow from `from` to `to`, shortened to stay within reach of the view
 * when an end lies far outside it — keeping its direction, which is what
 * shows where the other end is.
 */
export function arrow(from: Point, to: Point): {from: Point; to: Point} {
    // The end further out is the one off view; pull it in towards the other.
    const out = (p: Point) => Math.max(Math.abs(p.x), Math.abs(p.y))
    return out(from) > out(to)
        ? {from: near(from, to), to}
        : {from, to: near(to, from)}
}

/** `p`, moved along the line from `other` to at most FAR away from it. */
function near(p: Point, other: Point): Point {
    const dx = p.x - other.x
    const dy = p.y - other.y
    const len = Math.hypot(dx, dy)
    if (len <= FAR) return p
    return {x: other.x + (dx / len) * FAR, y: other.y + (dy / len) * FAR}
}

/**
 * Where a tag for an off-sheet end goes, beside a point: up and to the left
 * of it, flipped right or down when that would leave the cell area. `x`/`y`
 * is the tag's corner nearest the point, the end of its arrow.
 */
export function tagBeside(
    p: Point,
    view: {w: number; h: number},
    tag: {w: number; h: number}
): {x: number; y: number; flipX: boolean; flipY: boolean} {
    const GAP_X = 40
    const GAP_Y = 30
    const flipX = p.x - GAP_X - tag.w < LeftTop.width + 4
    const flipY = p.y - GAP_Y - tag.h < LeftTop.height + 4
    const x = flipX ? Math.min(p.x + GAP_X, view.w - tag.w - 4) : p.x - GAP_X
    const y = flipY ? Math.min(p.y + GAP_Y, view.h - tag.h - 4) : p.y - GAP_Y
    return {x, y, flipX, flipY}
}

/**
 * Where a tag goes to the right of a range's box, level with its top row,
 * clear of the range itself. Returns its top-left (as {@link tagBeside} does
 * with both flips set) and `end`, the middle of its left side, where its
 * arrow meets it.
 */
export function tagRightOf(
    box: Rect,
    view: {w: number; h: number},
    tag: {w: number; h: number}
): {x: number; y: number; flipX: true; flipY: true; end: Point} {
    const GAP_X = 40
    const x = Math.min(box.x + box.w + GAP_X, view.w - tag.w - 4)
    const y = Math.max(LeftTop.height + 4, box.y)
    return {x, y, flipX: true, flipY: true, end: {x, y: y + tag.h / 2}}
}

/** `Sheet2!A1:B3`, `'Q3 data'!C:C`, `Sheet1!5:5` — how a range is written. */
export function rangeRef(r: TraceRect, sheetName: string | undefined): string {
    const sheet = sheetName === undefined ? '' : `${quoteSheetName(sheetName)}!`
    if (r.allRows)
        return `${sheet}${toA1notation(r.startCol)}:${toA1notation(r.endCol)}`
    if (r.allCols) return `${sheet}${r.startRow + 1}:${r.endRow + 1}`
    const a = `${toA1notation(r.startCol)}${r.startRow + 1}`
    if (r.startRow === r.endRow && r.startCol === r.endCol) return sheet + a
    return `${sheet}${a}:${toA1notation(r.endCol)}${r.endRow + 1}`
}
