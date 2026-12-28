/**
 * Session - per-view state for a single spreadsheet window.
 *
 * A Session owns everything that is specific to ONE on-screen view of the
 * workbook: its mounted UI, the active sheet, the current selection, the
 * rendered grid, and the viewport anchor. Multiple Sessions share a single
 * {@link Engine} (and therefore a single worker / workbook), so editing in
 * one Session is reflected in the others.
 *
 * The shared, workbook-level concerns (the worker, the WorkbookClient, the
 * sheet-info cache, the `ready`/`sheetChange`/`cellChange` events) stay on
 * the Engine. Anything per-view lives here.
 *
 * Frontends decide where a Session lives — keep it in component state, a
 * store, a context, wherever. The Engine just hands one back from
 * `engine.createSession()`.
 */

import type {SheetInfo, SelectedData, CellLayout} from 'logisheets-web'
import type {ChartExUpdate, ChartUpdate} from './chart/types'
import {isErrorMessage} from 'logisheets-web'
import type {DataService} from './clients/service'
import {isLoadCancelled} from './clients/service'
import type {Grid, EngineConfig, ZoomOrigin} from '$types/index'
import type {HostShortcutId} from './components/shortcuts'
import {mount, unmount} from 'svelte'
import Spreadsheet from './components/Spreadsheet.svelte'
import type {ContextMenuContext} from './components/contextMenuTypes'
import type {ClipboardEventInfo} from './clipboard/events'
import {hostWindow} from './components/utils'

/** Events scoped to a single view. */
export type SessionEventType =
    | 'selectionChange'
    | 'gridChange'
    | 'activeSheetChange'
    | 'startEdit'
    | 'invalidFormula'
    | 'find'
    | 'contextMenu'
    | 'followHyperlink'
    | 'insertHyperlink'
    | 'shortcutIntent'
    | 'clipboard'
    | 'error'

export interface SessionEventMap {
    selectionChange: SelectedData
    gridChange: Grid | null
    activeSheetChange: number
    /**
     * The user started editing a cell. `mode` is Excel's: `enter` when typing
     * began the edit (arrows point at cells or commit), `edit` for F2 or a
     * double-click (arrows move the caret).
     */
    startEdit: {
        row: number
        col: number
        initialText: string
        mode: 'enter' | 'edit'
    }
    invalidFormula: void
    find: void
    /**
     * The user opened the context menu (right-clicked a cell or a row/column
     * header). The engine renders NO menu of its own — the host listens for
     * this and renders whatever menu it likes at `(x, y)` (viewport
     * coordinates), using `context` to decide the items.
     */
    contextMenu: {context: ContextMenuContext; x: number; y: number}
    /**
     * The user Ctrl/⌘+clicked a cell that is a link (`CellInfo.isHyperlink`).
     * The engine follows nothing itself — the host asks `getHyperlink` for
     * the target and decides how to open it.
     */
    followHyperlink: {sheetIdx: number; row: number; col: number}
    /**
     * Ctrl/⌘+K: the user wants to insert or edit the link on the active cell.
     * The engine has no dialog; the host opens one.
     */
    insertHyperlink: {sheetIdx: number; row: number; col: number}
    /**
     * A shortcut the grid cannot carry out itself — every id in
     * `HOST_SHORTCUTS`: Ctrl/⌘+S save, Ctrl/⌘+1 format cells, Alt+= AutoSum,
     * Shift+F11 new sheet, Shift+F2 comment, Ctrl/⌘+Shift+~ ! @ # $ % ^
     * number formats, and under the `excel` keymap Ctrl+T, Ctrl+9 / 0 hide,
     * Ctrl+Shift+9 / 0 unhide. The host acts on `selectedData`, the view's
     * selection when the key was pressed.
     * The key is consumed either way, so a host that ignores an id leaves
     * that key doing nothing.
     */
    shortcutIntent: {
        id: HostShortcutId
        sheetIdx: number
        selectedData: SelectedData
    }
    /**
     * A copy, cut or paste that did not work, or worked with something the
     * user should know: cells left out, formulas that could not follow a cut,
     * numbers that may have been rounded. One that simply worked is silent.
     */
    clipboard: ClipboardEventInfo
    error: Error
}

type SessionEventCallback<T extends SessionEventType> = (
    data: SessionEventMap[T]
) => void

export interface SessionMountOptions {
    /** Show sheet tabs at bottom */
    showSheetTabs?: boolean
    /** Show scrollbars */
    showScrollbars?: boolean
    /** Cell layouts for custom rendering */
    cellLayouts?: CellLayout[]
    /** Getter for whether a formula is being edited (prevents canvas from taking focus) */
    getIsEditingFormula?: () => boolean
    /** Callback when an invalid formula is entered */
    onInvalidFormula?: () => void
}

/**
 * Hooks the owning Engine provides so a Session can read shared sheet info
 * and bubble workbook-level changes back up to the Engine's shared listeners.
 */
export interface SessionHost {
    /** Current cached sheet info (shared across all sessions). */
    getSheets(): readonly SheetInfo[]
    /** Bubble a sheet-list change up to the Engine's shared `sheetChange`. */
    notifySheetsChange(sheets: readonly SheetInfo[]): void
    /** Tell the Engine this session is destroyed so it can drop it. */
    releaseSession(session: Session): void
    /**
     * A view saw a zoom gesture (Ctrl/⌘ + wheel, pinch, or a zoom shortcut).
     * Zoom is engine-global — the Engine clamps, applies and re-renders every
     * view. `origin` is the viewport point to keep fixed.
     */
    requestZoom(factor: number, origin?: ZoomOrigin): void
}

// Each Session renders to its own OffscreenCanvas in the shared worker,
// keyed by a process-unique canvasId. Start at 1 so the legacy single-canvas
// default of 0 never collides with a real session.
let _nextCanvasId = 1

export class Session {
    private _currentSheetIdx = 0
    private _grid: Grid | null = null
    private _selectedData: SelectedData = {source: 'none'}

    // Mount state
    private _mountedComponent: ReturnType<typeof mount> | null = null
    private _mountContainer: HTMLElement | null = null

    // Event listeners (per-view)
    private _listeners: Map<SessionEventType, Set<SessionEventCallback<any>>> =
        new Map()

    // Unique id for this view's OffscreenCanvas in the shared worker. Shared
    // with the mounted Spreadsheet component so engine-side render() and the
    // component's own render target the same canvas.
    private readonly _canvasId = _nextCanvasId++

    // Whether this is the primary view. Only the primary keeps the data
    // service's legacy "active view" sheet pointer in sync — secondary views
    // switch their own sheet without clobbering what app-level consumers
    // (toolbar, edit bar) read for the main view.
    private _isPrimary = false

    /** Mark this session as the primary view. Called by the Engine for its
     *  default session. */
    markPrimary(): void {
        this._isPrimary = true
    }

    constructor(
        private readonly _dataService: DataService,
        private readonly _config: EngineConfig,
        private readonly _host: SessionHost
    ) {
        ;(
            [
                'selectionChange',
                'gridChange',
                'activeSheetChange',
                'startEdit',
                'invalidFormula',
                'find',
                'contextMenu',
                'followHyperlink',
                'insertHyperlink',
                'shortcutIntent',
                'clipboard',
                'error',
            ] as SessionEventType[]
        ).forEach((type) => {
            this._listeners.set(type, new Set())
        })
    }

    // ========================================================================
    // Mount / Unmount (UI)
    // ========================================================================

    /**
     * Mount the spreadsheet UI (Svelte `Spreadsheet`) into `container`, which
     * should have a definite size — the canvas fills it. Mounting twice warns
     * and is ignored; call {@link unmount} first. The component transfers its
     * own canvas to the worker, so do not also call {@link initOffscreen}.
     * Current selection and active sheet are passed in as initial props.
     */
    mount(container: HTMLElement, options: SessionMountOptions = {}): void {
        if (this._mountedComponent) {
            console.warn('Session is already mounted. Call unmount() first.')
            return
        }

        this._mountContainer = container

        this._mountedComponent = mount(Spreadsheet, {
            target: container,
            props: {
                canvasId: this._canvasId,
                selectedData: this._selectedData,
                activeSheet: this._currentSheetIdx,
                cellLayouts: options.cellLayouts ?? [],
                config: this._config,
                showSheetTabs: options.showSheetTabs ?? true,
                showScrollbars: options.showScrollbars ?? true,
                getIsEditingFormula: options.getIsEditingFormula,
                onSelectedDataChange: (
                    data: SelectedData,
                    pointing?: boolean
                ) => {
                    // A pointed cell is a reference for the formula being
                    // edited, not a selection; listeners still hear of it.
                    if (!pointing) this._selectedData = data
                    this._emit('selectionChange', data)
                },
                onActiveSheetChange: (sheet: number) => {
                    this._currentSheetIdx = sheet
                    this._emit('activeSheetChange', sheet)
                },
                onGridChange: (grid: Grid | null) => {
                    this._grid = grid
                    this._emit('gridChange', grid)
                },
                onSheetsChange: (sheets: readonly SheetInfo[]) => {
                    this._host.notifySheetsChange(sheets)
                },
                // Engine renders no menu — surface the trigger so the host can.
                onContextMenu: (
                    context: ContextMenuContext,
                    x: number,
                    y: number
                ) => {
                    this._emit('contextMenu', {context, x, y})
                },
                onStartEdit: (
                    row: number,
                    col: number,
                    initialText: string,
                    mode: 'enter' | 'edit'
                ) => {
                    this._emit('startEdit', {row, col, initialText, mode})
                },
                onInvalidFormula: () => {
                    this._emit('invalidFormula', undefined)
                    options.onInvalidFormula?.()
                },
                onFind: () => {
                    this._emit('find', undefined)
                },
                onFollowHyperlink: (row: number, col: number) => {
                    this._emit('followHyperlink', {
                        sheetIdx: this._currentSheetIdx,
                        row,
                        col,
                    })
                },
                onInsertHyperlink: (row: number, col: number) => {
                    this._emit('insertHyperlink', {
                        sheetIdx: this._currentSheetIdx,
                        row,
                        col,
                    })
                },
                onShortcutIntent: (
                    id: HostShortcutId,
                    selectedData: SelectedData
                ) => {
                    this._emit('shortcutIntent', {
                        id,
                        sheetIdx: this._currentSheetIdx,
                        selectedData,
                    })
                },
                onClipboard: (info: ClipboardEventInfo) => {
                    this._emit('clipboard', info)
                },
                // Zoom is engine-global; hand the gesture up rather than applying it
                // to this view alone.
                onZoomRequest: (factor: number, origin?: ZoomOrigin) => {
                    this._host.requestZoom(factor, origin)
                },
                // Pass data service for internal use
                dataService: this._dataService,
            },
        })
    }

    /**
     * Unmount the spreadsheet UI.
     */
    unmount(): void {
        if (this._mountedComponent) {
            unmount(this._mountedComponent)
            this._mountedComponent = null
            this._mountContainer = null
        }
    }

    isMounted(): boolean {
        return this._mountedComponent !== null
    }

    getMountContainer(): HTMLElement | null {
        return this._mountContainer
    }

    /**
     * Headless alternative to {@link mount}: hand `canvas` to the worker and
     * drive it with {@link render}/{@link resize}. A canvas can be transferred
     * only once (a second call throws in the browser). Silently does nothing
     * where `transferControlToOffscreen` is unsupported.
     */
    async initOffscreen(canvas: HTMLCanvasElement): Promise<void> {
        if ('transferControlToOffscreen' in canvas) {
            const offscreen = canvas.transferControlToOffscreen()
            await this._dataService.initOffscreen(
                offscreen,
                this._canvasId,
                hostWindow(canvas).devicePixelRatio
            )
        }
    }

    /**
     * Destroy this view. Does NOT terminate the shared worker — that belongs
     * to the Engine.
     */
    destroy(): void {
        this.unmount()
        this._listeners.forEach((set) => set.clear())
        this._host.releaseSession(this)
    }

    // ========================================================================
    // Event Handling (per-view)
    // ========================================================================

    /** Subscribe to a per-view event. Callbacks run synchronously on emit. */
    on<T extends SessionEventType>(
        type: T,
        callback: SessionEventCallback<T>
    ): void {
        this._listeners.get(type)?.add(callback)
    }

    off<T extends SessionEventType>(
        type: T,
        callback: SessionEventCallback<T>
    ): void {
        this._listeners.get(type)?.delete(callback)
    }

    private _emit<T extends SessionEventType>(
        type: T,
        data: SessionEventMap[T]
    ): void {
        this._listeners.get(type)?.forEach((cb) => cb(data))
    }

    // ========================================================================
    // File / Render
    // ========================================================================

    /**
     * Load a workbook from a file buffer and refresh this view.
     *
     * When the UI is mounted, delegate to the Spreadsheet component's own
     * `loadWorkbook` so it can call `updateDocumentDimensions` and refresh its
     * internal Svelte state. Going through `dataService.loadWorkbook` directly
     * paints the worker side but leaves the Svelte component with stale
     * dimensions/anchors from the previous workbook — visible as blank
     * canvases when switching sheets after a file load.
     */
    async loadFile(buffer: Uint8Array, filename: string): Promise<Grid | null> {
        const mounted = this._mountedComponent as any
        if (mounted && typeof mounted.loadWorkbook === 'function') {
            // The mounted component returns false when the beforeLoad gate vetoed
            // the load (nothing changed) — propagate that as a null result so the
            // host skips its post-load bookkeeping.
            const loaded = await mounted.loadWorkbook(buffer, filename)
            if (!loaded) return null
            return this._grid
        }
        const result = await this._dataService.loadWorkbook(
            buffer,
            filename,
            this._canvasId
        )
        if (isErrorMessage(result)) {
            // A gate veto is a user-initiated cancellation, not a failure — stay
            // silent instead of emitting an error.
            if (!isLoadCancelled(result))
                this._emit('error', new Error(result.msg))
            return null
        }
        this._grid = result
        this._emit('gridChange', result)
        return result
    }

    /**
     * Insert a chart from the current selection (each selected column becomes a
     * series). Requires a mounted UI. `chartType` is
     * col|bar|line|area|pie|doughnut|scatter.
     */
    insertChart(chartType: string = 'col'): void {
        const mounted = this._mountedComponent as any
        if (mounted && typeof mounted.insertChart === 'function') {
            mounted.insertChart(chartType)
        }
    }

    /**
     * Reconfigure an existing chart: type, title, legend, axis titles, data
     * labels, number format, or the data references themselves. Requires a
     * mounted UI.
     */
    updateChart(id: string, opts: ChartUpdate): void {
        const mounted = this._mountedComponent as any
        if (mounted && typeof mounted.updateChart === 'function') {
            mounted.updateChart(id, opts)
        }
    }

    /**
     * Edit a chartEx chart (treemap, sunburst, funnel, box & whisker,
     * histogram, Pareto, waterfall): title, data ranges, and its kind's own
     * settings. Requires a mounted UI.
     */
    updateChartEx(id: string, opts: ChartExUpdate): void {
        const mounted = this._mountedComponent as any
        if (mounted && typeof mounted.updateChartEx === 'function') {
            mounted.updateChartEx(id, opts)
        }
    }

    /**
     * Render the current sheet into this view's canvas. `anchorX`/`anchorY` are
     * the viewport's top-left in document CSS pixels (scroll offset); the
     * worker may adjust them, so read the resolved anchor from the returned
     * grid. Needs a canvas already registered via {@link mount} or
     * {@link initOffscreen}. A mounted component renders itself — calling this
     * then also bypasses its anchor/scroll state. Failures emit `error` and
     * resolve to null.
     */
    async render(anchorX = 0, anchorY = 0): Promise<Grid | null> {
        const sheetId = this._dataService.getSheetIdByIdx(this._currentSheetIdx)
        const result = await this._dataService.render(
            sheetId,
            anchorX,
            anchorY,
            this._canvasId
        )
        if (isErrorMessage(result)) {
            this._emit('error', new Error(result.msg))
            return null
        }
        this._grid = result
        this._emit('gridChange', result)
        return result
    }

    /**
     * Resize the canvas to `width`×`height` CSS pixels (backing store is
     * scaled by `devicePixelRatio`) and re-render at the last anchor. For
     * headless views; a mounted component tracks its container itself.
     * Failures emit `error` and resolve to null.
     */
    async resize(width: number, height: number): Promise<Grid | null> {
        const result = await this._dataService.resize(
            width,
            height,
            hostWindow(this._mountContainer).devicePixelRatio,
            this._canvasId
        )
        if (isErrorMessage(result)) {
            this._emit('error', new Error(result.msg))
            return null
        }
        this._grid = result
        this._emit('gridChange', result)
        return result
    }

    // ========================================================================
    // State Accessors
    // ========================================================================

    getGrid(): Grid | null {
        return this._grid
    }

    getSelection(): SelectedData {
        return this._selectedData
    }

    /**
     * Replace the selection, emit `selectionChange`, push it into the mounted
     * component (which redraws the selector and scrolls it into view), and
     * give this view the keyboard: a highlighted cell is one the user can type
     * into straight away. See {@link focus} for when focus is not taken.
     */
    setSelection(selection: SelectedData): void {
        this._selectedData = selection
        this._emit('selectionChange', selection)
        // Push the new value into the mounted Svelte component so its selector
        // overlay re-renders and its auto-scroll $effect fires. Without this
        // delegation, the engine's internal state and the canvas-side state
        // diverge.

        const mounted = this._mountedComponent as any
        if (mounted && typeof mounted.setSelectedData === 'function') {
            mounted.setSelectedData(selection)
        }
        // Not while focus is inside an element marked `data-keeps-focus`: a
        // find bar moves the selection as the user types into it.
        if (mounted && typeof mounted.focusGrid === 'function') {
            mounted.focusGrid(true)
        }
    }

    /**
     * Copy the selection, as Ctrl/⌘+C does. Call it synchronously from a click
     * handler: the browser only opens the clipboard to a user's own action.
     * Problems arrive as a `clipboard` event.
     */
    copy(): void {
        void (this._mountedComponent as any)?.copySelection?.(false)
    }

    /** Cut the selection; its cells move when they are pasted. See {@link copy}. */
    cut(): void {
        void (this._mountedComponent as any)?.copySelection?.(true)
    }

    /**
     * Paste onto the selection. Unlike Ctrl/⌘+V this reads the clipboard
     * without a paste event, so the browser may ask the user for permission.
     * `valuesOnly` leaves formulas and formatting behind.
     */
    paste(options: {valuesOnly?: boolean} = {}): void {
        void (this._mountedComponent as any)?.pasteSelection?.(
            options.valuesOnly ?? false
        )
    }

    /**
     * Scroll a cell into view, leaving the selection where it is. Pointing at
     * cells for a formula uses it: the selection stays on the edited cell
     * (Excel), only the reference highlight moves.
     */
    revealCell(row: number, col: number): void {
        const mounted = this._mountedComponent as any
        if (mounted && typeof mounted.revealCell === 'function') {
            void mounted.revealCell(row, col)
        }
    }

    /**
     * Move keyboard focus to this view's canvas. Does nothing while a formula
     * is being edited (cell clicks point into it; see `getIsEditingFormula`).
     */
    focus(): void {
        const mounted = this._mountedComponent as any
        if (mounted && typeof mounted.focusGrid === 'function') {
            mounted.focusGrid()
        }
    }

    /** 0-based index (not id) of the sheet this view displays. */
    getCurrentSheetIndex(): number {
        return this._currentSheetIdx
    }

    /**
     * Resolve a viewport point (clientX/clientY) to a cell in THIS view,
     * synchronously and with no worker round-trip. Returns null when the point
     * is outside the data canvas or the view isn't mounted. Used by host-side
     * craft input routing, which must decide synchronously whether to forward an
     * event to the engine.
     */
    hitTestCell(
        clientX: number,
        clientY: number
    ): {row: number; col: number} | null {
        const mounted = this._mountedComponent as any
        if (mounted && typeof mounted.hitTestCell === 'function') {
            return mounted.hitTestCell(clientX, clientY)
        }
        return null
    }

    /**
     * Re-render this view after a global zoom change. `ratio` is
     * newZoom/oldZoom. When `origin` falls inside this view's canvas that point
     * is held still (zoom about the pointer); otherwise the top-left cell stays
     * put. No-op when unmounted. The worker must already hold the new zoom
     * (Engine.setZoom guarantees this).
     */
    applyZoom(ratio: number, origin?: ZoomOrigin): Promise<void> {
        const mounted = this._mountedComponent as any
        if (mounted && typeof mounted.applyZoom === 'function') {
            return mounted.applyZoom(ratio, origin)
        }
        return Promise.resolve()
    }

    /**
     * Switch this view to the sheet at 0-based `index` and emit
     * `activeSheetChange`. Not range-checked here; the mounted component
     * renders whatever id the index maps to.
     *
     * Call this BEFORE a transaction that deletes or replaces the sheet this
     * view displays. The view tracks an index, and its post-delete clamp
     * reads a stale sheet list (see the cell-updated handler in
     * Spreadsheet.svelte), so deleting the displayed sheet otherwise leaves
     * the canvas painting a sheet that no longer exists.
     */
    setCurrentSheetIndex(index: number): void {
        this._currentSheetIdx = index
        // Keep the data service's legacy "active view" pointer in sync — but
        // only for the primary view, so a secondary view switching its own sheet
        // doesn't clobber what app-level consumers (toolbar, edit bar) read.
        if (this._isPrimary) {
            this._dataService.setCurrentSheetIdx(index)
        }
        // When the UI is mounted, delegate to the Spreadsheet component's own
        // setActiveSheet so it can refresh its internal grid state (and thus
        // column/row headers and overlays).

        const mounted = this._mountedComponent as any
        if (mounted && typeof mounted.setActiveSheet === 'function') {
            mounted.setActiveSheet(index)
        }
        this._emit('activeSheetChange', index)
    }

    /** Cached sheet info (shared, read through the host). */
    getSheets(): readonly SheetInfo[] {
        return this._host.getSheets()
    }

    getConfig(): EngineConfig {
        return this._config
    }
}

export default Session
