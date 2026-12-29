export {default as Spreadsheet} from './Spreadsheet.svelte'
export {default as ColumnHeaders} from './ColumnHeaders.svelte'
export {default as RowHeaders} from './RowHeaders.svelte'
export {default as Selector} from './Selector.svelte'
export {default as SheetTabs} from './SheetTabs.svelte'
export {default as Scrollbar} from './Scrollbar.svelte'
export {default as ContextMenu} from './ContextMenu.svelte'

// Utility functions - export for external use
export {
    match,
    xForColStart,
    xForColEnd,
    yForRowStart,
    visibleRuns,
    yForRowEnd,
    getPosition,
    getSelectedCellRange,
    getSelectedRows,
    getSelectedColumns,
    getSelectedLines,
    findVisibleRowIdxRange,
    findVisibleColIdxRange,
    buildSelectedDataFromCell,
    buildSelectedDataFromCellRange,
    ptToPx,
    pxToPt,
    pxToWidth,
    simpleUuid,
} from './utils'
