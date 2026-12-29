/**
 * What to freeze for each of the freeze commands. As in Excel, the frozen part
 * starts at the first line on screen: freezing at a cell keeps what is above
 * and to the left of it exactly as it is shown.
 */
import {getSelectedCellRange, getSelectedLines} from 'logisheets-engine'
import type {Grid} from 'logisheets-engine'
import type {FreezePanes, SelectedData} from 'logisheets-web'

/** The first line shown on an axis: where a freeze made now would start. */
function firstLine(
    lines: readonly {idx: number}[],
    subOffset: number,
    frozen: {start: number; count: number; atStart: boolean} | null
): number {
    // Freezing again while the frozen lines and the rest are still together
    // keeps the start. Once scrolled apart, only the scrolling part is one
    // piece with the selected cell.
    if (frozen && frozen.count > 0)
        return frozen.atStart
            ? frozen.start
            : (lines[frozen.count]?.idx ?? frozen.start)
    // A line cut off at the top is not one the user means to keep.
    return (subOffset > 0 ? lines[1] : lines[0])?.idx ?? 0
}

function firstRow(grid: Grid, now?: FreezePanes): number {
    const f = grid.freeze
    return firstLine(
        grid.rows,
        grid.subOffsetY,
        now && f && f.rowCount > 0
            ? {
                  start: now.startRow,
                  count: f.rowCount,
                  atStart: grid.anchorY <= f.minAnchorY,
              }
            : null
    )
}

function firstCol(grid: Grid, now?: FreezePanes): number {
    const f = grid.freeze
    return firstLine(
        grid.columns,
        grid.subOffsetX,
        now && f && f.colCount > 0
            ? {
                  start: now.startCol,
                  count: f.colCount,
                  atStart: grid.anchorX <= f.minAnchorX,
              }
            : null
    )
}

/**
 * Freeze everything above and to the left of the selection. A selected row
 * freezes rows only, a selected column columns only. `null` when there is
 * nothing on that side to freeze.
 */
export function freezeAtSelection(
    selected: SelectedData,
    grid: Grid,
    now?: FreezePanes
): FreezePanes | null {
    const cells = getSelectedCellRange(selected)
    const lines = getSelectedLines(selected)
    let row: number | undefined
    let col: number | undefined
    if (cells) {
        row = Math.min(cells.startRow, cells.endRow)
        col = Math.min(cells.startCol, cells.endCol)
    } else if (lines) {
        const line = Math.min(lines.start, lines.end)
        if (lines.type === 'row') row = line
        else col = line
    }
    const startRow = firstRow(grid, now)
    const startCol = firstCol(grid, now)
    const rowCount = Math.max(0, (row ?? 0) - startRow)
    const colCount = Math.max(0, (col ?? 0) - startCol)
    if (rowCount === 0 && colCount === 0) return null
    return {startRow, rowCount, startCol, colCount}
}

/** Freeze the rows or columns down to `last`, leaving the other axis as is. */
export function freezeThrough(
    axis: 'row' | 'col',
    last: number,
    grid: Grid,
    now?: FreezePanes
): FreezePanes {
    const kept = now ?? {startRow: 0, rowCount: 0, startCol: 0, colCount: 0}
    if (axis === 'row') {
        const startRow = Math.min(firstRow(grid, now), last)
        return {...kept, startRow, rowCount: last - startRow + 1}
    }
    const startCol = Math.min(firstCol(grid, now), last)
    return {...kept, startCol, colCount: last - startCol + 1}
}
