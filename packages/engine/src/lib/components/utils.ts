/**
 * Utility functions for the canvas component.
 *
 * Geometry helpers work off a rendered {@link Grid}: row/col arguments are
 * 0-based sheet indices, and results only cover what that grid laid out.
 * Three pixel spaces appear here — keep them apart:
 * - canvas px: relative to the data canvas' top-left (below/right of the
 *   headers), what overlays are positioned in;
 * - document px: canvas px + the grid's anchor (scroll offset);
 * - viewport (client) px: what DOM events carry.
 * All are CSS px at the current zoom.
 */

import type {Grid, Range, Cell as CellType} from '$types/index'
import {Range as RangeClass, Cell} from '$types/index'

// ============================================================================
// Grid Helper Functions
// ============================================================================

// Returned values are in canvas-pixel space. The first visible row/column
// may be partially scrolled off the top/left of the canvas — its top edge is
// at `-grid.subOffsetY` / `-grid.subOffsetX`, not zero.

export const xForColStart = (colIdx: number, grid: Grid): number => {
    let acc = -grid.subOffsetX
    for (const c of grid.columns) {
        if (c.idx >= colIdx) break
        acc += c.width
    }
    return acc
}

export const xForColEnd = (colIdx: number, grid: Grid): number => {
    let acc = -grid.subOffsetX
    for (const [i, c] of grid.columns.entries()) {
        // The line itself is not laid out (hidden, or scrolled past behind
        // frozen ones): it ends where the lines before it do.
        if (i > 0 && c.idx > colIdx) break
        acc += c.width
        if (c.idx >= colIdx) break
    }
    return acc
}

export const yForRowStart = (rowIdx: number, grid: Grid): number => {
    let acc = -grid.subOffsetY
    for (const r of grid.rows) {
        if (r.idx >= rowIdx) break
        acc += r.height
    }
    return acc
}

export const yForRowEnd = (rowIdx: number, grid: Grid): number => {
    let acc = -grid.subOffsetY
    for (const [i, r] of grid.rows.entries()) {
        if (i > 0 && r.idx > rowIdx) break
        acc += r.height
        if (r.idx >= rowIdx) break
    }
    return acc
}

/** Whether any of the lines `from..=to` is laid out. A range between the grid's
 *  first and last line can still be wholly out of view: hidden, or scrolled
 *  past behind frozen lines. */
export const hasLineIn = (
    lines: readonly {idx: number}[],
    from: number,
    to: number
): boolean => lines.some((l) => l.idx >= from && l.idx <= to)

/**
 * The laid-out lines as unbroken runs of indexes, `[first, last]` each: one,
 * or two when frozen lines are followed by scrolled ones. Read cells by these
 * rather than from the first line to the last, which spans everything scrolled
 * past.
 */
export const visibleRuns = (
    lines: readonly {idx: number}[],
    frozen = 0
): [number, number][] => {
    const parts = [lines.slice(0, frozen), lines.slice(frozen)]
    const runs: [number, number][] = []
    for (const p of parts)
        if (p.length > 0) runs.push([p[0].idx, p[p.length - 1].idx])
    return runs
}

// The helpers above answer only for rows and columns the grid has laid
// out; asked about one that is scrolled away they return the window's own
// edge. That is right for hit-testing (nothing off-screen can be hit) but
// wrong for positioning something anchored to a cell — an overlay whose anchor
// has scrolled past collapses against the edge instead of scrolling away with
// it. The two below extrapolate instead, at the size of the row/column nearest
// the edge, which is exact whenever the ones outside match it.

export const xForColStartUnclamped = (colIdx: number, grid: Grid): number => {
    const first = grid.columns[0]
    const last = grid.columns[grid.columns.length - 1]
    if (!first || !last) return 0
    if (colIdx < first.idx)
        return (
            xForColStart(first.idx, grid) - (first.idx - colIdx) * first.width
        )
    if (colIdx > last.idx)
        return xForColEnd(last.idx, grid) + (colIdx - last.idx - 1) * last.width
    return xForColStart(colIdx, grid)
}

export const yForRowStartUnclamped = (rowIdx: number, grid: Grid): number => {
    const first = grid.rows[0]
    const last = grid.rows[grid.rows.length - 1]
    if (!first || !last) return 0
    if (rowIdx < first.idx)
        return (
            yForRowStart(first.idx, grid) - (first.idx - rowIdx) * first.height
        )
    if (rowIdx > last.idx)
        return (
            yForRowEnd(last.idx, grid) + (rowIdx - last.idx - 1) * last.height
        )
    return yForRowStart(rowIdx, grid)
}

export interface CellRect {
    x: number
    y: number
    width: number
    height: number
}

/**
 * Pixel rectangle (in canvas space) of a single cell — where an in-cell
 * editor should sit. `originX`/`originY` offset by the header panel sizes
 * (e.g. the engine config's leftTopWidth/leftTopHeight). `defaultWidth`/
 * `defaultHeight` are used only if the cell isn't in the visible window.
 */
export const getCellRect = (
    grid: Grid,
    row: number,
    col: number,
    opts: {
        originX?: number
        originY?: number
        defaultWidth?: number
        defaultHeight?: number
    } = {}
): CellRect => {
    const {originX = 0, originY = 0, defaultWidth = 0, defaultHeight = 0} = opts
    const colInfo = grid.columns.find((c) => c.idx === col)
    const rowInfo = grid.rows.find((r) => r.idx === row)
    return {
        x: xForColStart(col, grid) + originX,
        y: yForRowStart(row, grid) + originY,
        width: colInfo?.width ?? defaultWidth,
        height: rowInfo?.height ?? defaultHeight,
    }
}

/** Whether a cell is within the grid's currently rendered window. */
export const isCellInGridWindow = (
    grid: Grid,
    row: number,
    col: number
): boolean => {
    const {freeze} = grid
    const within = (lines: readonly {idx: number}[], n: number, idx: number) =>
        visibleRuns(lines, n).some(([a, b]) => idx >= a && idx <= b)
    return (
        within(grid.rows, freeze?.rowCount ?? 0, row) &&
        within(grid.columns, freeze?.colCount ?? 0, col)
    )
}

/** A cell reference as parsed by the backend (getDisplayUnitsOfFormula). */
export interface FormulaCellRef {
    workbook?: string
    sheet1?: string
    sheet2?: string
    row1?: number
    col1?: number
    row2?: number
    col2?: number
}

export interface HighlightRect extends CellRect {
    /** Index into the caller's color palette (refs are colored in order). */
    colorIndex: number
}

/**
 * Pixel rectangles (canvas space) for highlighting the local cell references
 * of a formula being edited — one rect per local, single-sheet ref, in order,
 * with a `colorIndex` the caller maps to its palette. Refs to the same cells
 * share a color (`A1`, `$A$1`, `A1:A1` alike), handed out in order of first
 * appearance; this is the formula editor's `refColorIndices` rule, so a
 * ref's text and its grid range get the same color — keep the two in step.
 * Cross-workbook / cross-sheet / other-sheet refs are skipped; ranges and
 * merged single cells are expanded; whole columns and rows span the visible
 * window; a ref wholly out of view gets no rect, and one partly in view is
 * cut to the window.
 */
export const getReferenceHighlightRects = (
    cellRefs: readonly FormulaCellRef[],
    grid: Grid,
    sheetName: string,
    opts: {originX?: number; originY?: number} = {}
): HighlightRect[] => {
    const {originX = 0, originY = 0} = opts
    if (cellRefs.length === 0) return []

    const rects: HighlightRect[] = []
    const colorOf = new Map<string, number>()
    const span = (a?: number, b?: number) =>
        a === undefined
            ? '-'
            : b === undefined
              ? `${a}:${a}`
              : `${Math.min(a, b)}:${Math.max(a, b)}`
    const firstCol = grid.columns[0]?.idx ?? 0
    const lastCol = grid.columns[grid.columns.length - 1]?.idx ?? firstCol
    const firstRow = grid.rows[0]?.idx ?? 0
    const lastRow = grid.rows[grid.rows.length - 1]?.idx ?? firstRow
    const clampCol = (c: number) => Math.min(Math.max(c, firstCol), lastCol)
    const clampRow = (r: number) => Math.min(Math.max(r, firstRow), lastRow)

    for (const cellRef of cellRefs) {
        if (cellRef.workbook) continue
        if (
            cellRef.sheet1 !== undefined &&
            cellRef.sheet2 !== undefined &&
            cellRef.sheet1 !== cellRef.sheet2
        )
            continue
        if (cellRef.sheet1 && cellRef.sheet1 !== sheetName) continue

        // Every local ref takes part in coloring, drawn or not (one out of
        // view has no rect yet still has a color in the editor).
        const key = `${span(cellRef.row1, cellRef.row2)}/${span(
            cellRef.col1,
            cellRef.col2
        )}`
        let idx = colorOf.get(key)
        if (idx === undefined) {
            idx = colorOf.size
            colorOf.set(key, idx)
        }
        // A whole column (`E:E`) has no rows and a whole row (`3:3`) no
        // columns: they run across the whole view on that axis.
        const {row1, col1} = cellRef
        if (row1 === undefined && col1 === undefined) continue
        const wholeCol = row1 === undefined
        const wholeRow = col1 === undefined
        const lo = (a: number, b?: number) => Math.min(a, b ?? a)
        const hi = (a: number, b?: number) => Math.max(a, b ?? a)
        let startRow = wholeCol ? firstRow : lo(row1!, cellRef.row2)
        let endRow = wholeCol ? lastRow : hi(row1!, cellRef.row2)
        let startCol = wholeRow ? firstCol : lo(col1!, cellRef.col2)
        let endCol = wholeRow ? lastCol : hi(col1!, cellRef.col2)
        // Wholly out of view: nothing to draw. Clamping it would paint the
        // edge row or column, which the formula does not refer to.
        if (
            endRow < firstRow ||
            startRow > lastRow ||
            endCol < firstCol ||
            startCol > lastCol
        )
            continue
        const single = !wholeCol && !wholeRow && cellRef.row2 === undefined
        if (single && cellRef.col2 === undefined && grid.mergeCells) {
            // A single ref over a merged cell covers the whole merge.
            for (const m of grid.mergeCells) {
                if (
                    m.startCol <= startCol &&
                    startCol <= m.endCol &&
                    m.startRow <= startRow &&
                    startRow <= m.endRow
                ) {
                    endRow = Math.max(endRow, m.endRow)
                    endCol = Math.max(endCol, m.endCol)
                }
            }
        }
        if (
            !hasLineIn(grid.rows, startRow, endRow) ||
            !hasLineIn(grid.columns, startCol, endCol)
        )
            continue
        startRow = clampRow(startRow)
        endRow = clampRow(endRow)
        startCol = clampCol(startCol)
        endCol = clampCol(endCol)

        const sx = originX + xForColStart(startCol, grid)
        const ex = originX + xForColEnd(endCol, grid)
        const sy = originY + yForRowStart(startRow, grid)
        const ey = originY + yForRowEnd(endRow, grid)
        rects.push({
            x: sx,
            y: sy,
            width: Math.max(0, ex - sx),
            height: Math.max(0, ey - sy),
            colorIndex: idx,
        })
    }

    return rects
}

/**
 * Canvas-px box of cell (rowIdx, colIdx), ignoring merges. Not clamped: an
 * index before the window gets the first laid-out row/column's box, one past
 * it a zero-size box at 0 on that axis.
 */
export const getPosition = (rowIdx: number, colIdx: number, grid: Grid) => {
    let xAcc = -grid.subOffsetX
    let x0 = 0
    let x1 = 0
    for (const c of grid.columns) {
        if (c.idx < colIdx) {
            xAcc += c.width
            continue
        }
        x0 = xAcc
        x1 = xAcc + c.width
        break
    }

    let yAcc = -grid.subOffsetY
    let y0 = 0
    let y1 = 0
    for (const r of grid.rows) {
        if (r.idx < rowIdx) {
            yAcc += r.height
            continue
        }
        y0 = yAcc
        y1 = yAcc + r.height
        break
    }

    return {startX: x0, startY: y0, endX: x1, endY: y1}
}

/** One run of hidden lines, as the header sees it. */
export interface HiddenLineGap {
    /** Header-space offset (px) of the boundary the run is hidden at. */
    pos: number
    /** First and last hidden line (sheet indexes, inclusive). */
    from: number
    to: number
}

/**
 * Every run of hidden lines the header can point at, with the header-space
 * offset (px; the first laid-out line starts at `-subOffset`) of the
 * boundary it hides at — for the hidden-line marker and its unhide handle.
 *
 * Between two laid-out lines a gap in their indexes is a hidden run. Before
 * the first line it is ambiguous — the lines there may be hidden or merely
 * scrolled away — except when the first line starts at document offset 0:
 * hidden lines take no space, so then everything before it is hidden.
 * After the last laid-out line nothing is known, so nothing is reported.
 */
export function hiddenLineGaps(
    lines: readonly {idx: number; size: number}[],
    anchor: number,
    subOffset: number
): HiddenLineGap[] {
    const result: HiddenLineGap[] = []
    if (lines.length === 0) return result
    let pos = 0 - subOffset // not `-subOffset`, which is -0 at the top
    if (lines[0].idx > 0 && Math.abs(anchor - subOffset) < 0.5)
        result.push({pos, from: 0, to: lines[0].idx - 1})
    for (let i = 0; i < lines.length - 1; i++) {
        pos += lines[i].size
        if (lines[i + 1].idx > lines[i].idx + 1)
            result.push({
                pos,
                from: lines[i].idx + 1,
                to: lines[i + 1].idx - 1,
            })
    }
    return result
}

/**
 * {@link hiddenLineGaps} of one axis of a grid, without the runs inside a
 * filtered block: unhiding rows does not bring filtered records back, so a
 * handle there would do nothing. The block says itself that it is filtered.
 */
export function gridHiddenGaps(
    grid: Grid,
    axis: 'row' | 'col'
): HiddenLineGap[] {
    const gaps = allHiddenGaps(grid, axis)
    if (axis === 'col') return gaps
    const filtered = (grid.blockInfos ?? [])
        .map((b) => b.info)
        .filter((b) => b.filter)
    return gaps.filter(
        (g) =>
            !filtered.some(
                (b) => g.from >= b.rowStart && g.to < b.rowStart + b.rowCnt
            )
    )
}

/** Frozen lines and the ones after them are looked at apart: between them
 *  lines are scrolled past, not hidden. */
function allHiddenGaps(grid: Grid, axis: 'row' | 'col'): HiddenLineGap[] {
    const {freeze} = grid
    const lines =
        axis === 'row'
            ? grid.rows.map((r) => ({idx: r.idx, size: r.height}))
            : grid.columns.map((c) => ({idx: c.idx, size: c.width}))
    const anchor = axis === 'row' ? grid.anchorY : grid.anchorX
    const subOffset = axis === 'row' ? grid.subOffsetY : grid.subOffsetX
    const frozen = (axis === 'row' ? freeze?.rowCount : freeze?.colCount) ?? 0
    if (!freeze || frozen === 0) return hiddenLineGaps(lines, anchor, subOffset)
    const start = axis === 'row' ? freeze.startY : freeze.startX
    const size = axis === 'row' ? freeze.height : freeze.width
    return [
        ...hiddenLineGaps(lines.slice(0, frozen), start, 0),
        ...hiddenLineGaps(lines.slice(frozen), anchor, 0).map((g) => ({
            ...g,
            pos: g.pos + size,
        })),
    ]
}

/** The offsets alone of {@link hiddenLineGaps}. */
export function hiddenLineBoundaries(
    lines: readonly {idx: number; size: number}[],
    anchor: number,
    subOffset: number
): number[] {
    return hiddenLineGaps(lines, anchor, subOffset).map((g) => g.pos)
}

/**
 * Inclusive range of indexes INTO `grid.rows` (not sheet rows) that fit in
 * `height` px starting at document-y `anchor`. Note the row and column
 * variants disagree at the far edge: rows stop one before the row that
 * overflows, columns include the last overflowing one.
 *
 * Frozen rows are always in view and not in the range: it is the part that
 * scrolls. `height` still counts from the canvas' top.
 */
export const findVisibleRowIdxRange = (
    anchor: number,
    height: number,
    grid: Grid
): [number, number] => {
    if (grid.freeze && grid.freeze.rowCount > 0) {
        const from = grid.freeze.rowCount
        let bottom = grid.freeze.height
        let to = from
        for (let i = from; i < grid.rows.length; i += 1) {
            bottom += grid.rows[i].height
            if (bottom >= height) break
            to = i
        }
        return [from, to]
    }
    // First row's actual data-y start (the painter's row[0] sits at
    // canvasY = -subOffsetY, equivalent to data-y = anchorY - subOffsetY).
    let s = grid.anchorY - grid.subOffsetY
    let startIdx = 0
    for (let i = 0; i < grid.rows.length; i += 1) {
        if (s >= anchor) {
            startIdx = i
            break
        }
        s += grid.rows[i].height
    }
    let endIdx = startIdx
    let acc = 0
    for (let j = startIdx; j < grid.rows.length; j += 1) {
        acc += grid.rows[j].height
        if (acc >= height) {
            endIdx = j - 1
            break
        }
    }
    return [startIdx, endIdx]
}

/** Column counterpart of {@link findVisibleRowIdxRange} (indexes into
 *  `grid.columns`). */
export const findVisibleColIdxRange = (
    anchor: number,
    width: number,
    grid: Grid
): [number, number] => {
    if (grid.freeze && grid.freeze.colCount > 0) {
        const from = grid.freeze.colCount
        let right = grid.freeze.width
        let to = from
        for (let i = from; i < grid.columns.length; i += 1) {
            right += grid.columns[i].width
            if (right > width) break
            to = i
        }
        return [from, to]
    }
    let s = grid.anchorX - grid.subOffsetX
    let startIdx = 0
    for (let i = 0; i < grid.columns.length; i += 1) {
        if (s >= anchor) {
            startIdx = i
            break
        }
        s += grid.columns[i].width
    }
    let endIdx = grid.columns.length - 1
    let acc = 0
    for (let j = startIdx; j < grid.columns.length; j += 1) {
        acc += grid.columns[j].width
        if (acc > width) {
            endIdx = j
        }
    }
    return [startIdx, endIdx]
}

// ============================================================================
// Cell Matching
// ============================================================================

/**
 * Hit-test: the cell under canvas point (canvasX, canvasY) given the view's
 * anchor. `coordinate` holds 0-based sheet indices (the whole merge when the
 * point is in a merged cell); `position` is in document px for a plain cell.
 * A point beyond the last laid-out row/column falls back to index 0 on that
 * axis, so callers should bounds-check first.
 */
export function match(
    canvasX: number,
    canvasY: number,
    anchorX: number,
    anchorY: number,
    data: Grid
): Cell {
    const clickX = canvasX + anchorX
    const clickY = canvasY + anchorY

    // Accumulator starts at the first row/col's actual data-y/x start.
    // With sub-row anchor, that's `anchor - subOffset` (not the anchor itself).
    let h = data.anchorY - data.subOffsetY
    let rowIdx = 0
    let rowHeight = 0
    for (const row of data.rows) {
        h += row.height
        if (h > clickY) {
            rowIdx = row.idx
            rowHeight = row.height
            break
        }
    }

    let w = data.anchorX - data.subOffsetX
    let colIdx = 0
    let colWidth = 0
    for (const col of data.columns) {
        w += col.width
        if (w > clickX) {
            colIdx = col.idx
            colWidth = col.width
            break
        }
    }

    let pStartRow = h - rowHeight
    let pEndRow = h
    let pStartCol = w - colWidth
    let pEndCol = w
    let startRow = rowIdx
    let endRow = rowIdx
    let startCol = colIdx
    let endCol = colIdx

    if (data.mergeCells && data.mergeCells.length > 0) {
        const mergedCell = data.mergeCells.find(
            (c) =>
                c.startRow <= rowIdx &&
                c.endRow >= rowIdx &&
                c.startCol <= colIdx &&
                c.endCol >= colIdx
        )
        if (mergedCell) {
            startRow = mergedCell.startRow
            endRow = mergedCell.endRow
            startCol = mergedCell.startCol
            endCol = mergedCell.endCol

            // NB: accumulates from 0 over the laid-out rows, i.e. NOT in the
            // document-px space the unmerged branch above uses.
            let sRow = 0
            let eRow = 0
            for (const row of data.rows) {
                if (row.idx > endRow) break
                if (row.idx > startRow) {
                    eRow += row.height
                } else {
                    sRow += row.height
                    eRow += row.height
                }
            }
            pStartRow = sRow
            pEndRow = eRow

            let sCol = 0
            let eCol = 0
            for (const col of data.columns) {
                if (col.idx > endCol) break
                if (col.idx > startCol) {
                    eCol += col.width
                } else {
                    sCol += col.width
                    eCol += col.width
                }
            }
            pStartCol = sCol
            pEndCol = eCol
        }
    }

    return new Cell('Cell')
        .setPosition(
            new RangeClass()
                .setStartRow(pStartRow)
                .setEndRow(pEndRow)
                .setStartCol(pStartCol)
                .setEndCol(pEndCol)
        )
        .setCoordinate(
            new RangeClass()
                .setStartRow(startRow)
                .setEndRow(endRow)
                .setStartCol(startCol)
                .setEndCol(endCol)
        )
}

// ============================================================================
// Selected Data Helpers
// ============================================================================

import type {
    SelectedData,
    SelectedCellRange,
    SelectedLines,
} from 'logisheets-web'

export function getSelectedCellRange(
    v: SelectedData
): SelectedCellRange | undefined {
    if (v.data?.ty === 'cellRange') return v.data.d
    return undefined
}

export function getSelectedLines(v: SelectedData): SelectedLines | undefined {
    if (v.data?.ty === 'line') return v.data.d
    return undefined
}

export function buildSelectedDataFromCell(
    row: number,
    col: number,
    source: 'editbar' | 'none'
): SelectedData {
    return {
        source,
        data: {
            ty: 'cellRange',
            d: {startRow: row, endRow: row, startCol: col, endCol: col},
        },
    }
}

export function buildSelectedDataFromCellRange(
    startRow: number,
    startCol: number,
    endRow: number,
    endCol: number,
    source: 'editbar' | 'none'
): SelectedData {
    return {
        source,
        data: {
            ty: 'cellRange',
            d: {startRow, endRow, startCol, endCol},
        },
    }
}

export function buildSelectedDataFromLines(
    start: number,
    end: number,
    type: 'row' | 'col',
    source: 'editbar' | 'none'
): SelectedData {
    return {
        source,
        data: {
            ty: 'line',
            d: {start, end, type},
        },
    }
}

/** `[start, end]` rows of a cell range or row-line selection; `[]` for a
 *  column selection or none. */
export function getSelectedRows(v: SelectedData): number[] {
    if (v.data?.ty === 'cellRange') {
        return [v.data.d.startRow, v.data.d.endRow]
    }
    if (v.data?.ty === 'line' && v.data.d.type === 'row') {
        return [v.data.d.start, v.data.d.end]
    }
    return []
}

/** `[start, end]` columns of a cell range or column-line selection. */
export function getSelectedColumns(v: SelectedData): number[] {
    if (v.data?.ty === 'cellRange') {
        return [v.data.d.startCol, v.data.d.endCol]
    }
    if (v.data?.ty === 'line' && v.data.d.type === 'col') {
        return [v.data.d.start, v.data.d.end]
    }
    return []
}

// ============================================================================
// A1 Notation
// ============================================================================

/** 0-based column index → letters (0 → A, 26 → AA). */
export function toA1notation(col: number): string {
    let result = ''
    let c = col
    while (c >= 0) {
        result = String.fromCharCode((c % 26) + 65) + result
        c = Math.floor(c / 26) - 1
    }
    return result
}

export function getReferenceString(v: SelectedData): string {
    if (v.data === undefined) return ''
    if (v.data.ty === 'cellRange') {
        const startRow = v.data.d.startRow
        const endRow = v.data.d.endRow
        const startCol = v.data.d.startCol
        const endCol = v.data.d.endCol
        if (startRow === endRow && startCol === endCol) {
            return `${toA1notation(startCol)}${startRow + 1}`
        }
        return `${toA1notation(startCol)}${startRow + 1}:${toA1notation(
            endCol
        )}${endRow + 1}`
    }
    if (v.data.ty === 'line') {
        if (v.data.d.type === 'col') {
            return `${toA1notation(v.data.d.start)}:${toA1notation(
                v.data.d.end
            )}`
        }
        return `${v.data.d.start + 1}:${v.data.d.end + 1}`
    }
    return ''
}

/**
 * Quote a sheet name for use in an A1 reference, following Excel's rules: a
 * plain identifier (letter/underscore start, then letters/digits/underscore/
 * dot) that does NOT look like a cell reference is left unquoted; anything
 * else is wrapped in single quotes with embedded quotes doubled.
 *   "Sheet2"    -> Sheet2
 *   "My Sheet"  -> 'My Sheet'
 *   "A1"        -> 'A1'   (looks like a cell ref, must be quoted)
 *   "a'b"       -> 'a''b'
 */
export function quoteSheetName(name: string): string {
    const isSimple = /^[A-Za-z_][A-Za-z0-9_.]*$/.test(name)
    const looksLikeCellRef = /^[A-Za-z]{1,3}[0-9]+$/.test(name)
    const looksLikeR1C1 = /^[Rr][0-9]*[Cc][0-9]*$/.test(name)
    if (isSimple && !looksLikeCellRef && !looksLikeR1C1) return name
    return `'${name.replace(/'/g, "''")}'`
}

/**
 * Prefix a reference body (e.g. "A1" or "A1:B2") with a sheet qualifier:
 *   qualifyReference("A1", "My Sheet") -> "'My Sheet'!A1"
 */
export function qualifyReference(body: string, sheetName: string): string {
    return `${quoteSheetName(sheetName)}!${body}`
}

// ============================================================================
// Unit Conversions
// ============================================================================

const DEFAULT_PPI = 96

// Global zoom factor — the MAIN-THREAD copy (the worker keeps its own in
// worker/standable.ts). Zoom is an "effective DPI" multiplier on the
// workbook-unit ↔ px converters; the Engine keeps both copies in sync (see
// Engine.setZoom). On this side it governs scroll extent (document height/
// width), scroll-to-cell anchors, and row/column resize math; the actual cell
// layout px arrive from the worker already zoomed.
let zoomFactor = 1

// The latest zoom REQUESTED — which, mid-gesture, runs ahead of the applied
// `zoomFactor` above (applying one is async: worker + re-render). Gesture
// handlers chain their next step off this, because a pinch fires several
// events before the first one lands and chaining off the applied value would
// silently drop every step in between. Engine.setZoom sets it (already
// clamped) the moment a zoom is requested.
let requestedZoomFactor = 1

export function setZoomFactor(z: number): void {
    zoomFactor = z > 0 ? z : 1
    requestedZoomFactor = zoomFactor
}

export function getZoomFactor(): number {
    return zoomFactor
}

export function setRequestedZoomFactor(z: number): void {
    requestedZoomFactor = z > 0 ? z : 1
}

/** Latest requested zoom — the applied one when nothing is in flight. */
export function getRequestedZoomFactor(): number {
    return requestedZoomFactor
}

// Unit converters at the main-thread zoom (see above). pt: row heights and
// font sizes; "width": Excel column-width units (7 px per unit at 100%).
// ptToPx/pxToPt round to 2 decimals.
export function ptToPx(pt: number): number {
    return Math.round(((pt * DEFAULT_PPI * zoomFactor) / 72) * 100) / 100
}

export function pxToPt(px: number): number {
    return Math.round(((px * 72) / (DEFAULT_PPI * zoomFactor)) * 100) / 100
}

export function widthToPx(w: number): number {
    return w * 7 * zoomFactor
}

export function pxToWidth(px: number): number {
    return px / 7 / zoomFactor
}

// ============================================================================
// UUID Generator
// ============================================================================

/** Random v4-shaped id from Math.random — unique enough for UI keys, not
 *  cryptographically random. */
export function simpleUuid(): string {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0
        const v = c === 'x' ? r : (r & 0x3) | 0x8
        return v.toString(16)
    })
}

/**
 * The window that owns `node`: the host page, or a pop-out window the view
 * was mounted into from the host's JS realm. Drag listeners, key listeners and
 * `devicePixelRatio` must come from here — the global `window` is the host's,
 * so a view in another window would miss its own events and paint at the
 * wrong DPR when the two windows sit on screens of different density.
 */
export function hostWindow(node?: EventTarget | null): Window {
    return (node as Node | null)?.ownerDocument?.defaultView ?? window
}
