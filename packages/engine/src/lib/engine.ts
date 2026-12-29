/**
 * LogiSheets Engine - shared workbook layer and factory for views (Sessions).
 *
 * The Engine owns everything shared across all on-screen views of a single
 * workbook:
 * 1. The Worker and DataService (one worker / one workbook).
 * 2. The sheet-info cache and workbook-level events (ready/sheetChange/cellChange).
 * 3. A factory, `createSession()`, that hands back a {@link Session} — the
 *    per-view object that owns its own mounted UI, selection, active sheet,
 *    grid and viewport. Frontends decide where to keep each Session.
 *
 * The Engine does NOT re-invent the workbook API. Use `getWorkbook()` to
 * access the original logisheets-web API.
 *
 * For backwards compatibility, the Engine lazily owns a `_defaultSession` and
 * forwards the legacy per-view methods (mount/setSelection/render/…) to it, so
 * single-window callers can keep using `new Engine()` + `engine.mount(...)`
 * unchanged. Multi-window callers should use `engine.createSession()`.
 */

import type {SheetInfo, SelectedData, CellLayout} from 'logisheets-web'
import type {ChartExUpdate, ChartUpdate} from './chart/types'
import {isErrorMessage} from 'logisheets-web'
import {DataService, type BeforeLoadWorkbook} from './clients/service'
import {WorkbookClient} from './clients/workbook'
import {BlockManager} from './block'
import type {Grid, EngineConfig, ZoomOrigin} from '$types/index'
import {DEFAULT_ENGINE_CONFIG} from '$types/index'
import {Session} from './session'
import {
    setZoomFactor,
    getZoomFactor,
    setRequestedZoomFactor,
    getRequestedZoomFactor,
} from './components/utils'
import type {
    SessionHost,
    SessionMountOptions,
    SessionEventType,
    SessionEventMap,
} from './session'
// Import the worker INLINED (base64 blob) rather than as a separate asset.
// A separate worker chunk is emitted with an absolute `/assets/worker-*.js`
// URL, which only resolves when the host statically serves the engine's dist
// at the web root. Inlining makes the published bundle self-contained, so any
// consumer (Vite / webpack / Angular / plain script) boots the engine with no
// asset-copying or base-path configuration. (The WASM is already inlined.)
import MyWorker from './worker/worker.ts?worker&inline'

/** Workbook-level events, shared across all views. */
export type EngineEventType =
    'ready' | 'sheetChange' | 'cellChange' | 'zoomChange' | 'error'

export interface EngineEventMap {
    ready: void
    sheetChange: readonly SheetInfo[]
    cellChange: void
    /** The canvas zoom factor changed (1 = 100%). */
    zoomChange: number
    error: Error
}

type EventCallback<T extends EngineEventType> = (
    data: EngineEventMap[T]
) => void

/** Session-scoped event names, forwarded by the legacy on()/off() surface. */
const SESSION_EVENT_TYPES: readonly SessionEventType[] = [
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
]

function isSessionEvent(type: string): type is SessionEventType {
    return (SESSION_EVENT_TYPES as readonly string[]).includes(type)
}

/** @deprecated Use {@link SessionMountOptions}. Kept as an alias. */
export type EngineMountOptions = SessionMountOptions

export class Engine {
    private _dataService: DataService
    private _worker: Worker
    private _blockManager: BlockManager
    private _config: EngineConfig
    private _ready = false
    private _sheets: readonly SheetInfo[] = []

    // Per-view sessions sharing this engine's worker/workbook.
    private _sessions: Set<Session> = new Set()
    // Lazily-created default session backing the legacy per-view API.
    private _defaultSession: Session | null = null

    // Workbook-level event listeners.
    private _listeners: Map<EngineEventType, Set<EventCallback<any>>> =
        new Map()

    // Zoom coalescing: `_zooming` while a zoom is being applied, `_queuedZoom`
    // holding the latest target requested meanwhile (see setZoom).
    private _zooming = false
    private _queuedZoom: {factor: number; origin?: ZoomOrigin} | null = null

    constructor(config?: Partial<EngineConfig>) {
        this._config = {...DEFAULT_ENGINE_CONFIG, ...config}
        this._blockManager = new BlockManager()
        ;(
            [
                'ready',
                'sheetChange',
                'cellChange',
                'zoomChange',
                'error',
            ] as EngineEventType[]
        ).forEach((type) => {
            this._listeners.set(type, new Set())
        })

        // Create worker immediately using the bundled inline worker
        this._worker = new MyWorker()

        // Create data service immediately
        this._dataService = new DataService(this._worker)

        // Push the initial gridline visibility to the worker so a non-default
        // config is honored from the first render (the worker defaults to
        // showing both, matching DEFAULT_ENGINE_CONFIG).
        this._dataService.setShowGridLines(
            this._config.showHorizontalGridLines,
            this._config.showVerticalGridLines
        )
        // Likewise push the initial cell-value visibility to the worker.
        this._dataService.setShowCellValues(this._config.showCellValues)
        this._dataService.setShowFormulas(this._config.showFormulas)

        // A `bindFormSchema` observer used to stamp the schema's ref name onto
        // every host FieldInfo of the block, because the host store carried its own
        // copy of it. The projection reads the ref name off the schema that carries
        // it, so there is nothing left to keep in step.

        // Register shared callbacks
        this._dataService.registerCellUpdatedCallback(() => {
            this._sheets = this._dataService.getCacheAllSheetInfo()
            this._emit('cellChange', undefined)
            this._emit('sheetChange', this._sheets)
        })

        this._dataService.registerSheetUpdatedCallback(() => {
            this._sheets = this._dataService.getCacheAllSheetInfo()
            this._emit('sheetChange', this._sheets)
        })

        // Mark as ready once the worker is initialized
        this._dataService
            .getWorkbook()
            .getAllSheetInfo()
            .then((result) => {
                if (!isErrorMessage(result)) {
                    this._sheets = result
                }
                this._ready = true
                this._emit('ready', undefined)
            })
    }

    // ========================================================================
    // Session factory
    // ========================================================================

    /**
     * Create a new view (Session) backed by this engine's shared worker and
     * workbook. The caller owns the returned Session and decides where it
     * lives (component state, store, context, …). Mount it with
     * `session.mount(container)`.
     */
    createSession(): Session {
        const host: SessionHost = {
            getSheets: () => this._sheets,
            notifySheetsChange: (sheets) => {
                this._sheets = sheets
                this._emit('sheetChange', sheets)
            },
            releaseSession: (session) => {
                this._sessions.delete(session)
                if (this._defaultSession === session) {
                    this._defaultSession = null
                }
            },
            // A view asking to zoom (Ctrl/⌘ + wheel, pinch, or a zoom shortcut).
            // Zoom is engine-global, so the request comes back up here rather than
            // being applied by the view that saw the gesture.
            requestZoom: (factor, origin) => {
                void this.setZoom(factor, origin)
            },
        }
        const session = new Session(this._dataService, this._config, host)
        this._sessions.add(session)
        return session
    }

    /**
     * Lazily-created default session that backs the legacy per-view methods on
     * Engine (mount/setSelection/render/…). Most single-window callers never
     * touch this directly.
     */
    getDefaultSession(): Session {
        if (!this._defaultSession) {
            this._defaultSession = this.createSession()
            this._defaultSession.markPrimary()
        }
        return this._defaultSession
    }

    // ========================================================================
    // Legacy per-view API (delegates to the default session)
    // ========================================================================

    /** Mount the default session's UI. See {@link Session.mount}. */
    mount(container: HTMLElement, options: SessionMountOptions = {}): void {
        this.getDefaultSession().mount(container, options)
    }

    unmount(): void {
        this._defaultSession?.unmount()
    }

    isMounted(): boolean {
        return this._defaultSession?.isMounted() ?? false
    }

    getMountContainer(): HTMLElement | null {
        return this._defaultSession?.getMountContainer() ?? null
    }

    async initOffscreen(canvas: HTMLCanvasElement): Promise<void> {
        return this.getDefaultSession().initOffscreen(canvas)
    }

    /**
     * Replace the open workbook with `buffer` (`.xlsx` bytes) via the default
     * session. Every view's workbook is replaced — there is one per Engine.
     * Resolves null when the load failed (an `error` event carries why) or the
     * {@link setBeforeLoadWorkbook} gate cancelled it. Throws before `ready`.
     */
    async loadFile(buffer: Uint8Array, filename: string): Promise<Grid | null> {
        this._ensureReady()
        return this.getDefaultSession().loadFile(buffer, filename)
    }

    /**
     * Insert a chart from the current selection (each selected column becomes a
     * series). `chartType` is col|bar|line|area|pie|doughnut|scatter.
     */
    insertChart(chartType: string = 'col'): void {
        this._ensureReady()
        this.getDefaultSession().insertChart(chartType)
    }

    /** Reconfigure an existing chart (type and/or title). */
    updateChart(id: string, opts: ChartUpdate): void {
        this._ensureReady()
        this.getDefaultSession().updateChart(id, opts)
    }

    /** Edit a chartEx chart (treemap, waterfall, …); see `Session.updateChartEx`. */
    updateChartEx(id: string, opts: ChartExUpdate): void {
        this._ensureReady()
        this.getDefaultSession().updateChartEx(id, opts)
    }

    /**
     * Register a gate invoked before a workbook load replaces the current one
     * (see {@link DataService.setBeforeLoadWorkbook}). The host can show an
     * overwrite confirmation and return `false` to cancel. Pass `undefined` to
     * clear it.
     */
    setBeforeLoadWorkbook(handler?: BeforeLoadWorkbook): void {
        this._dataService.setBeforeLoadWorkbook(handler)
    }

    async render(anchorX = 0, anchorY = 0): Promise<Grid | null> {
        this._ensureReady()
        return this.getDefaultSession().render(anchorX, anchorY)
    }

    async resize(width: number, height: number): Promise<Grid | null> {
        this._ensureReady()
        return this.getDefaultSession().resize(width, height)
    }

    getGrid(): Grid | null {
        return this._defaultSession?.getGrid() ?? null
    }

    getSelection(): SelectedData {
        return this._defaultSession?.getSelection() ?? {source: 'none'}
    }

    setSelection(selection: SelectedData): void {
        this.getDefaultSession().setSelection(selection)
    }

    /** Scroll the default view to a cell; see `Session.revealCell`. */
    revealCell(row: number, col: number): void {
        this._defaultSession?.revealCell(row, col)
    }

    /** Give the default view's canvas the keyboard; see `Session.focus`. */
    focus(): void {
        this._defaultSession?.focus()
    }

    /** 0-based sheet index shown by the default session (0 if none yet). */
    getCurrentSheetIndex(): number {
        return this._defaultSession?.getCurrentSheetIndex() ?? 0
    }

    /**
     * Synchronous viewport-point → cell hit-test for the default (primary) view.
     * Returns null when unmounted or the point is outside the data canvas. See
     * {@link Session.hitTestCell}.
     */
    hitTestCell(
        clientX: number,
        clientY: number
    ): {row: number; col: number} | null {
        return this._defaultSession?.hitTestCell(clientX, clientY) ?? null
    }

    /**
     * Global canvas zoom, as a factor (1 = 100%). Modeled as an effective-DPI
     * multiplier on the unit↔px converters, so layout, hit-testing, overlays and
     * fonts all scale coherently across every view. Clamped to the config's
     * [minZoom, maxZoom]. Applies to all views (the worker + workbook are
     * shared), which is why it's global.
     *
     * `origin` is a viewport point to keep fixed (the pointer, for a wheel or
     * pinch zoom): the view containing it zooms about that point, every other
     * view keeps its own top-left cell.
     *
     * Calls made while a zoom is still applying are COALESCED: the latest factor
     * wins and is applied as soon as the in-flight one lands, so a burst of
     * wheel/pinch events costs one extra render, not one per event. Such a call
     * resolves as soon as it is queued, not when it has been applied — a caller
     * that must observe the result should read the settled value from
     * {@link getZoom} after the `zoomChange` event.
     */
    async setZoom(factor: number, origin?: ZoomOrigin): Promise<void> {
        const z = Math.min(
            this._config.maxZoom,
            Math.max(this._config.minZoom, factor)
        )
        // Publish the target immediately: a gesture handler mid-pinch chains its
        // next step off the REQUESTED zoom, not the applied one (see
        // getRequestedZoomFactor), so events arriving while this one is still
        // being applied keep accumulating instead of all reading the same base.
        setRequestedZoomFactor(z)
        this._queuedZoom = {factor: z, origin}
        if (this._zooming) return
        this._zooming = true
        try {
            // Drain: a zoom queued while the previous one was applying runs next.
            while (this._queuedZoom) {
                const next = this._queuedZoom
                this._queuedZoom = null
                await this._applyZoom(next.factor, next.origin)
            }
        } finally {
            this._zooming = false
            // Re-sync the requested factor with what actually landed. A no-op in the
            // normal path; this is what heals it if an apply threw.
            if (!this._queuedZoom) setRequestedZoomFactor(getZoomFactor())
        }
    }

    /** Current global zoom factor (1 = 100%). */
    getZoom(): number {
        return getZoomFactor()
    }

    // zoomIn/zoomOut step off the REQUESTED factor, not the applied one, so
    // holding down a zoom button keeps stepping while a step is still rendering.

    /** Zoom in one step (`config.zoomStep`), about `origin` when given. */
    zoomIn(origin?: ZoomOrigin): Promise<void> {
        return this.setZoom(
            getRequestedZoomFactor() * this._config.zoomStep,
            origin
        )
    }

    /** Zoom out one step (`config.zoomStep`), about `origin` when given. */
    zoomOut(origin?: ZoomOrigin): Promise<void> {
        return this.setZoom(
            getRequestedZoomFactor() / this._config.zoomStep,
            origin
        )
    }

    /** Back to 100%. */
    resetZoom(): Promise<void> {
        return this.setZoom(1)
    }

    private async _applyZoom(z: number, origin?: ZoomOrigin): Promise<void> {
        const current = getZoomFactor()
        if (Math.abs(z - current) < 1e-6) return
        const ratio = z / current
        // Main-thread converters (scroll extent, anchors, resize math).
        setZoomFactor(z)
        // Worker converters (layout + paint). Await so the re-render below lays
        // out at the new scale.
        await this._dataService.setZoom(z)
        // Re-render every mounted view. The one under `origin` holds that point
        // still; the rest keep their top-left cell in view.
        await Promise.all(
            [...this._sessions].map((s) =>
                s.getGrid() ? s.applyZoom(ratio, origin) : Promise.resolve()
            )
        )
        this._emit('zoomChange', z)
    }

    /**
     * Switch the default session to the 0-based sheet `index`. Throws before
     * `ready`. Call it before deleting/replacing the displayed sheet — see
     * {@link Session.setCurrentSheetIndex}.
     */
    setCurrentSheetIndex(index: number): void {
        this._ensureReady()
        this.getDefaultSession().setCurrentSheetIndex(index)
    }

    // ========================================================================
    // Lifecycle
    // ========================================================================

    /**
     * Destroy the engine: tear down every session and terminate the worker.
     */
    destroy(): void {
        // Snapshot first: Session.destroy() calls back into releaseSession,
        // which mutates _sessions.
        ;[...this._sessions].forEach((s) => s.destroy())
        this._sessions.clear()
        this._defaultSession = null
        if (this._worker) {
            this._worker.terminate()
        }
        this._ready = false
        this._listeners.forEach((set) => set.clear())
    }

    // ========================================================================
    // Event Handling (workbook-level)
    // ========================================================================

    /**
     * Subscribe to an event. Workbook-level events (ready/sheetChange/
     * cellChange/zoomChange) are handled by the Engine; per-view events
     * (selectionChange/gridChange/activeSheetChange/startEdit/invalidFormula/
     * find/contextMenu) are forwarded to the default session for backwards
     * compatibility — subscribing to one creates that session. `error` is
     * registered on both, but only sessions emit it today (failed
     * render/resize/unmounted loadFile of the default view).
     * `ready` is not replayed: check {@link isReady} before subscribing late.
     */
    on<T extends EngineEventType | SessionEventType>(
        type: T,
        callback: T extends EngineEventType
            ? EventCallback<T & EngineEventType>
            : (data: SessionEventMap[T & SessionEventType]) => void
    ): void {
        if (this._listeners.has(type as EngineEventType)) {
            this._listeners.get(type as EngineEventType)?.add(callback as any)
        }
        if (isSessionEvent(type)) {
            this.getDefaultSession().on(type, callback as any)
        }
    }

    off<T extends EngineEventType | SessionEventType>(
        type: T,
        callback: T extends EngineEventType
            ? EventCallback<T & EngineEventType>
            : (data: SessionEventMap[T & SessionEventType]) => void
    ): void {
        this._listeners.get(type as EngineEventType)?.delete(callback as any)
        if (isSessionEvent(type)) {
            this._defaultSession?.off(type, callback as any)
        }
    }

    private _emit<T extends EngineEventType>(
        type: T,
        data: EngineEventMap[T]
    ): void {
        this._listeners.get(type)?.forEach((cb) => cb(data))
    }

    // ========================================================================
    // Core Accessors (the original logisheets-web API)
    // ========================================================================

    /**
     * Get the workbook client for all workbook operations.
     * This provides access to the original logisheets-web API.
     */
    getWorkbook(): WorkbookClient {
        return this._dataService.getWorkbook()
    }

    /**
     * Get the data service for rendering operations.
     */
    getDataService(): DataService {
        return this._dataService
    }

    /**
     * Get the block manager for field/enum management.
     */
    getBlockManager(): BlockManager {
        return this._blockManager
    }

    // ========================================================================
    // Shared State Accessors
    // ========================================================================

    /**
     * Get cached sheet info.
     */
    getSheets(): readonly SheetInfo[] {
        return this._sheets
    }

    /**
     * Get engine configuration.
     */
    getConfig(): EngineConfig {
        return this._config
    }

    /**
     * Check if engine is ready.
     */
    isReady(): boolean {
        return this._ready
    }

    // ========================================================================
    // Display Settings
    // ========================================================================

    /**
     * Show or hide the default cell gridlines across every view of this
     * workbook. Updates the shared config and re-renders all mounted views.
     */
    async setShowGridLines(show: boolean): Promise<void> {
        this._config.showHorizontalGridLines = show
        this._config.showVerticalGridLines = show
        this._dataService.setShowGridLines(show, show)
        await Promise.all(
            [...this._sessions].map((s) =>
                s.getGrid() ? s.render() : Promise.resolve(null)
            )
        )
    }

    /**
     * Show or hide cell VALUES (the text/number content) across every view of
     * this workbook. Fills, borders and gridlines keep rendering. Updates the
     * shared config and re-renders all mounted views.
     */
    async setShowCellValues(show: boolean): Promise<void> {
        this._config.showCellValues = show
        this._dataService.setShowCellValues(show)
        await Promise.all(
            [...this._sessions].map((s) =>
                s.getGrid() ? s.render() : Promise.resolve(null)
            )
        )
    }

    /** Whether cell values (text) are currently rendered. */
    getShowCellValues(): boolean {
        return this._config.showCellValues
    }

    /**
     * Excel's "Show formulas" view across every view of this workbook: formula
     * cells draw their formula, other values draw unformatted. Changes no
     * cell, so it is not undoable and does not dirty the workbook.
     */
    async setShowFormulas(show: boolean): Promise<void> {
        this._config.showFormulas = show
        this._dataService.setShowFormulas(show)
        await Promise.all(
            [...this._sessions].map((s) =>
                s.getGrid() ? s.render() : Promise.resolve(null)
            )
        )
    }

    /** Whether the show-formulas view is on. */
    getShowFormulas(): boolean {
        return this._config.showFormulas
    }

    // ========================================================================
    // Private
    // ========================================================================

    private _ensureReady(): void {
        if (!this._ready) {
            throw new Error("Engine is not ready. Wait for the 'ready' event.")
        }
    }
}

// Default export for convenience
export default Engine
