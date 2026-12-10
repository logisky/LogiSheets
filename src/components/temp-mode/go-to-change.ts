import {buildSelectedDataFromCell} from 'logisheets-engine'
import type {SelectedData} from 'logisheets-engine'
import {globalStore} from '@/store'
import type {CellPlace} from './review-model'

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
    setSelection: (d: SelectedData) => void
): void {
    const select = () => {
        const d = buildSelectedDataFromCell(place.row, place.col, 'editbar')
        setSelection(d)
    }
    if (place.sheetIdx !== activeSheet) {
        setActiveSheet(place.sheetIdx)
        requestAnimationFrame(select)
    } else {
        select()
    }
}
