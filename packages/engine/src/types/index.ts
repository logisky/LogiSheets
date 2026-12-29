/**
 * Core types for the LogiSheets engine.
 * This file contains all the interfaces that the engine interacts with externally.
 */

import type {
    BlockDisplayInfo,
    CellInfo,
    CellRef,
    FormulaDisplayInfo,
    MergeCell,
    SelectedData,
    SheetInfo,
    CellLayout,
} from 'logisheets-web'

// ============================================================================
// Grid Types - Used for rendering the spreadsheet
// ============================================================================

/** A visible row: 0-based sheet row `idx`, `height` in CSS px at the
 *  current zoom. */
export interface Row {
    height: number
    idx: number
}

/** A visible column: 0-based sheet column `idx`, `width` in CSS px. */
export interface Column {
    width: number
    idx: number
}

/**
 * The frozen part of a view. Its lines come first in `Grid.rows` /
 * `Grid.columns`, directly followed on screen by the scrolling ones, so a jump
 * in `idx` there means "scrolled past", not "hidden". On an axis with frozen
 * lines the view scrolls by whole lines and its `subOffset` is 0.
 */
export interface GridFreeze {
    /** How many of the laid-out rows / columns are frozen. */
    rowCount: number
    colCount: number
    /** The canvas px they take. */
    width: number
    height: number
    /** Document px of the frozen part's top-left. */
    startX: number
    startY: number
    /** The least the rest can be scrolled to: `Grid.anchorX` / `anchorY` when
     *  its first line directly follows the frozen ones. */
    minAnchorX: number
    minAnchorY: number
}

/**
 * What one render produced for one view: the resolved viewport and the
 * rows/columns (including partially visible ones) it painted, in order.
 * Overlays (selection, headers, block chrome) must be positioned from THIS
 * grid rather than recomputed, so they match the pixels on the canvas.
 */
export interface Grid {
    /** Viewport top-left in document CSS px, as resolved by the worker. With
     *  frozen lines: the top-left of the part that scrolls. */
    anchorX: number
    anchorY: number
    /**
     * Pixels by which the first visible row/column is scrolled past the canvas
     * top/left. `anchorY - firstVisibleRow.position.startRow`. Overlay helpers
     * subtract these so positions stay in canvas-pixel space.
     */
    subOffsetX: number
    subOffsetY: number
    rows: readonly Row[]
    columns: readonly Column[]
    /** Set while rows or columns are frozen. */
    freeze?: GridFreeze
    mergeCells?: readonly MergeCell[]
    /** Visible cells that are links (`CellInfo.isHyperlink`). */
    hyperlinks?: readonly {row: number; col: number}[]
    blockInfos?: readonly BlockDisplayInfo[]
    preRowHeight?: number
    preColWidth?: number
    nextRowHeight?: number
    nextColWidth?: number
}

/** The height, in points, a row needs to show its content (see
 *  DataService.fitRowHeights). */
export interface RowFitHeight {
    row: number
    height: number
}

/** A column's fitted width, in column-width units (see `SetColWidth`). */
export interface ColFitWidth {
    col: number
    width: number
}

// ============================================================================
// Selection Types - Used for cell selection
// ============================================================================

export interface SelectorStyle {
    x: number
    y: number
    width: number
    height: number
    borderTopWidth: number
    borderBottomWidth: number
    borderLeftWidth: number
    borderRightWidth: number
}

// ============================================================================
// Range Types - Position and coordinate system
// ============================================================================

export class Range {
    static fromMergeCell(mergeCell: MergeCell): Range {
        return new Range()
            .setEndCol(mergeCell.endCol)
            .setStartCol(mergeCell.startCol)
            .setEndRow(mergeCell.endRow)
            .setStartRow(mergeCell.startRow)
    }

    get width(): number {
        return this._endCol - this._startCol
    }

    get height(): number {
        return this._endRow - this._startRow
    }

    get startRow(): number {
        return this._startRow
    }

    get startCol(): number {
        return this._startCol
    }

    get endRow(): number {
        return this._endRow
    }

    get endCol(): number {
        return this._endCol
    }

    setStartRow(startRow: number): this {
        this._startRow = startRow
        return this
    }

    setStartCol(startCol: number): this {
        this._startCol = startCol
        return this
    }

    setEndRow(endRow: number): this {
        this._endRow = endRow
        return this
    }

    setEndCol(endCol: number): this {
        this._endCol = endCol
        return this
    }

    setStartEndRow(row: number): this {
        this._startRow = row
        this._endRow = row
        return this
    }

    setStartEndCol(col: number): this {
        this._startCol = col
        this._endCol = col
        return this
    }

    reset(): void {
        this.setEndCol(0).setEndRow(0).setStartCol(0).setStartRow(0)
    }

    cover(range: Range): boolean {
        return (
            this._startRow <= range._startRow &&
            this._startCol <= range._startCol &&
            this._endRow >= range._endRow &&
            this._endCol >= range._endCol
        )
    }

    equals(other: Range): boolean {
        return (
            other._startRow === this._startRow &&
            other._startCol === this._startCol &&
            other._endCol === this._endCol &&
            other._endRow === this._endRow
        )
    }

    private _startRow = 0
    private _startCol = 0
    private _endRow = 0
    private _endCol = 0
}

// ============================================================================
// Cell Types - Cell representation
// ============================================================================

export type CellType =
    'Cell' | 'LeftTop' | 'FixedLeftHeader' | 'FixedTopHeader' | 'unknown'

export class Cell {
    constructor(public type: CellType) {}

    get width(): number {
        return this.position.width
    }

    get height(): number {
        return this.position.height
    }

    setCoordinate(coordinate: Range): this {
        this.coordinate = coordinate
        return this
    }

    setPosition(position: Range): this {
        this.position = position
        return this
    }

    equals(cell: Cell): boolean {
        return cell.type === this.type && this.position.equals(cell.position)
    }

    public coordinate = new Range()
    public position = new Range()
    public info?: CellInfo
}

// ============================================================================
// Canvas Component Props - External interface for the Canvas component
// ============================================================================

export interface CanvasProps {
    selectedData: SelectedData
    onSelectedDataChange: (e: SelectedData) => void
    activeSheet: number
    onActiveSheetChange: (s: number) => void
    onSelectedDataContentChanged: (e: object) => void
    grid: Grid | null
    onGridChange: (grid: Grid | null) => void
    cellLayouts: CellLayout[]
}

// ============================================================================
// Engine Events - Events emitted by the engine
// ============================================================================

export interface EngineEvents {
    onSheetChange: (sheets: readonly SheetInfo[]) => void
    onCellUpdate: () => void
    onError: (error: Error) => void
}

// ============================================================================
// Engine Configuration
// ============================================================================

/**
 * Engine/view options. Pass a partial to `new Engine(config)`; missing keys
 * come from {@link DEFAULT_ENGINE_CONFIG}. The Engine keeps one copy shared by
 * all its sessions, and its setters (setShowGridLines, setShowCellValues, setShowFormulas)
 * mutate it in place.
 */
export interface EngineConfig {
    /** Width of the left header panel in pixels */
    leftTopWidth: number
    /** Height of the top header panel in pixels */
    leftTopHeight: number
    /** Show horizontal grid lines */
    showHorizontalGridLines: boolean
    /** Show vertical grid lines */
    showVerticalGridLines: boolean
    /** Render cell values (text). When false, fills/borders/gridlines still
     * render but cell text is skipped. */
    showCellValues: boolean
    /** Draw formulas instead of their results (Excel's "Show formulas"). */
    showFormulas: boolean
    /** Default cell width in pt. Not read by the engine today. */
    defaultCellWidth: number
    /** Default cell height in pt. Not read by the engine today. */
    defaultCellHeight: number
    /** Scrollbar size in pixels */
    scrollbarSize: number
    /** Lower bound of the canvas zoom factor (1 = 100%). */
    minZoom: number
    /** Upper bound of the canvas zoom factor. */
    maxZoom: number
    /**
     * Ctrl/⌘ + wheel (and the trackpad pinch, which browsers report as a
     * ctrlKey wheel) zooms the canvas. Turn off for a host that drives zoom
     * itself.
     */
    wheelZoom: boolean
    /** Ctrl/⌘ + `+` / `-` / `0` zoom in / out / reset to 100%. */
    zoomShortcuts: boolean
    /** Multiplier applied per zoom-shortcut press (and per zoom-button click). */
    zoomStep: number
    /**
     * Keyboard bindings. `'web'` steers clear of the chords a browser keeps
     * for itself; `'excel'` matches Excel and suits a host with no browser
     * around it, such as a desktop shell. See `Keymap` in the shortcuts table.
     */
    keymap: 'web' | 'excel'
}

/**
 * Viewport point a zoom should keep fixed — the pointer for a wheel/pinch
 * zoom. The view containing the point anchors it; every other view keeps its
 * own top-left cell. Omit to anchor at the top-left everywhere.
 */
export interface ZoomOrigin {
    clientX: number
    clientY: number
}

export const DEFAULT_ENGINE_CONFIG: EngineConfig = {
    leftTopWidth: 32,
    leftTopHeight: 24,
    showHorizontalGridLines: true,
    showVerticalGridLines: true,
    showCellValues: true,
    showFormulas: false,
    defaultCellWidth: 6,
    defaultCellHeight: 25,
    scrollbarSize: 16,
    minZoom: 0.5,
    maxZoom: 3,
    wheelZoom: true,
    zoomShortcuts: true,
    zoomStep: 1.1,
    keymap: 'web',
}

// ============================================================================
// Re-exports from logisheets-web for convenience
// ============================================================================

export type {
    SelectedData,
    SelectedCellRange,
    SelectedLines,
    SheetInfo,
    CellInfo,
    CellRef,
    FormulaDisplayInfo,
    MergeCell,
    BlockDisplayInfo,
    CellLayout,
    Transaction,
    Payload,
} from 'logisheets-web'
