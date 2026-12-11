import {
    buildSelectedDataFromCell,
    buildSelectedDataFromCellRange,
    buildSelectedDataFromLines,
} from 'logisheets-engine'
import type {SelectedData} from 'logisheets-engine'
import {globalStore} from '@/store'
import type {CellPlace, WhereItem} from './review-model'

/**
 * Where the reviewer is: the active view's sheet and the top-left of its
 * selection, or `null` with nothing selected.
 */
export function currentPlace(): CellPlace | null {
    const ctx = globalStore.activeViewContext
    const d = ctx?.selectedData.data
    if (!ctx || !d) return null
    if (d.ty === 'cellRange')
        return {sheetIdx: ctx.sheetIdx, row: d.d.startRow, col: d.d.startCol}
    return null
}

/**
 * Select a changed cell, switching sheets first when it is on another one.
 * The selection waits a frame for the sheet switch, as a named range's
 * Go To does; an `editbar` selection scrolls the cell into view.
 */
export function goToChange(
    place: CellPlace,
    activeSheet: number,
    setActiveSheet: (idx: number) => void,
    setSelection: (d: SelectedData) => void,
    /** Select all of it — the cells, or whole rows/columns — not one cell. */
    extent?: Extent
): void {
    const select = () => {
        const d =
            extent?.kind === 'cells'
                ? buildSelectedDataFromCellRange(
                      extent.rows[0],
                      extent.cols[0],
                      extent.rows[1],
                      extent.cols[1],
                      'editbar'
                  )
                : extent?.kind === 'lines'
                  ? buildSelectedDataFromLines(
                        extent.start,
                        extent.end,
                        extent.type,
                        'editbar'
                    )
                  : buildSelectedDataFromCell(place.row, place.col, 'editbar')
        setSelection(d)
    }
    if (place.sheetIdx !== activeSheet) {
        setActiveSheet(place.sheetIdx)
        requestAnimationFrame(select)
    } else {
        select()
    }
}

/** What selecting a change covers, beyond its top-left cell. */
export type Extent =
    | {kind: 'cells'; rows: [number, number]; cols: [number, number]}
    | {kind: 'lines'; start: number; end: number; type: 'row' | 'col'}

/**
 * The object a listed change is about, to select whole: a group's cells, the
 * rows or columns a step inserted. Removed lines are gone, and a block's lines
 * are the block's to show, so those (and everything else) select one cell.
 */
export function itemExtent(item: WhereItem): Extent | undefined {
    if (item.kind === 'range' && item.count > 1)
        return {kind: 'cells', rows: item.rows, cols: item.cols}
    if (item.kind === 'line') {
        const l = item.line
        if (l.kind === 'removed' || l.blockId !== undefined) return undefined
        return {
            kind: 'lines',
            start: l.start,
            end: l.start + l.count - 1,
            type: l.isRow ? 'row' : 'col',
        }
    }
    return undefined
}
