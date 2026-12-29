/**
 * Splits a canvas into the panes that frozen rows and columns make of it.
 *
 * Each pane is an ordinary window of the sheet, painted at its own scroll
 * position and clipped to its own rectangle. Without frozen lines there is one
 * pane, the whole canvas.
 *
 * An axis with frozen lines scrolls by whole lines: its scrolling part always
 * starts at the edge of a row or column. A line cut in half there would lie
 * partly under the frozen part, and nothing drawn over the canvas (selection,
 * block chrome, cell widgets) could be placed on it without covering the
 * frozen cells.
 */

import {isErrorMessage} from 'logisheets-web'
import type {FreezePanes, MergeCell} from 'logisheets-web'
import type {GridFreeze} from '$types/index'
import type {IWorkbookWorker, Result} from './types'
import type {Pool} from './pool'
import type {RenderCell} from './render'
import {CellView, ViewManager} from './view_manager'
import {ptToPx, widthToPx} from './standable'

/** What the scrolling part keeps, however many lines are frozen: with nothing
 *  left to scroll the rest of the sheet would be out of reach. */
const MIN_SCROLL_PX = 80

/** Start positions are rounded to 0.01px, so two that differ by less than
 *  this are the same line edge. */
const EDGE_EPSILON = 0.5

export interface Pane {
    view: CellView
    /** Document px drawn at the canvas' top-left corner. */
    originX: number
    originY: number
    /** The pane's rectangle on the canvas; `null` for the whole canvas. */
    clip: {x: number; y: number; width: number; height: number} | null
}

export interface PaneLayout {
    panes: readonly Pane[]
    /** Every laid-out line, frozen ones first. */
    rows: readonly RenderCell[]
    cols: readonly RenderCell[]
    merges: readonly MergeCell[]
    anchorX: number
    anchorY: number
    subOffsetX: number
    subOffsetY: number
    freeze?: GridFreeze
}

/** The frozen lines of one axis, in document px. */
interface FrozenAxis {
    /** First frozen line and the line after the last. */
    from: number
    to: number
    start: number
    /** Where the scrolling part begins: the least it can be scrolled to. */
    end: number
}

/**
 * How many of `count` lines fit in `room` px. `endOf(n)` is where the first
 * `n` of them end, from where they start.
 */
export function fitFrozen(
    count: number,
    room: number,
    endOf: (n: number) => number
): number {
    let n = 0
    while (n < count && endOf(n + 1) <= room) n += 1
    return n
}

/**
 * The index of the line an axis with frozen lines is scrolled to: the one that
 * holds `anchor`.
 */
export function snapToLine(
    lines: readonly {start: number; end: number}[],
    anchor: number
): number {
    const i = lines.findIndex((l) => l.end > anchor + EDGE_EPSILON)
    return i < 0 ? lines.length - 1 : i
}

export function layoutPanes(
    workbook: IWorkbookWorker,
    sheetIdx: number,
    pool: Pool,
    freeze: FreezePanes | undefined,
    anchorX: number,
    anchorY: number,
    width: number,
    height: number
): Result<PaneLayout> {
    const manager = new ViewManager(workbook, sheetIdx, pool)
    const position = (row: number, col: number) => {
        const p = workbook.getCellPosition({sheetIdx, row, col})
        return isErrorMessage(p) ? {x: 0, y: 0} : p
    }
    const axis = (
        from: number,
        count: number,
        room: number,
        at: (line: number) => number
    ): FrozenAxis | null => {
        if (count === 0) return null
        const start = at(from)
        const n = fitFrozen(count, room, (k) => at(from + k) - start)
        return n === 0 ? null : {from, to: from + n, start, end: at(from + n)}
    }
    const fRows =
        freeze &&
        axis(freeze.startRow, freeze.rowCount, height - MIN_SCROLL_PX, (r) =>
            ptToPx(position(r, 0).y)
        )
    const fCols =
        freeze &&
        axis(freeze.startCol, freeze.colCount, width - MIN_SCROLL_PX, (c) =>
            widthToPx(position(0, c).x)
        )
    const frozenH = fRows ? fRows.end - fRows.start : 0
    const frozenW = fCols ? fCols.end - fCols.start : 0
    const scrollH = height - frozenH
    const scrollW = width - frozenW

    const window = (x: number, y: number, w: number, h: number) => {
        const v = manager.getViewResponse(x, y, h, w)
        if (isErrorMessage(v)) return v
        manager.placeMerges(v.data)
        return v.data
    }
    const scrollRowsOf = (v: CellView) =>
        fRows ? v.rows.filter((r) => r.coordinate.startRow >= fRows.to) : v.rows
    const scrollColsOf = (v: CellView) =>
        fCols ? v.cols.filter((c) => c.coordinate.startCol >= fCols.to) : v.cols

    let x = Math.max(anchorX, fCols ? fCols.end : 0)
    let y = Math.max(anchorY, fRows ? fRows.end : 0)
    let main = window(x, y, scrollW, scrollH)
    if (isErrorMessage(main)) return main

    if (fRows || fCols) {
        const rows = scrollRowsOf(main)
        const cols = scrollColsOf(main)
        const snappedY = fRows
            ? rows[
                  snapToLine(
                      rows.map((r) => ({
                          start: r.position.startRow,
                          end: r.position.endRow,
                      })),
                      y
                  )
              ].position.startRow
            : y
        const snappedX = fCols
            ? cols[
                  snapToLine(
                      cols.map((c) => ({
                          start: c.position.startCol,
                          end: c.position.endCol,
                      })),
                      x
                  )
              ].position.startCol
            : x
        // Moving back to the line's edge can uncover a strip at the far side
        // that the first window did not reach.
        const short =
            rows[rows.length - 1].position.endRow < snappedY + scrollH ||
            cols[cols.length - 1].position.endCol < snappedX + scrollW
        x = snappedX
        y = snappedY
        if (short) {
            pool.releaseCellView(main)
            main = window(x, y, scrollW, scrollH)
            if (isErrorMessage(main)) return main
        }
    }

    const visibleRows = scrollRowsOf(main).filter(
        (r) => r.position.endRow > y + (fRows ? EDGE_EPSILON : 0)
    )
    const visibleCols = scrollColsOf(main).filter(
        (c) => c.position.endCol > x + (fCols ? EDGE_EPSILON : 0)
    )
    const subOffsetY = visibleRows.length
        ? y - visibleRows[0].position.startRow
        : 0
    const subOffsetX = visibleCols.length
        ? x - visibleCols[0].position.startCol
        : 0

    if (!fRows && !fCols) {
        return {
            panes: [{view: main, originX: x, originY: y, clip: null}],
            rows: visibleRows,
            cols: visibleCols,
            merges: main.sheetMerges,
            anchorX: x,
            anchorY: y,
            subOffsetX,
            subOffsetY,
        }
    }

    const panes: Pane[] = [
        {
            view: main,
            originX: x - frozenW,
            originY: y - frozenH,
            clip: {x: frozenW, y: frozenH, width: scrollW, height: scrollH},
        },
    ]
    const add = (px: number, py: number, clip: NonNullable<Pane['clip']>) => {
        const view = window(px, py, clip.width, clip.height)
        if (isErrorMessage(view)) return view
        panes.push({view, originX: px - clip.x, originY: py - clip.y, clip})
        return view
    }
    let frozenRows: readonly RenderCell[] = []
    let frozenCols: readonly RenderCell[] = []
    if (fRows) {
        const v = add(x, fRows.start, {
            x: frozenW,
            y: 0,
            width: scrollW,
            height: frozenH,
        })
        if (isErrorMessage(v)) return v
        frozenRows = v.rows.filter(
            (r) =>
                r.coordinate.startRow >= fRows.from &&
                r.coordinate.startRow < fRows.to
        )
    }
    if (fCols) {
        const v = add(fCols.start, y, {
            x: 0,
            y: frozenH,
            width: frozenW,
            height: scrollH,
        })
        if (isErrorMessage(v)) return v
        frozenCols = v.cols.filter(
            (c) =>
                c.coordinate.startCol >= fCols.from &&
                c.coordinate.startCol < fCols.to
        )
    }
    if (fRows && fCols) {
        const v = add(fCols.start, fRows.start, {
            x: 0,
            y: 0,
            width: frozenW,
            height: frozenH,
        })
        if (isErrorMessage(v)) return v
    }

    const merges = new Map<string, MergeCell>()
    for (const p of panes)
        for (const m of p.view.sheetMerges)
            merges.set(`${m.startRow}-${m.startCol}`, m)
    return {
        panes,
        rows: [...frozenRows, ...visibleRows],
        cols: [...frozenCols, ...visibleCols],
        merges: [...merges.values()],
        anchorX: x,
        anchorY: y,
        subOffsetX: fCols ? 0 : subOffsetX,
        subOffsetY: fRows ? 0 : subOffsetY,
        freeze: {
            rowCount: frozenRows.length,
            colCount: frozenCols.length,
            width: frozenW,
            height: frozenH,
            startX: fCols ? fCols.start : 0,
            startY: fRows ? fRows.start : 0,
            minAnchorX: fCols ? fCols.end : 0,
            minAnchorY: fRows ? fRows.end : 0,
        },
    }
}
