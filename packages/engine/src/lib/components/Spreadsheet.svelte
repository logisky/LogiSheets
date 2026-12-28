<script lang="ts">
    import { onMount, untrack } from 'svelte'
    import type { Grid, CellLayout, EngineConfig, ZoomOrigin } from '$types/index'
    import { DEFAULT_ENGINE_CONFIG } from '$types/index'
    import type { SelectedData, SheetInfo, Transaction, EditPayload, StyleUpdateType, ChartInfo, UpdateChart, UpdateChartEx } from 'logisheets-web'
    import { isErrorMessage } from 'logisheets-web'
    import { DataService } from '$lib/clients/service'
    import ChartView from '$lib/chart/ChartView.svelte'
    import ChartSettings from '$lib/chart/ChartSettings.svelte'
    import ChartExSettings from '$lib/chart/ChartExSettings.svelte'
    import {chartDataRefsFromSelection} from '$lib/chart/from-selection'
    import {chartSourceRanges, isRangeVisible} from '$lib/chart/source-ranges'
    import {
        mapChartToOption,
        chartInfoToModel,
        chartExToOption,
        preservedChartLabel,
    } from '$lib/chart'
    // Inlined (base64 blob) so the published bundle is self-contained — see
    // the matching import in engine.ts for why a separate worker asset breaks
    // external consumers.
    import MyWorker from '../worker/worker.ts?worker&inline'
    import {
        match,
        xForColStart,
        xForColEnd,
        xForColStartUnclamped,
        yForRowStartUnclamped,
        yForRowStart,
        hasLineIn,
        yForRowEnd,
        getSelectedCellRange,
        getSelectedLines,
        getSelectedRows,
        getSelectedColumns,
        findVisibleRowIdxRange,
        findVisibleColIdxRange,
        buildSelectedDataFromCell,
        buildSelectedDataFromCellRange,
        buildSelectedDataFromLines,
        ptToPx,
        pxToPt,
        getRequestedZoomFactor,
        pxToWidth,
        widthToPx,
        simpleUuid,
        toA1notation,
        quoteSheetName,
        hostWindow,
    } from './utils'
    import ColumnHeaders from './ColumnHeaders.svelte'
    import RowHeaders from './RowHeaders.svelte'
    import Selector from './Selector.svelte'
    import SheetTabs from './SheetTabs.svelte'
    import Scrollbar from './Scrollbar.svelte'
    import type { ContextMenuContext } from './contextMenuTypes'
    import {
        readClipboard,
        writeClipboard,
        type ClipboardContent,
        type ClipboardProblem,
        type MarkedRange,
    } from '$lib/clipboard'
    import type { ClipboardEventInfo } from '$lib/clipboard/events'
    import {
        dispatchShortcut,
        matchShortcut,
        HOST_SHORTCUTS,
        type HostShortcutId,
        type ShortcutHandlers,
    } from './shortcuts'
    // Pure wheel/selection arithmetic, kept out of this file so it can be
    // unit-tested without a worker or a canvas (see grid_nav.test.ts).
    import {
        alignFor,
        expandRangeToMerges as expandToMerges,
        fillRanges,
        linePayloadType,
        mergeAt as mergeAtIn,
        targetLines,
        rangeFromCorners,
        stepFocus,
        wheelPx,
        wheelScroll,
        wheelZoomFactor,
    } from './grid_nav'

// Auto-scroll constants
const AUTO_SCROLL_THRESHOLD = 32; // pixels from edge to trigger scroll
const AUTO_SCROLL_SPEED = 30; // pixels per scroll tick
const AUTO_SCROLL_INTERVAL = 50; // ms between scroll ticks

// Auto-scroll state
let dragScrollInterval: number | null = null;
let lastDragMouseEvent: MouseEvent | null = null;
let isScrolling = false;
let isDragging = false; // True while user is drag-selecting

    // ========================================================================
    // Props
    // ========================================================================

    interface Props {
        /** OffscreenCanvas id for this view in the shared worker */
        canvasId?: number
        /** Currently selected data */
        selectedData?: SelectedData
        /**
         * 0-based index of the displayed sheet (bindable). An index, not an
         * id — deleting a sheet before it shifts which sheet this points at.
         */
        activeSheet?: number
        /** Cell layouts for custom rendering */
        cellLayouts?: CellLayout[]
        /** Engine configuration */
        config?: Partial<EngineConfig>
        /** Show sheet tabs at bottom */
        showSheetTabs?: boolean
        /** Show scrollbars */
        showScrollbars?: boolean
        /**
         * Callback when selection changes. `pointing`: a cell clicked while a
         * formula is being edited, a reference for the formula; the
         * selection itself stays where it was.
         */
        onSelectedDataChange?: (data: SelectedData, pointing?: boolean) => void
        /** Callback when active sheet changes */
        onActiveSheetChange?: (sheet: number) => void
        /** Callback when grid updates */
        onGridChange?: (grid: Grid | null) => void
        /** Callback when sheets list changes */
        onSheetsChange?: (sheets: readonly SheetInfo[]) => void
        /**
         * The user opened the context menu (right-clicked a cell or a
         * row/column header). The engine renders no menu itself — the host
         * uses this to render its own menu at `(x, y)` (viewport coords).
         */
        onContextMenu?: (context: ContextMenuContext, x: number, y: number) => void
        /**
         * Callback when user wants to start editing a cell. `mode` is Excel's:
         * `enter` when typing began the edit, `edit` for F2 / double-click.
         */
        onStartEdit?: (
            row: number,
            col: number,
            initialText: string,
            mode: 'enter' | 'edit'
        ) => void
        /** Callback when an invalid formula is entered */
        onInvalidFormula?: () => void
        /** Callback for the Save shortcut (Ctrl/⌘+S) — host decides how to persist. */
        onSave?: () => void
        /** Callback for the Find shortcut (Ctrl/⌘+F) — host opens its find UI. */
        onFind?: () => void
        /** Ctrl/⌘+click on a link cell (`Grid.hyperlinks`) — host follows it. */
        onFollowHyperlink?: (row: number, col: number) => void
        /** Ctrl/⌘+K on the active cell — host opens its insert/edit link UI. */
        onInsertHyperlink?: (row: number, col: number) => void
        /**
         * A shortcut whose action is the host's (HOST_SHORTCUTS: save, format
         * dialog, AutoSum, convert to block, hide/unhide, new sheet, comment,
         * number formats). `selectedData` is the selection it applies to.
         * Without this callback those keys fall through to the browser.
         */
        onShortcutIntent?: (id: HostShortcutId, selectedData: SelectedData) => void
        /** A copy, cut or paste the user should hear about; see the type. */
        onClipboard?: (info: ClipboardEventInfo) => void
        /**
         * The user asked to zoom (Ctrl/⌘ + wheel, trackpad pinch, or a zoom
         * shortcut). Zoom is engine-global, so the view only reports the
         * requested factor and the point to hold still; the Engine clamps it
         * and re-renders every view (see Engine.setZoom).
         */
        onZoomRequest?: (factor: number, origin?: ZoomOrigin) => void
        /** Ctrl/⌘+Arrow found no data/block boundary ahead — host may show a hint. */
        onNoDataBoundary?: (direction: 'up' | 'down' | 'left' | 'right') => void
        /** External data service (when used via Engine.mount()) */
        dataService?: DataService | null
        /** Getter for whether a formula is being edited (prevents canvas from taking focus) */
        getIsEditingFormula?: () => boolean
    }

    let {
        canvasId = 0,
        selectedData = $bindable({ source: 'none' }),
        activeSheet = $bindable(0),
        cellLayouts = [],
        config = {},
        showSheetTabs = true,
        showScrollbars = true,
        onSelectedDataChange,
        onActiveSheetChange,
        onGridChange,
        onSheetsChange,
        onContextMenu,
        onStartEdit,
        onInvalidFormula,
        onSave,
        onFind,
        onFollowHyperlink,
        onInsertHyperlink,
        onShortcutIntent,
        onClipboard,
        onZoomRequest,
        onNoDataBoundary,
        dataService: externalDataService = null,
        getIsEditingFormula,
    }: Props = $props()

    // ========================================================================
    // Configuration (merge with defaults)
    // ========================================================================

    // Defaults come from the shared table, not a local copy — a second copy
    // silently drifts as new options (zoom limits, gesture toggles, ...) land.
    const cfg = $derived({ ...DEFAULT_ENGINE_CONFIG, ...config })
    const LeftTop = $derived({ width: cfg.leftTopWidth, height: cfg.leftTopHeight })

    const CANVAS_ID = simpleUuid()

    // ========================================================================
    // State
    // ========================================================================

    let grid: Grid | null = $state(null)
    let sheets: readonly SheetInfo[] = $state([])
    let internalDataService: DataService | null = $state(null)
    // Sheets whose row/col header strip is stale because a SetColWidth /
    // SetRowHeight transaction targeted them while they weren't active.
    // Cleared as we render() that sheet (either immediately if it's the
    // active one, or when the user switches to it).
    const dirtyHeaderSheets = new Set<number>()
    // Per-sheet anchor memory. Switching to a sheet restores the anchor we
    // were at last time on that sheet; otherwise the new render reuses the
    // PREVIOUS sheet's anchor and paints one flash-frame at a viewport that
    // doesn't exist on the new sheet (the "wrong-page" flicker).
    const sheetAnchors = new Map<number, { x: number; y: number }>()
    // Use external data service if provided, otherwise use internal one
    let dataService: DataService | null = $derived(externalDataService ?? internalDataService)

    // Charts anchored on the active sheet. Refetched when the sheet changes or
    // a transaction bumps `chartRefreshTick`; positioned reactively off `grid`.
    let charts: readonly ChartInfo[] = $state([])
    let chartRefreshTick = $state(0)
    // 1 CSS px = 9525 EMU at 96 DPI; chart anchor offsets are in EMU.
    const EMU_PER_PX = 9525
    $effect(() => {
        // Track deps explicitly so the fetch re-runs on sheet switch / edits.
        const svc = dataService
        const sheet = activeSheet
        void chartRefreshTick
        if (!svc) {
            charts = []
            return
        }
        svc
            .getWorkbook()
            .getCharts({ sheetIdx: sheet })
            .then((r) => {
                if (!isErrorMessage(r)) charts = r
            })
            .catch(() => {})
    })
    // Row heights or column widths changed: anything placed by them moves.
    let sizeRefreshTick = $state(0)
    // Where each chart's corner cells start, in workbook units. Read only while
    // lines are frozen: a chart can then show in two panes at once, and both
    // parts have to agree on its size, which the laid-out lines alone cannot
    // tell once some of the lines under it are scrolled past.
    let chartCells: Map<string, {x0: number; y0: number; x1: number; y1: number}> =
        $state.raw(new Map())
    const isFrozen = $derived.by(() => grid?.freeze !== undefined)
    $effect(() => {
        void sizeRefreshTick
        const list = charts
        const sheetIdx = activeSheet
        const workbook = dataService?.getWorkbook()
        if (!isFrozen || !workbook) return
        let stale = false
        const at = (row: number, col: number) =>
            workbook.getCellPosition({sheetIdx, row, col})
        Promise.all(
            list.map(async (c) => {
                const from = await at(c.fromRow, c.fromCol)
                const to = await at(c.toRow, c.toCol)
                if (isErrorMessage(from) || isErrorMessage(to)) return null
                return [
                    c.chartId,
                    {x0: from.x, y0: from.y, x1: to.x, y1: to.y},
                ] as const
            }),
        )
            .then((cells) => {
                if (!stale) chartCells = new Map(cells.filter((c) => c !== null))
            })
            .catch(() => {})
        return () => {
            stale = true
        }
    })
    // Positioned chart boxes, in canvas-data space (grid-relative) or, while
    // lines are frozen, in document px: `chartPanes` says what to subtract. The
    // layer container adds the LeftTop header offset. Recomputes on
    // scroll/resize because it reads `grid`.
    const chartBoxes = $derived.by(() => {
        const g = grid
        if (!g) return []
        return charts.flatMap((c) => {
            const cells = chartCells.get(c.chartId)
            if (g.freeze && !cells) return []
            // Anchors are positioned unclamped: a chart scrolled past the top
            // must slide away with its cells, not flatten against the edge.
            const colX = (col: number, doc?: number) =>
                g.freeze && doc !== undefined
                    ? widthToPx(doc)
                    : xForColStartUnclamped(col, g)
            const rowY = (row: number, doc?: number) =>
                g.freeze && doc !== undefined
                    ? ptToPx(doc)
                    : yForRowStartUnclamped(row, g)
            const x0 = colX(c.fromCol, cells?.x0) + c.fromColOff / EMU_PER_PX
            const y0 = rowY(c.fromRow, cells?.y0) + c.fromRowOff / EMU_PER_PX
            // A size-anchored chart (`oneCellAnchor`) repeats its `from` cell
            // as `to` and carries the frame size in `extCx`/`extCy` instead —
            // deriving the box from the corners would give it zero size.
            const sized = c.extCx != null && c.extCy != null
            const x1 = sized
                ? x0 + c.extCx! / EMU_PER_PX
                : colX(c.toCol, cells?.x1) + c.toColOff / EMU_PER_PX
            const y1 = sized
                ? y0 + c.extCy! / EMU_PER_PX
                : rowY(c.toRow, cells?.y1) + c.toRowOff / EMU_PER_PX
            return [{
                id: c.chartId,
                left: x0,
                top: y0,
                width: Math.max(0, x1 - x0),
                height: Math.max(0, y1 - y0),
                chartType: c.chartType,
                // A chart the core keeps verbatim (a chartEx kind, say) is
                // drawn from what the core reduced it to, or — when the core
                // cannot draw it either — shown as a placeholder.
                preservedKind: c.preservedKind ?? null,
                option: c.preservedKind
                    ? c.ex
                        ? chartExToOption(c.ex)
                        : null
                    : mapChartToOption(chartInfoToModel(c)),
            }]
        })
    })

    interface ChartPane {
        key: string
        /** On the canvas. `null` reaches the canvas' far edge. */
        left: number
        top: number
        width: number | null
        height: number | null
        /** What `chartBoxes` positions are relative to, at the pane's corner. */
        originX: number
        originY: number
        /** The lines the pane shows. */
        grid: Grid
    }
    // The parts of the canvas that scroll apart, each clipping its own charts.
    const chartPanes = $derived.by((): ChartPane[] => {
        const g = grid
        if (!g) return []
        const f = g.freeze
        const whole = {left: 0, top: 0, width: null, height: null}
        if (!f) return [{key: 'main', ...whole, originX: 0, originY: 0, grid: g}]
        const cols: (Pick<ChartPane, 'left' | 'width' | 'originX'> &
            Pick<Grid, 'columns' | 'subOffsetX'> & {k: string})[] = [
            {k: 'r', left: f.width, width: null, originX: g.anchorX, columns: g.columns.slice(f.colCount), subOffsetX: g.subOffsetX},
        ]
        if (f.colCount > 0)
            cols.push({k: 'l', left: 0, width: f.width, originX: f.startX, columns: g.columns.slice(0, f.colCount), subOffsetX: 0})
        const rows: (Pick<ChartPane, 'top' | 'height' | 'originY'> &
            Pick<Grid, 'rows' | 'subOffsetY'> & {k: string})[] = [
            {k: 'b', top: f.height, height: null, originY: g.anchorY, rows: g.rows.slice(f.rowCount), subOffsetY: g.subOffsetY},
        ]
        if (f.rowCount > 0)
            rows.push({k: 't', top: 0, height: f.height, originY: f.startY, rows: g.rows.slice(0, f.rowCount), subOffsetY: 0})
        return rows.flatMap((r) =>
            cols.map((c) => ({
                key: r.k + c.k,
                left: c.left,
                top: r.top,
                width: c.width,
                height: r.height,
                originX: c.originX,
                originY: r.originY,
                grid: {
                    ...g,
                    freeze: undefined,
                    rows: r.rows,
                    columns: c.columns,
                    subOffsetX: c.subOffsetX,
                    subOffsetY: r.subOffsetY,
                },
            })),
        )
    })
    function chartPaneStyle(p: ChartPane): string {
        const bar = showScrollbars ? cfg.scrollbarSize : 0
        const side = (px: number | null, header: number, start: number) =>
            px === null ? `calc(100% - ${header + start + bar}px)` : `${px}px`
        return `left: ${LeftTop.width + p.left}px; top: ${LeftTop.height + p.top}px; width: ${side(p.width, LeftTop.width, p.left)}; height: ${side(p.height, LeftTop.height, p.top)};`
    }
    /** A `chartBoxes` rectangle on the canvas: each side sits in the pane that
     *  shows it, so the frame of a chart across the split closes around it. */
    function chartRectOnCanvas(r: {left: number; top: number; width: number; height: number}) {
        const g = grid
        const f = g?.freeze
        if (!g || !f) return r
        const x = (v: number) =>
            f.colCount > 0 && v < f.minAnchorX ? v - f.startX : f.width + v - g.anchorX
        const y = (v: number) =>
            f.rowCount > 0 && v < f.minAnchorY ? v - f.startY : f.height + v - g.anchorY
        const left = x(r.left)
        const top = y(r.top)
        return {
            left,
            top,
            width: Math.max(0, x(r.left + r.width) - left),
            height: Math.max(0, y(r.top + r.height) - top),
        }
    }

    // The quick picker on a selected chart. Kept in step with the fuller,
    // labelled list in ChartSettings.svelte.
    const CHART_TYPES = [
        'col',
        'bar',
        'line',
        'area',
        'pie',
        'doughnut',
        'scatter',
        'radar',
        'bubble',
        'stock',
        'ofPie',
        'barOfPie',
        'surface',
        'surface3d',
        'col3d',
        'bar3d',
        'line3d',
        'area3d',
        'pie3d',
    ]

    // ---- Chart selection, move, resize, delete -------------------------
    let selectedChartId: string | null = $state(null)

    /**
     * The source ranges of the selected chart, as boxes on the pane that lays
     * out `g` — so selecting a chart outlines
     * the cells it plots, the way Excel does. Only ranges on the sheet being
     * shown can be drawn; one pointing at another sheet is listed in the
     * editor instead.
     */
    function chartSourceBoxes(g: Grid) {
        const chart = charts.find((c) => c.chartId === selectedChartId)
        if (!chart) return []
        const sheetName = sheets[activeSheet]?.name
        // The grid only knows the size of the rows and columns it has laid
        // out, so a range outside that window has no drawable position.
        const window = {
            firstRow: g.rows[0]?.idx ?? 0,
            lastRow: g.rows[g.rows.length - 1]?.idx ?? 0,
            firstCol: g.columns[0]?.idx ?? 0,
            lastCol: g.columns[g.columns.length - 1]?.idx ?? 0,
        }
        return chartSourceRanges(chart)
            .filter((src) => src.sheet === undefined || src.sheet === sheetName)
            .filter((src) => isRangeVisible(src.range, window))
            .map((src, i) => {
                const {startRow, startCol, endRow, endCol} = src.range
                // Unclamped like the chart boxes, so a range that is only
                // half in view keeps its real edges and is clipped by the
                // layer rather than drawing a false border at the viewport's
                // edge. A cell's far edge is the next one's near edge.
                const left = xForColStartUnclamped(startCol, g)
                const top = yForRowStartUnclamped(startRow, g)
                return {
                    key: `${src.kind}-${i}`,
                    kind: src.kind,
                    color: src.color,
                    left,
                    top,
                    width: Math.max(0, xForColStartUnclamped(endCol + 1, g) - left),
                    height: Math.max(0, yForRowStartUnclamped(endRow + 1, g) - top),
                }
            })
            .filter((b) => b.width > 0 && b.height > 0)
    }
    // The settings popover is opened per selection, from the gear button.
    let chartSettingsOpen = $state(false)
    const selectedChart = $derived(
        charts.find((c) => c.chartId === selectedChartId)
    )
    let chartDrag: {id: string; startX: number; startY: number; dx: number; dy: number} | null =
        $state(null)
    let chartResize:
        | {id: string; corner: string; startX: number; startY: number; dx: number; dy: number}
        | null = $state(null)

    // Inverse of xForColStart/yForRowStart: which cell + EMU offset a
    // canvas-data-space pixel falls in. Clamps to the last visible line.
    function pxToColAnchor(x: number, g: Grid): {col: number; colOff: number} {
        let acc = -g.subOffsetX
        for (const c of g.columns) {
            if (x < acc + c.width) {
                return {col: c.idx, colOff: Math.max(0, Math.round((x - acc) * EMU_PER_PX))}
            }
            acc += c.width
        }
        return {col: g.columns[g.columns.length - 1]?.idx ?? 0, colOff: 0}
    }
    function pxToRowAnchor(y: number, g: Grid): {row: number; rowOff: number} {
        let acc = -g.subOffsetY
        for (const r of g.rows) {
            if (y < acc + r.height) {
                return {row: r.idx, rowOff: Math.max(0, Math.round((y - acc) * EMU_PER_PX))}
            }
            acc += r.height
        }
        return {row: g.rows[g.rows.length - 1]?.idx ?? 0, rowOff: 0}
    }

    /**
     * The cell + EMU offset at a document px. Asks the engine instead of the
     * grid: under frozen lines a chart's corner may lie among lines that are
     * scrolled past, whose sizes the grid does not have.
     */
    async function docPxToAnchor(chartId: string, x: number, y: number) {
        const workbook = dataService!.getWorkbook()
        const sheetIdx = activeSheet
        const near = charts.find((c) => c.chartId === chartId)
        const find = async (
            px: number,
            hint: number,
            max: number,
            startOf: (i: number) => Promise<number>,
        ) => {
            const target = Math.max(0, px)
            // Gallop away from a line known to be close: positions far down
            // the sheet are costly to work out. `lo` starts at or before the
            // target, `hi` past it.
            let lo = hint
            let step = 8
            while (lo > 0 && (await startOf(lo)) > target) {
                lo = Math.max(0, lo - step)
                step *= 2
            }
            let hi = lo + 8
            step = 16
            while (hi < max && (await startOf(hi)) <= target) {
                lo = hi
                hi = Math.min(max, hi + step)
                step *= 2
            }
            while (hi - lo > 1) {
                const mid = (lo + hi) >> 1
                if ((await startOf(mid)) <= target) lo = mid
                else hi = mid
            }
            const off = target - (await startOf(lo))
            return {idx: lo, off: Math.max(0, Math.round(off * EMU_PER_PX))}
        }
        const at = async (row: number, col: number) => {
            const p = await workbook.getCellPosition({sheetIdx, row, col})
            return isErrorMessage(p) ? {x: 0, y: 0} : p
        }
        const col = await find(x, near?.fromCol ?? 0, 16_384, async (i) =>
            widthToPx((await at(0, i)).x),
        )
        const row = await find(y, near?.fromRow ?? 0, 1_048_576, async (i) =>
            ptToPx((await at(i, 0)).y),
        )
        return {col: col.idx, colOff: col.off, row: row.idx, rowOff: row.off}
    }

    // Synchronous pointer→cell hit-test, exposed on the mounted component so a
    // host can resolve a viewport point to a cell WITHOUT a worker round-trip
    // (see Session.hitTestCell / Engine.hitTestCell). Mirrors onMouseDown's
    // mapping: clientX/Y → canvas-relative → match() against the current grid +
    // scroll anchors. Returns null when the point is outside the data canvas.
    export function hitTestCell(
        clientX: number,
        clientY: number,
    ): {row: number; col: number} | null {
        if (!grid || !canvasEl) return null
        const rect = canvasEl.getBoundingClientRect()
        if (
            clientX < rect.left ||
            clientX > rect.right ||
            clientY < rect.top ||
            clientY > rect.bottom
        )
            return null
        const matched = match(
            clientX - rect.left,
            clientY - rect.top,
            anchorX,
            anchorY,
            grid,
        )
        if (!matched) return null
        return {
            row: matched.coordinate.startRow,
            col: matched.coordinate.startCol,
        }
    }

    // Apply an in-progress move/resize delta to a box's rect. Used both for
    // live display and to compute the final rect on drop.
    function chartRectOf(
        box: {left: number; top: number; width: number; height: number},
        drag: {dx: number; dy: number} | null,
        resize: {corner: string; dx: number; dy: number} | null
    ) {
        let {left, top, width, height} = box
        if (drag) {
            left += drag.dx
            top += drag.dy
        }
        if (resize) {
            const {corner, dx, dy} = resize
            if (corner.includes('e')) width += dx
            if (corner.includes('s')) height += dy
            if (corner.includes('w')) {
                left += dx
                width -= dx
            }
            if (corner.includes('n')) {
                top += dy
                height -= dy
            }
        }
        return {left, top, width: Math.max(40, width), height: Math.max(40, height)}
    }

    function displayChartRect(box: {
        id: string
        left: number
        top: number
        width: number
        height: number
    }) {
        return chartRectOf(
            box,
            chartDrag?.id === box.id ? chartDrag : null,
            chartResize?.id === box.id ? chartResize : null
        )
    }

    function onChartMouseDown(e: MouseEvent, id: string) {
        const win = hostWindow(e.target)
        e.stopPropagation()
        e.preventDefault()
        if (selectedChartId !== id) chartSettingsOpen = false
        selectedChartId = id
        chartDrag = {id, startX: e.clientX, startY: e.clientY, dx: 0, dy: 0}
        const move = (ev: MouseEvent) => {
            if (!chartDrag) return
            chartDrag = {...chartDrag, dx: ev.clientX - chartDrag.startX, dy: ev.clientY - chartDrag.startY}
        }
        const up = () => {
            win.removeEventListener('mousemove', move)
            win.removeEventListener('mouseup', up)
            const drag = chartDrag
            chartDrag = null
            const box = chartBoxes.find((b) => b.id === id)
            if (box && drag && (drag.dx !== 0 || drag.dy !== 0)) {
                commitChartRect(id, chartRectOf(box, drag, null))
            }
        }
        win.addEventListener('mousemove', move)
        win.addEventListener('mouseup', up)
    }

    function onChartResizeMouseDown(e: MouseEvent, id: string, corner: string) {
        const win = hostWindow(e.target)
        e.stopPropagation()
        e.preventDefault()
        selectedChartId = id
        chartResize = {id, corner, startX: e.clientX, startY: e.clientY, dx: 0, dy: 0}
        const move = (ev: MouseEvent) => {
            if (!chartResize) return
            chartResize = {
                ...chartResize,
                dx: ev.clientX - chartResize.startX,
                dy: ev.clientY - chartResize.startY,
            }
        }
        const up = () => {
            win.removeEventListener('mousemove', move)
            win.removeEventListener('mouseup', up)
            const rz = chartResize
            chartResize = null
            const box = chartBoxes.find((b) => b.id === id)
            if (box && rz && (rz.dx !== 0 || rz.dy !== 0)) {
                commitChartRect(id, chartRectOf(box, null, rz))
            }
        }
        win.addEventListener('mousemove', move)
        win.addEventListener('mouseup', up)
    }

    // Move and resize both reduce to "the chart now occupies this rect" → a
    // MoveChart (from = top-left anchor, to = bottom-right anchor). Local state
    // is updated optimistically so the chart stays put through the transaction
    // round-trip (the px→anchor conversion is the inverse of the layout math).
    async function commitChartRect(
        id: string,
        rect: {left: number; top: number; width: number; height: number}
    ) {
        if (!grid || !dataService) return
        const cornerAt = async (x: number, y: number) =>
            grid?.freeze
                ? docPxToAnchor(id, x, y)
                : {...pxToColAnchor(x, grid!), ...pxToRowAnchor(y, grid!)}
        const from = await cornerAt(rect.left, rect.top)
        const to = await cornerAt(rect.left + rect.width, rect.top + rect.height)
        charts = charts.map((c) =>
            c.chartId === id
                ? {
                      ...c,
                      fromCol: from.col,
                      fromColOff: from.colOff,
                      fromRow: from.row,
                      fromRowOff: from.rowOff,
                      toCol: to.col,
                      toColOff: to.colOff,
                      toRow: to.row,
                      toRowOff: to.rowOff,
                      // MoveChart always states two corners, so a formerly
                      // size-anchored chart is now cell-anchored.
                      extCx: undefined,
                      extCy: undefined,
                  }
                : c
        )
        dataService.handleTransaction({
            payloads: [
                {
                    type: 'moveChart',
                    value: {
                        sheetIdx: activeSheet,
                        chartId: id,
                        fromCol: from.col,
                        fromColOff: from.colOff,
                        fromRow: from.row,
                        fromRowOff: from.rowOff,
                        toCol: to.col,
                        toColOff: to.colOff,
                        toRow: to.row,
                        toRowOff: to.rowOff,
                    },
                },
            ],
            undoable: true,
            temp: false,
        })
    }

    function deleteSelectedChart() {
        const id = selectedChartId
        if (!id || !dataService) return
        selectedChartId = null
        charts = charts.filter((c) => c.chartId !== id)
        dataService.handleTransaction({
            payloads: [{type: 'deleteChart', value: {sheetIdx: activeSheet, chartId: id}}],
            undoable: true,
            temp: false,
        })
    }

    // Reconfigure an existing chart. UpdateChart changes no cell values, so
    // await the transaction then refetch (like insertChart).
    export async function updateChart(
        id: string,
        opts: Omit<UpdateChart, 'sheetIdx' | 'chartId'>
    ) {
        if (!dataService) return
        await dataService.handleTransaction({
            payloads: [
                {
                    type: 'updateChart',
                    value: {...opts, sheetIdx: activeSheet, chartId: id},
                },
            ],
            undoable: true,
            temp: false,
        })
        chartRefreshTick++
    }

    // The chartEx counterpart of updateChart: a different payload, because
    // the core patches a chartEx part rather than regenerating it.
    export async function updateChartEx(
        id: string,
        opts: Omit<UpdateChartEx, 'sheetIdx' | 'chartId'>
    ) {
        if (!dataService) return
        await dataService.handleTransaction({
            payloads: [
                {
                    type: 'updateChartEx',
                    value: {...opts, sheetIdx: activeSheet, chartId: id},
                },
            ],
            undoable: true,
            temp: false,
        })
        chartRefreshTick++
    }

    // Delete/Backspace removes the selected chart (only while one is selected).
    $effect(() => {
        if (!selectedChartId) return
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Delete' || e.key === 'Backspace') {
                e.preventDefault()
                deleteSelectedChart()
            }
        }
        const win = hostWindow(canvasEl)
        win.addEventListener('keydown', onKey)
        return () => win.removeEventListener('keydown', onKey)
    })
    let canvasEl: HTMLCanvasElement | null = $state(null)
    let offscreenCanvas: OffscreenCanvas | null = null
    let anchorX = $state(0)
    let anchorY = $state(0)
    // Latest *requested* anchor. wheel/keyboard handlers chain deltas off
    // this instead of `anchorX/Y` (which only update when render resolves);
    // otherwise rapid input during in-flight renders loses or reverses
    // deltas.
    let pendingAnchorX = 0
    let pendingAnchorY = 0
    // Monotonic render ticket. Each render()/renderWithAnchor() takes the next
    // value; only the latest in-flight render may reconcile pendingAnchor on
    // resolve. Without this, an older (slower) render resolving after a newer
    // wheel already advanced pendingAnchor would clobber it, and the next
    // wheel would chain off a stale base — an occasional reverse jump, most
    // visible over heavy block-dense renders.
    let renderSeq = 0

    // Scrollbar state
    let documentHeight = $state(0)
    let documentWidth = $state(0)
    let visibleHeight = $state(0)
    let visibleWidth = $state(0)
    let scrollbarRendering = $state(false)

    // Selection state
    let selector: { x: number; y: number; width: number; height: number } | null = $state(null)
    // Fill-handle (autofill) state. `fillPreview` is the dashed rectangle
    // shown while dragging the handle; `fillSrc` remembers the source range
    // the drag started from.
    let fillPreview: { x: number; y: number; width: number; height: number } | null = $state(null)
    let fillSrc: { startRow: number; startCol: number; endRow: number; endCol: number } | null = null
    let fillDst: { startRow: number; startCol: number; endRow: number; endCol: number } | null = null
    let isFilling = false
    // Tooltip shown next to the cursor while dragging the fill handle,
    // displaying the value that lands in the cell at the drag edge.
    let fillTooltip: { x: number; y: number; text: string } | null = $state(null)
    // Memo of the last target range we requested a prediction for, so we
    // only hit the worker when the drag crosses into a new cell. A token
    // guards against stale async responses arriving out of order.
    let fillTipDstKey = ''
    let fillTipToken = 0
    let selectedRowRange: [number, number] | undefined = $state(undefined)
    let selectedColumnRange: [number, number] | undefined = $state(undefined)
    let startCell: { coordinate: { startRow: number; startCol: number; endRow: number; endCol: number } } | undefined
    let endCell: { coordinate: { startRow: number; startCol: number; endRow: number; endCol: number } } | undefined

    // Double-click detection
    let lastClickTime = 0
    let lastClickRow = -1
    let lastClickCol = -1

    // Cleanup references
    let resizeObserver: ResizeObserver | null = null
    let worker: Worker | null = null
    let prevDpr = 1
    // The window this view lives in (a pop-out, or the host page). Set once
    // the canvas is bound; see hostWindow.
    let dprWin: typeof window = window
    // Track if we created the worker internally (need to clean up) vs using external data service
    let ownsWorker = false
    // Disposers for callbacks registered on the (possibly shared) data
    // service. Called on unmount so a torn-down view stops being notified.
    let subscriptions: Array<() => void> = []

    // ========================================================================
    // Lifecycle
    // ========================================================================

    onMount(() => {
        initializeAsync()
        return cleanup
    })

    // ========================================================================
    // Keyboard focus
    // ========================================================================
    //
    // The selection is drawn blue only while typing would land in this view;
    // otherwise grey. "In this view" is the canvas, or an element inside the
    // host's mount target marked `data-grid-input` — the host's in-cell
    // editor, where typing is typing into the grid. Anything else there (a
    // find bar, an overlay's text field) takes typing elsewhere. A window
    // that has lost focus (another app, another pop-out) counts as unfocused.

    let rootEl: HTMLDivElement | null = $state(null)
    let viewFocused = $state(false)

    /** The host's mount target: our root's parent. */
    function focusScope(): HTMLElement | null {
        return rootEl?.parentElement ?? rootEl
    }

    $effect(() => {
        const scope = focusScope()
        if (!scope) return
        const win = hostWindow(scope)
        const doc = scope.ownerDocument
        const read = () => {
            const active = doc.activeElement
            viewFocused =
                doc.hasFocus() &&
                !!active &&
                (active === canvasEl ||
                    active === keySinkEl ||
                    (scope.contains(active) &&
                        !!active.closest('[data-grid-input]')))
        }
        // Focus moving between two elements fires focusout then focusin, with
        // the body active in between; reading on the next frame skips that
        // and avoids a grey flash.
        let frame = 0
        const schedule = () => {
            win.cancelAnimationFrame(frame)
            frame = win.requestAnimationFrame(read)
        }
        read()
        doc.addEventListener('focusin', schedule, true)
        doc.addEventListener('focusout', schedule, true)
        win.addEventListener('focus', schedule)
        win.addEventListener('blur', schedule)
        return () => {
            win.cancelAnimationFrame(frame)
            doc.removeEventListener('focusin', schedule, true)
            doc.removeEventListener('focusout', schedule, true)
            win.removeEventListener('focus', schedule)
            win.removeEventListener('blur', schedule)
        }
    })

    /**
     * Give this view's key sink the keyboard, so the selection the user sees is
     * where their typing goes. Declines while a formula is being edited
     * (clicking cells points into it). `bySelecting` is focus taken because
     * the selection moved: that also yields to an element marked
     * `data-keeps-focus` — a find bar that moves the selection as the user
     * types in it — which an explicit request (closing that bar) does not.
     */
    export function focusGrid(bySelecting = false) {
        if (!canvasEl) return
        if (getIsEditingFormula?.()) return
        const active = canvasEl.ownerDocument.activeElement
        if (
            bySelecting &&
            active &&
            active !== canvasEl &&
            active !== keySinkEl &&
            active.closest('[data-keeps-focus]')
        )
            return
        focusKeySink()
    }

    async function initializeAsync() {
        dprWin = hostWindow(canvasEl) as typeof window
        // If external data service is provided, use it; otherwise create our own
        if (externalDataService) {
            // Using external data service from Engine - just initialize canvas
            if (canvasEl) {
                setCanvasSize()

                // Transfer control to offscreen
                if ('transferControlToOffscreen' in canvasEl) {
                    offscreenCanvas = canvasEl.transferControlToOffscreen()
                    await externalDataService.initOffscreen(offscreenCanvas, canvasId, dprWin.devicePixelRatio)
                    await render("init-external")
                }
            }

            // Register callbacks for external data service
            subscriptions.push(externalDataService.registerCellUpdatedCallback(async () => {
                // KNOWN HAZARD — deleting/replacing the displayed sheet.
                // This clamp is the only place a removed active sheet is
                // handled, and it usually reads a STALE list: DataService
                // refreshes its sheet cache asynchronously on the sheet
                // event (a getAllSheetInfo round trip), while this cell
                // event is delivered before that reply lands. So when the
                // active (last) sheet is deleted, render() below asks the
                // worker for the deleted sheet's id, gets an error back and
                // silently keeps the old pixels and grid; the clamp only
                // catches up on the NEXT cell event. Deleting a sheet left
                // of the active one silently shifts the view to its
                // neighbour (activeSheet is an index). The sheet-updated
                // callback below does not clamp or re-render at all.
                // Hosts must switch the view to a surviving sheet
                // (Session/Engine.setCurrentSheetIndex) BEFORE a
                // transaction that deletes or replaces the displayed sheet.
                const sheetList = externalDataService!.getCacheAllSheetInfo()
                sheets = sheetList
                onSheetsChange?.(sheetList)
                if (activeSheet > sheetList.length - 1) {
                    activeSheet = sheetList.length - 1
                    onActiveSheetChange?.(activeSheet)
                }
                await render("cellUpdated-external")
                updateDocumentDimensions()
                chartRefreshTick++
            }))

            subscriptions.push(externalDataService.registerSheetUpdatedCallback(() => {
                const sheetList = externalDataService!.getCacheAllSheetInfo()
                sheets = sheetList
                onSheetsChange?.(sheetList)
            }))

            subscriptions.push(externalDataService.registerHeaderUpdatedCallback(
                (sheetIdxes) => onHeaderUpdated(sheetIdxes),
            ))

            // Load initial sheets list
            externalDataService.getWorkbook().getAllSheetInfo().then(v => {
                if (!isErrorMessage(v)) {
                    sheets = v
                    onSheetsChange?.(v)
                }
            })
        } else {
            // Create our own worker and data service
            ownsWorker = true
            worker = new MyWorker()
            internalDataService = new DataService(worker)

            // Initialize canvas
            if (canvasEl) {
                setCanvasSize()

                // Transfer control to offscreen
                if ('transferControlToOffscreen' in canvasEl) {
                    offscreenCanvas = canvasEl.transferControlToOffscreen()
                    await internalDataService.initOffscreen(offscreenCanvas, canvasId, dprWin.devicePixelRatio)
                    await render("init-internal")
                }
            }

            // Register callbacks
            internalDataService.registerCellUpdatedCallback(async () => {
                // Same stale-cache clamp hazard as the external branch.
                const sheetList = internalDataService!.getCacheAllSheetInfo()
                sheets = sheetList
                onSheetsChange?.(sheetList)
                if (activeSheet > sheetList.length - 1) {
                    activeSheet = sheetList.length - 1
                    onActiveSheetChange?.(activeSheet)
                }
                await render("cellUpdated-internal")
                updateDocumentDimensions()
                chartRefreshTick++
            })

            // Also register sheet update callback
            internalDataService.registerSheetUpdatedCallback(() => {
                const sheetList = internalDataService!.getCacheAllSheetInfo()
                sheets = sheetList
                onSheetsChange?.(sheetList)
            })

            internalDataService.registerHeaderUpdatedCallback(
                (sheetIdxes) => onHeaderUpdated(sheetIdxes),
            )

            // Load initial sheets list
            internalDataService.getWorkbook().getAllSheetInfo().then(v => {
                if (!isErrorMessage(v)) {
                    sheets = v
                    onSheetsChange?.(v)
                }
            })
        }

        // Observe canvas size changes
        // A ResizeObserver from another realm never fires for this element,
        // so take the constructor from the canvas's own window.
        resizeObserver = new dprWin.ResizeObserver(() => handleResize())
        if (canvasEl) {
            resizeObserver.observe(canvasEl)
        }

        // Watch for DPR changes (zoom, moving to different display)
        prevDpr = dprWin.devicePixelRatio || 1
        dprWin.addEventListener('resize', handleDprChange)

        // Safari / WKWebView (the desktop app's webview) report a trackpad
        // pinch as non-standard gesture events rather than the ctrlKey wheel
        // every other engine sends, so pinch-to-zoom needs this second path.
        if (canvasEl) {
            canvasEl.addEventListener('gesturestart', onGestureStart)
            canvasEl.addEventListener('gesturechange', onGestureChange)
            canvasEl.addEventListener('gestureend', preventGestureDefault)
        }
    }

    function cleanup() {
        resizeObserver?.disconnect()
        // Unregister callbacks so a shared (external) data service stops
        // notifying this torn-down view. (Internal services are gc'd with
        // their terminated worker, but disposing is harmless.)
        subscriptions.forEach((dispose) => dispose())
        subscriptions = []
        if (ownsWorker && worker) {
            // We created the worker internally — terminating it releases
            // everything, including its canvas.
            worker.terminate()
        } else if (externalDataService) {
            // Shared worker: release just this view's canvas so the
            // worker's canvas map doesn't leak across mount/unmount.
            externalDataService.disposeOffscreen(canvasId)
        }
        dprWin.removeEventListener('resize', handleDprChange)
        if (canvasEl) {
            canvasEl.removeEventListener('gesturestart', onGestureStart)
            canvasEl.removeEventListener('gesturechange', onGestureChange)
            canvasEl.removeEventListener('gestureend', preventGestureDefault)
        }
    }

    // ========================================================================
    // Canvas Setup
    // ========================================================================

    function handleDprChange() {
        const currentDpr = dprWin.devicePixelRatio || 1
        if (Math.abs(currentDpr - prevDpr) > 1e-6) {
            prevDpr = currentDpr
            handleResize()
        }
    }

    function setCanvasSize() {
        if (!canvasEl) return null
        const size = canvasEl.getBoundingClientRect()
        canvasEl.width = size.width * (dprWin.devicePixelRatio || 1)
        canvasEl.height = size.height * (dprWin.devicePixelRatio || 1)
        visibleHeight = size.height
        visibleWidth = size.width
        return size
    }

    // The worker repaints the canvas at the new size and lays out a new set of
    // rows and columns; that layout has to be taken like any render's. The
    // headers, selection and hit-testing all read `grid`, so dropping it left
    // an enlarged view painting cells the headers stopped short of.
    async function handleResize() {
        if (!canvasEl || !dataService) return
        const rect = canvasEl.getBoundingClientRect()
        const dpr = dprWin.devicePixelRatio || 1
        visibleHeight = rect.height
        visibleWidth = rect.width
        const seq = ++renderSeq
        const g = await dataService.resize(rect.width, rect.height, dpr, canvasId)
        if (isErrorMessage(g)) return
        // A render or resize issued since this one owns the layout now.
        if (seq !== renderSeq) return
        grid = g
        anchorX = g.anchorX
        anchorY = g.anchorY
        reconcilePending(g)
        onGridChange?.(grid)
    }

    async function updateDocumentDimensions() {
        if (!dataService) return
        const dimension = await dataService.getSheetDimension(activeSheet)
        if (!isErrorMessage(dimension)) {
            // Rust returns height in pt and width in Excel column-width
            // units. Convert to pixels so they share the same space as
            // anchorY / anchorX / visibleHeight / visibleWidth (all px).
            // The scrollbar component needs all three in the same unit.
            documentHeight = ptToPx(dimension.height)
            documentWidth = widthToPx(dimension.width)
        }
    }

    // ========================================================================
    // Rendering
    // ========================================================================

    // Set window.__LS_RENDER_LOG__ = true in the console to trace which
    // call paths fire render with which anchor — flicker bugs usually
    // come from two near-simultaneous renders with diverging anchors.
    function logRender(tag: string, sheetId: number, ax: number, ay: number) {
        if (typeof window !== 'undefined' && (window as unknown as {__LS_RENDER_LOG__?: boolean}).__LS_RENDER_LOG__) {
            // eslint-disable-next-line no-console
            console.log(`[render:${tag}] sheet=${sheetId} anchor=(${ax.toFixed(1)},${ay.toFixed(1)})`)
        }
    }

    /**
     * Take the anchor a render resolved as the base for the next scroll.
     *
     * On an axis with frozen lines the view moves by whole lines, so the
     * resolved anchor is behind the requested one. Keep the request there: a
     * trackpad scrolls a few px at a time, and dropping what did not reach the
     * next line yet would leave it unable to move at all.
     */
    function reconcilePending(g: Grid) {
        const f = g.freeze
        pendingAnchorX =
            f && f.minAnchorX > 0
                ? Math.max(pendingAnchorX, f.minAnchorX)
                : g.anchorX
        pendingAnchorY =
            f && f.minAnchorY > 0
                ? Math.max(pendingAnchorY, f.minAnchorY)
                : g.anchorY
    }

    /** The least the view can be scrolled to: past the frozen lines, if any. */
    const minAnchorX = $derived.by(() => grid?.freeze?.minAnchorX ?? 0)
    const minAnchorY = $derived.by(() => grid?.freeze?.minAnchorY ?? 0)

    async function render(tag = 'render') {
        if (!dataService) return
        const sheetId = dataService.getSheetIdByIdx(activeSheet)
        // Use pendingAnchorX/Y, not anchorX/Y. anchorX/Y only updates
        // when the PREVIOUS render resolves, so a data-change-triggered
        // render() that fires while a scroll's renderWithAnchor() is
        // still in flight would otherwise use the pre-scroll anchor and
        // paint a one-frame "scroll snapback" before the proper anchor
        // lands.
        const ax = pendingAnchorX
        const ay = pendingAnchorY
        const seq = ++renderSeq
        logRender(tag, sheetId, ax, ay)
        const g = await dataService.render(sheetId, ax, ay, canvasId)
        if (isErrorMessage(g)) return
        grid = g
        anchorX = g.anchorX
        anchorY = g.anchorY
        // Only reconcile pending if no newer render has superseded this one
        // (see renderSeq).
        if (seq === renderSeq) reconcilePending(g)
        onGridChange?.(grid)
        // The just-rendered sheet is now in sync — drop it from the
        // pending-header-refresh set if it was queued there.
        dirtyHeaderSheets.delete(activeSheet)
    }

    // Engine signal: the listed sheets had row-height / column-width
    // changes. If the active sheet is among them, refresh its layout now.
    // For the rest, queue them up — the next switch into one will render()
    // it and clear the entry.
    function onHeaderUpdated(sheetIdxes: readonly number[]) {
        for (const idx of sheetIdxes) {
            if (idx === activeSheet) {
                sizeRefreshTick++
                render("headerUpdated")
            } else {
                dirtyHeaderSheets.add(idx)
            }
        }
    }

    async function renderWithAnchor(newAnchorX: number, newAnchorY: number, tag = 'renderWithAnchor') {
        if (!dataService) return
        pendingAnchorX = newAnchorX
        pendingAnchorY = newAnchorY
        const seq = ++renderSeq
        const sheetId = dataService.getSheetIdByIdx(activeSheet)
        logRender(tag, sheetId, newAnchorX, newAnchorY)
        const g = await dataService.render(sheetId, newAnchorX, newAnchorY, canvasId)
        if (isErrorMessage(g)) return
        grid = g
        anchorX = g.anchorX
        anchorY = g.anchorY
        // Reconcile pending to the RESOLVED anchor, not the requested
        // one. `newAnchorX/Y` is often a rough estimate (e.g. scrollToCell
        // computes `row * rowHeightEstimate`); the engine snaps it to a
        // real row/col boundary and returns the actual anchor in
        // g.anchorX/Y. onWheel chains off pendingAnchorX/Y, so leaving
        // them at the estimate makes the first scroll after a jump snap
        // back toward the pre-resolved position. Matches render()'s
        // reconciliation.
        //
        // Only the latest in-flight render may reconcile — otherwise an
        // older render resolving after a newer wheel clobbers pendingAnchor
        // and the next wheel reverses (see renderSeq).
        if (seq === renderSeq) reconcilePending(g)
        onGridChange?.(grid)
    }

    // Re-render after a global zoom change. `ratio` is newZoom/oldZoom; scaling
    // the current px anchor by it keeps the same workbook position in view
    // instead of jumping. `origin` is a viewport point to hold still (the
    // pointer of a wheel/pinch zoom): the sheet coordinate under it is
    // `anchor + offset`, so after scaling it stays under the pointer when the
    // anchor becomes `ratio * (anchor + offset) - offset`. An origin outside
    // this view's canvas (another view saw the gesture) falls back to
    // offset 0 — i.e. the top-left cell stays put.
    //
    // The worker must already hold the new zoom (the Engine sets it before
    // calling this), so this render lays out at the new scale. Exposed on the
    // mounted component (see Session.applyZoom).
    export function applyZoom(ratio: number, origin?: ZoomOrigin): Promise<void> {
        let offsetX = 0
        let offsetY = 0
        if (origin && canvasEl) {
            const rect = canvasEl.getBoundingClientRect()
            const x = origin.clientX - rect.left
            const y = origin.clientY - rect.top
            if (x >= 0 && x <= rect.width && y >= 0 && y <= rect.height) {
                offsetX = x
                offsetY = y
            }
        }
        // Document extent is in px, so it changes with the zoom — refresh it or
        // the scrollbars keep the old scale's range.
        updateDocumentDimensions()
        return renderWithAnchor(
            Math.max(0, (anchorX + offsetX) * ratio - offsetX),
            Math.max(0, (anchorY + offsetY) * ratio - offsetY),
            'applyZoom'
        )
    }

    // ========================================================================
    // Selection
    // ========================================================================

    // Track previous selectedData to detect external changes
    let prevSelectedData: SelectedData | null = null

    // Use $effect for reactive updates in Svelte 5
    $effect(() => {
        updateSelector(selectedData, grid)
    })

    // Jump to selection when selectedData changes from external source
    $effect(() => {
        if (!dataService || !grid) return

        // Skip auto-jump while user is drag-selecting (they control the scroll)
        if (isDragging) return

        // Check if this is a new selection (not from internal mouse/keyboard)
        const sel = selectedData.data
        if (!sel || sel.ty !== 'cellRange') return

        // Compare with previous to detect external changes
        const prevSel = prevSelectedData?.data
        if (prevSel && prevSel.ty === 'cellRange') {
            const same = prevSel.d.startRow === sel.d.startRow &&
                        prevSel.d.startCol === sel.d.startCol &&
                        prevSel.d.endRow === sel.d.endRow &&
                        prevSel.d.endCol === sel.d.endCol
            if (same) return
        }
        prevSelectedData = selectedData

        // Scroll it in if it is off screen. Untracked: the visibility check
        // reads the scroll position, which must not re-run this effect.
        const { startRow, startCol } = sel.d
        untrack(() => scrollToCell(startRow, startCol))
    })

    async function scrollToCell(row: number, col: number) {
        if (!dataService) return
        // Once a grid is drawn, ask what is ON SCREEN: the rendered grid runs
        // past the viewport, so "inside grid.rows" is not "visible" — a cell
        // a few rows above the view read as visible and never scrolled in.
        if (grid && canvasEl) {
            await ensureCellVisible(row, col, {v: 'top', h: 'left'})
            return
        }

        // Estimate position - we need to calculate based on row/col
        // For now, use a simple approach: render at approximate position
        const rowHeightEstimate = 20  // Default row height in pixels
        const colWidthEstimate = 60   // Default col width in pixels

        // Only retarget the axis that's actually out of view. Recomputing
        // both axes unconditionally would drag the user's existing scroll
        // on the OTHER axis (e.g. a vertical-only jump-to-selection would
        // also reset anchorX to `col*colW - vw/4`, which the user reads
        // as "horizontal scroll drifts every time I tap a cell").
        const firstCol = grid?.columns[0]?.idx ?? 0
        const lastCol = grid?.columns[grid.columns.length - 1]?.idx ?? firstCol
        const firstRow = grid?.rows[0]?.idx ?? 0
        const lastRow = grid?.rows[grid.rows.length - 1]?.idx ?? firstRow

        const needsX = col < firstCol || col > lastCol
        const needsY = row < firstRow || row > lastRow

        const newAnchorX = needsX
            ? Math.max(0, col * colWidthEstimate - visibleWidth / 4)
            : pendingAnchorX
        const newAnchorY = needsY
            ? Math.max(0, row * rowHeightEstimate - visibleHeight / 4)
            : pendingAnchorY

        await renderWithAnchor(newAnchorX, newAnchorY)
    }

    function updateSelector(data: SelectedData, g: Grid | null) {
        if (!g) {
            selector = null
            return
        }

        const sel = data.data
        if (!sel) {
            selector = null
            return
        }

        const firstCol = g.columns[0]?.idx ?? 0
        const lastCol = g.columns[g.columns.length - 1]?.idx ?? firstCol
        const firstRow = g.rows[0]?.idx ?? 0
        const lastRow = g.rows[g.rows.length - 1]?.idx ?? firstRow

        if (sel.ty === 'cellRange') {
            const { startRow: row1, endRow: row2, startCol: col1, endCol: col2 } = sel.d
            const startCol = Math.min(col1, col2)
            const endCol = Math.max(col1, col2)
            const startRow = Math.min(row1, row2)
            const endRow = Math.max(row1, row2)

            const visStartCol = Math.max(startCol, firstCol)
            const visEndCol = Math.min(endCol, lastCol)
            const visStartRow = Math.max(startRow, firstRow)
            const visEndRow = Math.min(endRow, lastRow)

            if (
                !hasLineIn(g.columns, visStartCol, visEndCol) ||
                !hasLineIn(g.rows, visStartRow, visEndRow)
            ) {
                selector = null
                return
            }

            const startX = xForColStart(visStartCol, g)
            const endX = xForColEnd(visEndCol, g)
            const startY = yForRowStart(visStartRow, g)
            const endY = yForRowEnd(visEndRow, g)

            selector = {
                x: LeftTop.width + startX - 1,
                y: LeftTop.height + startY - 1,
                width: Math.max(0, endX - startX),
                height: Math.max(0, endY - startY),
            }
        } else if (sel.ty === 'line') {
            // Whole-row / whole-column selection. The box spans the selected
            // lines along one axis and the full visible grid along the other,
            // clamped to what's currently rendered (null if scrolled away).
            if (sel.d.type === 'row') {
                const visStartRow = Math.max(sel.d.start, firstRow)
                const visEndRow = Math.min(sel.d.end, lastRow)
                if (!hasLineIn(g.rows, visStartRow, visEndRow)) {
                    selector = null
                    return
                }
                const startY = yForRowStart(visStartRow, g)
                const endY = yForRowEnd(visEndRow, g)
                const startX = xForColStart(firstCol, g)
                const endX = xForColEnd(lastCol, g)
                selector = {
                    x: LeftTop.width + startX - 1,
                    y: LeftTop.height + startY - 1,
                    width: Math.max(0, endX - startX),
                    height: Math.max(0, endY - startY),
                }
            } else {
                const visStartCol = Math.max(sel.d.start, firstCol)
                const visEndCol = Math.min(sel.d.end, lastCol)
                if (!hasLineIn(g.columns, visStartCol, visEndCol)) {
                    selector = null
                    return
                }
                const startX = xForColStart(visStartCol, g)
                const endX = xForColEnd(visEndCol, g)
                const startY = yForRowStart(firstRow, g)
                const endY = yForRowEnd(lastRow, g)
                selector = {
                    x: LeftTop.width + startX - 1,
                    y: LeftTop.height + startY - 1,
                    width: Math.max(0, endX - startX),
                    height: Math.max(0, endY - startY),
                }
            }
        } else {
            selector = null
        }
    }

    // Pixel rectangle (canvas-relative, including the LeftTop header
    // offset) for a cell range, clamped to the visible grid. Returns null
    // when the range is fully scrolled out of view. Used for the fill
    // preview overlay.
    function pixelRectForRange(
        sr: number,
        sc: number,
        er: number,
        ec: number,
        g: Grid
    ): { x: number; y: number; width: number; height: number } | null {
        const firstCol = g.columns[0]?.idx ?? 0
        const lastCol = g.columns[g.columns.length - 1]?.idx ?? firstCol
        const firstRow = g.rows[0]?.idx ?? 0
        const lastRow = g.rows[g.rows.length - 1]?.idx ?? firstRow
        const vsc = Math.max(sc, firstCol)
        const vec = Math.min(ec, lastCol)
        const vsr = Math.max(sr, firstRow)
        const ver = Math.min(er, lastRow)
        if (!hasLineIn(g.columns, vsc, vec) || !hasLineIn(g.rows, vsr, ver))
            return null
        const startX = xForColStart(vsc, g)
        const endX = xForColEnd(vec, g)
        const startY = yForRowStart(vsr, g)
        const endY = yForRowEnd(ver, g)
        return {
            x: LeftTop.width + startX - 1,
            y: LeftTop.height + startY - 1,
            width: Math.max(0, endX - startX),
            height: Math.max(0, endY - startY),
        }
    }

    $effect(() => {
        const rows = getSelectedRows(selectedData)
        if (rows.length > 0) {
            selectedRowRange = [Math.min(rows[0], rows[1]), Math.max(rows[0], rows[1])]
        } else {
            selectedRowRange = undefined
        }
        const cols = getSelectedColumns(selectedData)
        if (cols.length > 0) {
            selectedColumnRange = [Math.min(cols[0], cols[1]), Math.max(cols[0], cols[1])]
        } else {
            selectedColumnRange = undefined
        }
    })

    // ========================================================================
    // Event Handlers
    // ========================================================================

    // Whether the cell under a canvas-relative point is a link. The grid lists
    // the visible links, so this needs no worker round-trip.
    function linkCellAt(
        x: number,
        y: number,
    ): {row: number; col: number} | null {
        if (!grid?.hyperlinks?.length) return null
        const matched = match(x, y, anchorX, anchorY, grid)
        if (!matched) return null
        const {startRow: row, startCol: col} = matched.coordinate
        return grid.hyperlinks.some((h) => h.row === row && h.col === col)
            ? {row, col}
            : null
    }

    // A pointer over a link says it can be followed (Ctrl/⌘+click); a plain
    // click still selects the cell, so editing a linked cell stays easy.
    let overLink = $state(false)
    function onCanvasMouseMove(e: MouseEvent) {
        if (!canvasEl || isDragging) {
            overLink = false
            return
        }
        const rect = canvasEl.getBoundingClientRect()
        overLink = !!linkCellAt(e.clientX - rect.left, e.clientY - rect.top)
    }

    async function onMouseDown(e: MouseEvent) {
        const win = hostWindow(e.target)
        e.stopPropagation()
        e.preventDefault()

        // Clicking the grid deselects any selected chart.
        selectedChartId = null
        chartSettingsOpen = false

        if (e.button !== 0) return // Only left click
        if (!grid || !canvasEl) return

        // Don't steal focus from formula editor
        const isEditingFormula = getIsEditingFormula?.() ?? false
        if (!isEditingFormula) {
            focusKeySink()
        }

        const rect = canvasEl.getBoundingClientRect()
        const matchedCell = match(
            e.clientX - rect.left,
            e.clientY - rect.top,
            anchorX,
            anchorY,
            grid
        )

        if (!matchedCell) return

        const { startRow: row, startCol: col } = matchedCell.coordinate

        if ((e.ctrlKey || e.metaKey) && onFollowHyperlink) {
            const link = linkCellAt(e.clientX - rect.left, e.clientY - rect.top)
            if (link) {
                onFollowHyperlink(link.row, link.col)
                return
            }
        }

        // Double-click detection
        const now = Date.now()
        const isDoubleClick = (now - lastClickTime < 300) &&
                              (lastClickRow === row) &&
                              (lastClickCol === col)
        lastClickTime = now
        lastClickRow = row
        lastClickCol = col

        // While a formula is being edited a second click on a cell still
        // only points (Excel). Opening that cell for editing left two edits
        // open: Enter went to the new one, and the formula's kept the grid
        // from taking the keyboard back.
        if (isDoubleClick && !isEditingFormula && onStartEdit && dataService) {
            // Double-click to start editing with current content
            const sheetIdx = activeSheet
            const cellInfo = await dataService.getCellInfo(sheetIdx, row, col)
            let initialText = ''
            if (cellInfo && !isErrorMessage(cellInfo)) {
                if (cellInfo.getFormula() !== '') {
                    initialText = '=' + cellInfo.getFormula()
                } else {
                    initialText = cellInfo.getText()
                }
            }
            onStartEdit(row, col, initialText, 'edit')
            return
        }

        // Shift+click extends the current selection from its anchor instead of
        // starting a new one (Excel / Sheets). No drag is started: the user is
        // adjusting an existing range, not sweeping a new one.
        if (!isEditingFormula && e.shiftKey && extensionCorners()) {
            const corners = extensionCorners()!
            applyExtendedSelection(corners.anchor, {row, col})
            return
        }

        startCell = matchedCell
        endCell = undefined
        isDragging = true

        // While a formula is being edited the click points: the range goes to
        // the editor as a reference and the selection stays on the edited
        // cell, as in Excel. Moving it left a selector behind on a cell whose
        // reference was then deleted.
        const select = (
            d: SelectedData,
            anchor: {row: number; col: number},
            focus: {row: number; col: number}
        ) => {
            if (!isEditingFormula) {
                selectedData = d
                selAnchor = anchor
                selFocus = focus
            }
            onSelectedDataChange?.(d, isEditingFormula)
        }

        // `match()` expands a click inside a merged cell to the whole merge
        // span (coordinate.endRow/endCol > start). Select the full span so the
        // selector border covers the merged cell, not just its top-left anchor.
        const {
            startRow: mRow,
            endRow: mEndRow,
            startCol: mCol,
            endCol: mEndCol,
        } = matchedCell.coordinate
        const data = buildSelectedDataFromCellRange(
            mRow,
            mCol,
            mEndRow,
            mEndCol,
            'none'
        )
        // The click seeds both extension corners; a drag below moves the focus.
        select(data, {row: mRow, col: mCol}, {row: mRow, col: mCol})

        const stopAutoScroll = () => {
            if (dragScrollInterval) {
                win.clearInterval(dragScrollInterval);
                dragScrollInterval = null;
            }
        };

        // Which way the drag scrolls, per axis: -1, 0 or 1. Read on every
        // tick, so moving from one edge to another changes direction.
        let scrollX = 0;
        let scrollY = 0;

        const startAutoScroll = () => {
            if (dragScrollInterval) return; // Already scrolling

            // On the host window: a pop-out's drag must not stall when the
            // main window is hidden and its timers are throttled.
            dragScrollInterval = win.setInterval(async () => {
                if (!canvasEl || !grid || !startCell || isScrolling) return;

                isScrolling = true;
                try {
                    // Off the requested anchor: with frozen lines a tick may
                    // be too short to reach the next line by itself.
                    const fromX = pendingAnchorX;
                    const fromY = pendingAnchorY;
                    let newAnchorX = fromX;
                    let newAnchorY = fromY;

                    if (scrollY > 0) {
                        newAnchorY = fromY + AUTO_SCROLL_SPEED;
                    } else if (scrollY < 0) {
                        newAnchorY = Math.max(minAnchorY, fromY - AUTO_SCROLL_SPEED);
                    }

                    if (scrollX > 0) {
                        newAnchorX = fromX + AUTO_SCROLL_SPEED;
                    } else if (scrollX < 0) {
                        newAnchorX = Math.max(minAnchorX, fromX - AUTO_SCROLL_SPEED);
                    }

                    if (newAnchorX !== fromX || newAnchorY !== fromY) {
                        // Wait for render to complete - after this, grid and anchorX/Y are in sync
                        await renderWithAnchor(newAnchorX, newAnchorY);

                        // Update selection with the now-consistent state
                        if (lastDragMouseEvent && grid && canvasEl && startCell) {
                            const r = canvasEl.getBoundingClientRect();
                            const cell = match(
                                lastDragMouseEvent.clientX - r.left,
                                lastDragMouseEvent.clientY - r.top,
                                anchorX,
                                anchorY,
                                grid
                            );
                            if (cell) {
                                endCell = cell;
                                const { startRow: sr, startCol: sc } = startCell.coordinate;
                                const { endRow: er, endCol: ec } = endCell.coordinate;
                                const d = buildSelectedDataFromCellRange(sr, sc, er, ec, 'none');
                                select(d, {row: sr, col: sc}, {row: er, col: ec});
                            }
                        }
                    }
                } finally {
                    isScrolling = false;
                }
            }, AUTO_SCROLL_INTERVAL);
        };

        const handleMouseMove = (mme: MouseEvent) => {
            if (!grid || !canvasEl) return;
            lastDragMouseEvent = mme;

            const r = canvasEl.getBoundingClientRect();
            const relX = mme.clientX - r.left;
            const relY = mme.clientY - r.top;

            // Near an edge the drag scrolls, but only where there is room: at
            // the top of the sheet the top edge is just row 1, which a drag
            // used to be unable to select (likewise column A).
            // The near edge is where the scrolling part begins, and counts only
            // for a drag that started there: one among the frozen lines is
            // sweeping those.
            const { startRow: r0, startCol: c0 } = startCell!.coordinate;
            const f = grid.freeze;
            const inFrozenRows = !!f && f.rowCount > 0 && r0 <= grid.rows[f.rowCount - 1].idx;
            const inFrozenCols = !!f && f.colCount > 0 && c0 <= grid.columns[f.colCount - 1].idx;
            const nearTop = (f?.height ?? 0) + AUTO_SCROLL_THRESHOLD;
            const nearLeft = (f?.width ?? 0) + AUTO_SCROLL_THRESHOLD;
            scrollY = 0;
            scrollX = 0;
            if (relY > r.height - AUTO_SCROLL_THRESHOLD) {
                scrollY = 1;
            } else if (relY < nearTop && anchorY > minAnchorY && !inFrozenRows) {
                scrollY = -1;
            }
            if (relX > r.width - AUTO_SCROLL_THRESHOLD) {
                scrollX = 1;
            } else if (relX < nearLeft && anchorX > minAnchorX && !inFrozenCols) {
                scrollX = -1;
            }
            if (scrollX !== 0 || scrollY !== 0) startAutoScroll();
            else stopAutoScroll();

            // The selection follows the pointer, edge or not; a scroll tick
            // extends it further once the view has moved.
            const cell = match(relX, relY, anchorX, anchorY, grid);
            if (!cell || !startCell) return;
            endCell = cell;
            const { startRow: sr, startCol: sc } = startCell.coordinate;
            const { endRow: er, endCol: ec } = endCell.coordinate;
            const d = buildSelectedDataFromCellRange(sr, sc, er, ec, 'none');
            select(d, {row: sr, col: sc}, {row: er, col: ec});
        };

        const handleMouseUp = () => {
            stopAutoScroll();
            isDragging = false;
            lastDragMouseEvent = null;
            win.removeEventListener('mousemove', handleMouseMove);
            win.removeEventListener('mouseup', handleMouseUp);
        };

        win.addEventListener('mousemove', handleMouseMove);
        win.addEventListener('mouseup', handleMouseUp);
    }

    // ------------------------------------------------------------------
    // Fill handle (autofill)
    // ------------------------------------------------------------------
    // Dragging the small square at the selection's bottom-right corner
    // extends the source range along one axis. The engine (Rust) decides
    // what each target cell receives (formula shift / arithmetic series /
    // value copy); we only supply geometry and commit one transaction.

    function normalizeRange(r: {
        startRow: number
        startCol: number
        endRow: number
        endCol: number
    }) {
        return {
            startRow: Math.min(r.startRow, r.endRow),
            endRow: Math.max(r.startRow, r.endRow),
            startCol: Math.min(r.startCol, r.endCol),
            endCol: Math.max(r.startCol, r.endCol),
        }
    }

    // Given the source block and the cell under the cursor, compute the
    // fill target range (along the dominant overflow axis). Returns null
    // when the cursor is still inside the source block.
    function computeFillDst(
        src: { startRow: number; startCol: number; endRow: number; endCol: number },
        pr: number,
        pc: number
    ): { startRow: number; startCol: number; endRow: number; endCol: number } | null {
        const downOver = Math.max(0, pr - src.endRow)
        const upOver = Math.max(0, src.startRow - pr)
        const rightOver = Math.max(0, pc - src.endCol)
        const leftOver = Math.max(0, src.startCol - pc)
        const vert = Math.max(downOver, upOver)
        const horiz = Math.max(rightOver, leftOver)
        if (vert === 0 && horiz === 0) return null
        if (vert >= horiz) {
            if (downOver >= upOver)
                return { startRow: src.endRow + 1, endRow: pr, startCol: src.startCol, endCol: src.endCol }
            return { startRow: pr, endRow: src.startRow - 1, startCol: src.startCol, endCol: src.endCol }
        }
        if (rightOver >= leftOver)
            return { startRow: src.startRow, endRow: src.endRow, startCol: src.endCol + 1, endCol: pc }
        return { startRow: src.startRow, endRow: src.endRow, startCol: pc, endCol: src.startCol - 1 }
    }

    // Ask the engine to predict the fill and surface the value of the cell
    // at the drag edge (the far corner along the fill axis) in the tooltip.
    // Async + token-guarded so a slow worker reply can't overwrite a newer
    // drag position.
    async function updateFillTooltip(
        src: { startRow: number; startCol: number; endRow: number; endCol: number },
        dst: { startRow: number; startCol: number; endRow: number; endCol: number },
        tipX: number,
        tipY: number
    ) {
        if (!dataService) return
        const token = ++fillTipToken
        const inputs = await dataService.predictFill(activeSheet, src, dst)
        // Stale (drag moved on or ended) — discard.
        if (token !== fillTipToken || !isFilling) return
        if (isErrorMessage(inputs) || inputs.length === 0) {
            fillTooltip = null
            return
        }
        // The "edge" cell: far row/col along whichever axis the fill grew.
        const vertical = dst.startCol === src.startCol && dst.endCol === src.endCol
        const edgeRow = vertical
            ? dst.startRow < src.startRow
                ? dst.startRow
                : dst.endRow
            : src.startRow
        const edgeCol = vertical
            ? src.startCol
            : dst.startCol < src.startCol
              ? dst.startCol
              : dst.endCol
        const edge =
            inputs.find((i) => i.row === edgeRow && i.col === edgeCol) ??
            inputs[inputs.length - 1]
        const text = edge.content
        if (text === '') {
            fillTooltip = null
            return
        }
        fillTooltip = { x: tipX, y: tipY, text }
    }

    function onFillHandleMouseDown(e: MouseEvent) {
        const win = hostWindow(e.target)
        e.stopPropagation()
        e.preventDefault()
        if (e.button !== 0 || !grid || !canvasEl) return

        const range = getSelectedCellRange(selectedData)
        if (!range) return
        fillSrc = normalizeRange(range)
        fillDst = null
        isFilling = true

        const handleMove = (mme: MouseEvent) => {
            if (!grid || !canvasEl || !fillSrc) return
            const r = canvasEl.getBoundingClientRect()
            const relX = mme.clientX - r.left
            const relY = mme.clientY - r.top
            const cell = match(relX, relY, anchorX, anchorY, grid)
            if (!cell) return
            const { startRow: pr, startCol: pc } = cell.coordinate
            const dst = computeFillDst(fillSrc, pr, pc)
            fillDst = dst
            if (!dst) {
                fillPreview = null
                fillTooltip = null
                fillTipDstKey = ''
                return
            }
            // Preview spans the union of source and target.
            const u = {
                startRow: Math.min(fillSrc.startRow, dst.startRow),
                startCol: Math.min(fillSrc.startCol, dst.startCol),
                endRow: Math.max(fillSrc.endRow, dst.endRow),
                endCol: Math.max(fillSrc.endCol, dst.endCol),
            }
            fillPreview = pixelRectForRange(u.startRow, u.startCol, u.endRow, u.endCol, grid)

            // Position the tooltip just below-right of the cursor.
            const tipX = LeftTop.width + relX + 14
            const tipY = LeftTop.height + relY + 18
            if (fillTooltip) {
                fillTooltip = { ...fillTooltip, x: tipX, y: tipY }
            }
            // Only re-query when the drag enters a new target range.
            const key = `${dst.startRow},${dst.startCol},${dst.endRow},${dst.endCol}`
            if (key !== fillTipDstKey) {
                fillTipDstKey = key
                updateFillTooltip(fillSrc, dst, tipX, tipY)
            }
        }

        const handleUp = async () => {
            win.removeEventListener('mousemove', handleMove)
            win.removeEventListener('mouseup', handleUp)
            isFilling = false
            fillPreview = null
            fillTooltip = null
            fillTipDstKey = ''
            fillTipToken++
            const src = fillSrc
            const dst = fillDst
            fillSrc = null
            fillDst = null
            if (!src || !dst || !dataService) return

            const result = await dataService.fill(activeSheet, src, dst)
            if (isErrorMessage(result)) {
                console.warn('fill failed:', result.msg)
                return
            }
            // Select the whole filled block (source + target).
            const u = buildSelectedDataFromCellRange(
                Math.min(src.startRow, dst.startRow),
                Math.min(src.startCol, dst.startCol),
                Math.max(src.endRow, dst.endRow),
                Math.max(src.endCol, dst.endCol),
                'none'
            )
            selectedData = u
            onSelectedDataChange?.(u)
        }

        win.addEventListener('mousemove', handleMove)
        win.addEventListener('mouseup', handleUp)
    }

    function handleCanvasContextMenu(e: MouseEvent) {
        e.preventDefault()
        e.stopPropagation()

        // Nothing to do if the host isn't listening for the menu trigger.
        if (!onContextMenu) return

        if (!grid || !canvasEl) return

        const rect = canvasEl.getBoundingClientRect()
        const matchedCell = match(
            e.clientX - rect.left,
            e.clientY - rect.top,
            anchorX,
            anchorY,
            grid
        )

        // If clicking on a cell that's not in current selection, select it first
        if (matchedCell) {
            const { startRow: row, startCol: col } = matchedCell.coordinate
            const currentRange = selectedData.data

            // Check if clicked cell is within current selection
            let inSelection = false
            if (currentRange?.ty === 'cellRange') {
                const { startRow, startCol, endRow, endCol } = currentRange.d
                const minRow = Math.min(startRow, endRow)
                const maxRow = Math.max(startRow, endRow)
                const minCol = Math.min(startCol, endCol)
                const maxCol = Math.max(startCol, endCol)
                inSelection = row >= minRow && row <= maxRow && col >= minCol && col <= maxCol
            }

            if (!inSelection) {
                // Select the clicked cell — expand to the full merge span so a
                // right-click on a merged cell selects the whole merge.
                const {
                    startRow: mRow,
                    endRow: mEndRow,
                    startCol: mCol,
                    endCol: mEndCol,
                } = matchedCell.coordinate
                const data = buildSelectedDataFromCellRange(
                    mRow,
                    mCol,
                    mEndRow,
                    mEndCol,
                    'none'
                )
                selectedData = data
                onSelectedDataChange?.(data)
            }

            onContextMenu(
                { selectedData, target: 'cell', row, col, event: e },
                e.clientX,
                e.clientY,
            )
        } else {
            onContextMenu(
                { selectedData, target: 'cell', event: e },
                e.clientX,
                e.clientY,
            )
        }
    }

    function onColumnContextMenu(col: number, e: MouseEvent) {
        if (!onContextMenu) return
        onContextMenu(
            { selectedData, target: 'column', col, event: e },
            e.clientX,
            e.clientY,
        )
    }

    function onRowContextMenu(row: number, e: MouseEvent) {
        if (!onContextMenu) return
        onContextMenu(
            { selectedData, target: 'row', row, event: e },
            e.clientX,
            e.clientY,
        )
    }

    // ========================================================================
    // Resize Handlers
    // ========================================================================

    function onResizeCol(colIdx: number, deltaPx: number) {
        if (!grid || !dataService) return
        const col = grid.columns.find((c) => c.idx === colIdx)
        if (!col) return
        const newWidthPx = Math.max(10, col.width + deltaPx) // Minimum 10px width
        const sheetIdx = activeSheet
        dataService.handleTransaction({
            payloads: [
                {
                    type: 'setColWidth',
                    value: { sheetIdx, col: colIdx, width: pxToWidth(newWidthPx) },
                },
            ],
            undoable: true,
            temp: false,
        })
    }

    // Double-clicking a header border fits that line to its content — or, as
    // in Excel, every selected whole line when the border belongs to one.
    function onAutoFitCol(colIdx: number) {
        if (!dataService) return
        const [from, to] = fitSpan(colIdx, selectedColumnRange)
        void dataService.autoFitCols(activeSheet, from, to)
    }

    function onAutoFitRow(rowIdx: number) {
        if (!dataService) return
        const [from, to] = fitSpan(rowIdx, selectedRowRange)
        void dataService.autoFitRows(activeSheet, from, to)
    }

    function fitSpan(idx: number, sel: [number, number] | undefined): [number, number] {
        return sel && sel[0] <= idx && idx <= sel[1] ? sel : [idx, idx]
    }

    // The header's unhide handle (and a double-click on a boundary where lines
    // are hidden): show the run `from..=to` again, as one undo step.
    function onUnhideLines(isRow: boolean, from: number, to: number) {
        if (!dataService) return
        const sheetIdx = activeSheet
        const payloads = []
        for (let i = from; i <= to; i++) {
            payloads.push({
                type: 'setVisible' as const,
                value: { isRow, sheetIdx, start: i, visible: true },
            })
        }
        dataService.handleTransaction({ payloads, undoable: true, temp: false })
    }

    function onResizeRow(rowIdx: number, deltaPx: number) {
        if (!grid || !dataService) return
        const row = grid.rows.find((r) => r.idx === rowIdx)
        if (!row) return
        const newHeightPx = Math.max(10, row.height + deltaPx) // Minimum 10px height
        const sheetIdx = activeSheet
        dataService.handleTransaction({
            payloads: [
                {
                    type: 'setRowHeight',
                    value: { sheetIdx, row: rowIdx, height: pxToPt(newHeightPx) },
                },
            ],
            undoable: true,
            temp: false,
        })
    }

    // WebKit's non-standard pinch events (see the listeners registered in
    // initializeAsync). Not in lib.dom, so the shape we use is declared
    // locally. `scale` is cumulative from gesturestart, hence the zoom
    // snapshot taken there.
    interface WebKitGestureEvent extends Event {
        scale: number
        clientX: number
        clientY: number
    }

    let gestureBaseZoom = 1

    /** True when this view handles the pinch itself (else WebKit page-zooms). */
    function pinchHandled(): boolean {
        return cfg.wheelZoom && !!onZoomRequest
    }

    function preventGestureDefault(e: Event) {
        if (pinchHandled()) e.preventDefault()
    }

    function onGestureStart(e: Event) {
        if (!pinchHandled()) return
        e.preventDefault()
        gestureBaseZoom = getRequestedZoomFactor()
    }

    function onGestureChange(e: Event) {
        if (!pinchHandled()) return
        e.preventDefault()
        const g = e as WebKitGestureEvent
        onZoomRequest?.(gestureBaseZoom * g.scale, {
            clientX: g.clientX,
            clientY: g.clientY,
        })
    }

    function onWheel(e: WheelEvent) {
        e.preventDefault()

        // Ctrl/⌘ + wheel zooms instead of scrolling. A trackpad pinch reaches
        // the page as exactly this (a wheel event with ctrlKey set), so the
        // one branch covers both gestures. preventDefault above is what stops
        // the browser's own page zoom from firing too. Without a zoom handler
        // (a standalone <Spreadsheet/>, no Engine) this falls through and the
        // gesture just scrolls, which beats doing nothing.
        if (cfg.wheelZoom && onZoomRequest && (e.ctrlKey || e.metaKey)) {
            if (e.deltaY === 0) return
            onZoomRequest(
                wheelZoomFactor(getRequestedZoomFactor(), e.deltaY, e.deltaMode),
                {clientX: e.clientX, clientY: e.clientY}
            )
            return
        }

        const {dx, dy} = wheelScroll(e)
        if (dx === 0 && dy === 0) return

        // Chain off pendingAnchorX/Y, not the rendered anchorX/Y — otherwise
        // wheel events arriving during an in-flight render compute from a
        // stale base and lose (or reverse) deltas.
        const newX = Math.max(minAnchorX, pendingAnchorX + dx)
        const newY = Math.max(minAnchorY, pendingAnchorY + dy)
        if (newX === pendingAnchorX && newY === pendingAnchorY) return

        renderWithAnchor(newX, newY)
    }

    // Every keyboard action is registered in ./shortcuts.ts and wired to a
    // handler here. `onKeyDown` is a pure dispatcher; the handlers below close
    // over component state to do the actual work. The only binding that can't
    // be a fixed key — "type any printable char to start editing" — stays as a
    // fallback at the bottom of onKeyDown.
    //
    // Paste is intentionally omitted: an absent entry leaves the key to the
    // browser, whose native paste event is the only way to read the clipboard
    // without asking the user (see onKeySinkPaste). The host-owned
    // shortcuts (HOST_SHORTCUTS, toggleFormulas among them: the host keeps
    // the View toggle in step) are added in `shortcutHandlers` below.
    const baseShortcutHandlers: ShortcutHandlers = {
        // Shift extends the selection from its anchor instead of moving it.
        moveUp: (e) => (e.shiftKey ? extendSelection('up') : moveSelection('up')),
        moveDown: (e) =>
            e.shiftKey ? extendSelection('down') : moveSelection('down'),
        moveLeft: (e) =>
            e.shiftKey ? extendSelection('left') : moveSelection('left'),
        moveRight: (e) =>
            e.shiftKey ? extendSelection('right') : moveSelection('right'),
        enter: (e) => moveSelection(e.shiftKey ? 'up' : 'down'),
        tab: (e) => moveSelection(e.shiftKey ? 'left' : 'right'),
        editCell: () => editCurrentCell(),
        clearCell: () => clearSelection(),
        copy: () => void copySelection(),
        cut: () => void copySelection(true),
        // Ctrl/⌘+Shift+Arrow extends to the boundary rather than jumping to it.
        jumpUp: (e) => jumpToBoundary('up', e.shiftKey),
        jumpDown: (e) => jumpToBoundary('down', e.shiftKey),
        jumpLeft: (e) => jumpToBoundary('left', e.shiftKey),
        jumpRight: (e) => jumpToBoundary('right', e.shiftKey),
        nextSheet: () => switchSheet(activeSheet + 1),
        prevSheet: () => switchSheet(activeSheet - 1),
        // Page / Home / End. Shift extends instead of moving, like the arrows.
        pageUp: (e) => pageMove('up', e.shiftKey),
        pageDown: (e) => pageMove('down', e.shiftKey),
        rowStart: (e) => jumpTo('rowStart', e.shiftKey),
        sheetStart: (e) => jumpTo('sheetStart', e.shiftKey),
        sheetEnd: (e) => jumpTo('sheetEnd', e.shiftKey),
        bold: () => toggleFontStyle('bold'),
        italic: () => toggleFontStyle('italic'),
        underline: () => toggleFontStyle('underline'),
        insertDate: () => insertDateTime('date'),
        insertTime: () => insertDateTime('time'),
        fillDown: () => fillFromSelection('down'),
        fillRight: () => fillFromSelection('right'),
        insertLines: () => insertOrDeleteLines('insert'),
        deleteLines: () => insertOrDeleteLines('delete'),
        selectAll: () => selectUsedRange(),
        selectRows: () => selectWholeLines('row'),
        selectColumns: () => selectWholeLines('col'),
        undo: () => dataService?.undo(),
        redo: () => dataService?.redo(),
        // Find is owned by the host UI (a React overlay). The grid only
        // forwards the intent; returning a handler makes dispatchShortcut
        // preventDefault, so the browser's native Ctrl+F is suppressed.
        find: () => onFind?.(),
        // Like Find: the dialog is the host's, the grid names the cell.
        insertHyperlink: () => {
            const range = getSelectedCellRange(selectedData)
            if (range) onInsertHyperlink?.(range.startRow, range.startCol)
        },
        // Zoom. Registering these also suppresses the browser's own page
        // zoom on Ctrl/⌘ +/-/0 while the grid has focus.
        zoomIn: () => requestZoomStep(cfg.zoomStep),
        zoomOut: () => requestZoomStep(1 / cfg.zoomStep),
        zoomReset: () => onZoomRequest?.(1),
    }

    // Drop the zoom bindings when the host turned zoom shortcuts off, so
    // Ctrl/⌘ +/-/0 falls through to the browser instead of being swallowed
    // (an unhandled shortcut is not preventDefault'd — see dispatchShortcut).
    //
    // The host-owned shortcuts are only registered when a host listens, for
    // the same reason: a handler means preventDefault.
    const shortcutHandlers: ShortcutHandlers = $derived.by(() => {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { zoomIn, zoomOut, zoomReset, ...rest } = baseShortcutHandlers
        const handlers: ShortcutHandlers = cfg.zoomShortcuts
            ? { ...baseShortcutHandlers }
            : rest
        if (onShortcutIntent) {
            const report = onShortcutIntent
            for (const id of HOST_SHORTCUTS)
                handlers[id] = () => report(id, selectedData)
        }
        // Persisting is the host's call (file export, server sync, ...). A
        // host that passes `onSave` gets it there; otherwise Ctrl/⌘+S is one
        // more intent, and with neither it falls through to the browser.
        if (onSave) {
            const save = onSave
            handlers.save = () => save()
        }
        return handlers
    })

    /** Multiply the current zoom by `step`, anchored at the canvas center. */
    function requestZoomStep(step: number) {
        if (!onZoomRequest) return
        const rect = canvasEl?.getBoundingClientRect()
        onZoomRequest(
            getRequestedZoomFactor() * step,
            rect
                ? {
                      clientX: rect.left + rect.width / 2,
                      clientY: rect.top + rect.height / 2,
                  }
                : undefined
        )
    }

    /**
     * Delete / Backspace: empty every selected cell, keeping its formatting,
     * as Google Sheets and Mac Excel do (Windows Excel's Backspace opens an
     * empty editor instead, which learners took for a broken key). One undo
     * step. Uses `cellClear`, not an empty `cellInput`, so dependents
     * recalculate. Whole rows/columns stop at the sheet's used area.
     */
    async function clearSelection() {
        if (!dataService) return
        let range = getSelectedCellRange(selectedData)
        if (!range) {
            const lines = getSelectedLines(selectedData)
            if (!lines) return
            const dim = await dataService.getSheetDimension(activeSheet)
            if (isErrorMessage(dim)) return
            range =
                lines.type === 'row'
                    ? { startRow: lines.start, endRow: Math.min(lines.end, dim.maxRow), startCol: 0, endCol: dim.maxCol }
                    : { startRow: 0, endRow: dim.maxRow, startCol: lines.start, endCol: Math.min(lines.end, dim.maxCol) }
        }
        const payloads: EditPayload[] = []
        for (let r = range.startRow; r <= range.endRow; r++) {
            for (let c = range.startCol; c <= range.endCol; c++) {
                payloads.push({
                    type: 'cellClear',
                    value: { sheetIdx: activeSheet, row: r, col: c },
                })
            }
        }
        if (payloads.length === 0) return
        const result = await dataService.handleTransaction({ payloads, undoable: true, temp: false })
        if (isErrorMessage(result)) console.warn('clear failed:', result.msg)
    }

    /**
     * Ctrl/⌘+B / I / U: toggle a font style over the current selection.
     * The toggle direction is decided from the anchor cell's current style, so
     * the whole selection follows the anchor (matching Excel/Sheets). A cell
     * range emits per-cell `cellStyleUpdate`; a whole row/col selection emits a
     * single `lineStyleUpdate` so styling a full line stays one payload.
     */
    async function toggleFontStyle(kind: 'bold' | 'italic' | 'underline') {
        if (!dataService) return

        const range = getSelectedCellRange(selectedData)
        const lines = range ? undefined : getSelectedLines(selectedData)
        if (!range && !lines) return

        // Anchor cell whose current style decides the toggle direction.
        const anchorRow = range ? range.startRow : lines!.type === 'row' ? lines!.start : 0
        const anchorCol = range ? range.startCol : lines!.type === 'col' ? lines!.start : 0
        const anchor = await dataService.getCellInfo(activeSheet, anchorRow, anchorCol)
        if (!anchor || isErrorMessage(anchor)) return
        const font = anchor.getStyle().font

        let ty: StyleUpdateType
        if (kind === 'bold') ty = { setFontBold: !font.bold }
        else if (kind === 'italic') ty = { setFontItalic: !font.italic }
        else {
            const on = !!font.underline && font.underline.val !== 'none'
            ty = { setFontUnderline: on ? 'none' : 'single' }
        }

        const payloads: EditPayload[] = []
        if (range) {
            for (let r = range.startRow; r <= range.endRow; r++) {
                for (let c = range.startCol; c <= range.endCol; c++) {
                    payloads.push({
                        type: 'cellStyleUpdate',
                        value: { sheetIdx: activeSheet, row: r, col: c, ty },
                    })
                }
            }
        } else {
            payloads.push({
                type: 'lineStyleUpdate',
                value: {
                    sheetIdx: activeSheet,
                    from: lines!.start,
                    to: lines!.end,
                    ty,
                    row: lines!.type === 'row',
                },
            })
        }
        await dataService.handleTransaction({ payloads, undoable: true, temp: false })
    }

    /**
     * Ctrl/⌘+; (date) and Ctrl/⌘+Shift+; (time): stamp the current date/time
     * into the active cell. Uses DATE()/TIME() with today's parts (the same
     * form the block date-picker writes), so the value is a real serial the
     * engine understands rather than a plain string.
     */
    async function insertDateTime(kind: 'date' | 'time') {
        if (!dataService) return
        const range = getSelectedCellRange(selectedData)
        if (!range) return
        const now = new Date()
        const content =
            kind === 'date'
                ? `=DATE(${now.getFullYear()}, ${now.getMonth() + 1}, ${now.getDate()})`
                : `=TIME(${now.getHours()}, ${now.getMinutes()}, ${now.getSeconds()})`
        const payloads: EditPayload[] = [
            {
                type: 'cellInput',
                value: {
                    sheetIdx: activeSheet,
                    row: range.startRow,
                    col: range.startCol,
                    content,
                },
            },
        ]
        await dataService.handleTransaction({ payloads, undoable: true, temp: false })
    }

    /**
     * Ctrl/⌘+Arrow: jump the selection to the next data/block boundary.
     * With `extend` (Ctrl/⌘+Shift+Arrow) the anchor stays put and the
     * selection grows out to the boundary instead.
     */
    async function jumpToBoundary(
        direction: 'up' | 'down' | 'left' | 'right',
        extend = false
    ) {
        if (!dataService) return
        const sel = getSelectedCellRange(selectedData)
        if (!sel) return
        // Search from the moving corner when extending, so a second
        // Ctrl+Shift+Arrow continues past the first boundary.
        const from = extend
            ? (extensionCorners()?.focus ?? {row: sel.startRow, col: sel.startCol})
            : {row: sel.startRow, col: sel.startCol}
        const target = await dataService.getWorkbook().getDataBoundary({
            sheetIdx: activeSheet,
            rowIdx: from.row,
            colIdx: from.col,
            direction,
        })
        // No boundary ahead — engine returns an ErrorMessage; leave the
        // selection put and let the host surface a hint.
        if (isErrorMessage(target)) {
            onNoDataBoundary?.(direction)
            return
        }
        if (extend) {
            const corners = extensionCorners()
            if (!corners) return
            applyExtendedSelection(corners.anchor, {row: target.y, col: target.x})
            await ensureCellVisible(target.y, target.x, alignFor(direction))
            return
        }
        selectSingleCell(target.y, target.x)
        await ensureCellVisible(target.y, target.x, alignFor(direction))
    }

    /**
     * Ctrl/⌘+D / Ctrl/⌘+R: fill the selection down / right. A multi-row (or
     * multi-column) selection fills from its own first line; a single line
     * pulls from the line just before it, matching Excel.
     *
     * This runs through the same predict-fill the fill handle uses, so
     * formulas get their relative references shifted properly. A single source
     * line repeats rather than extending a series (the core only infers a
     * numeric series from two or more source cells), which is exactly the
     * copy-down semantics Ctrl+D is expected to have.
     */
    /**
     * Ctrl/⌘+Shift+`+` inserts and Ctrl/⌘+`-` deletes, as in Excel.
     *
     * A row/column selection acts on exactly those lines; a cell selection acts
     * on the entire rows it spans (see `targetLines`). The selection itself is
     * left alone: it addresses line indices, so after an insert it covers the
     * new blank lines and after a delete the ones that shifted into their
     * place — which is what Excel does too.
     */
    async function insertOrDeleteLines(kind: 'insert' | 'delete') {
        if (!dataService) return
        const target = targetLines(
            getSelectedLines(selectedData),
            getSelectedCellRange(selectedData)
        )
        if (!target) return
        const payload = {
            type: linePayloadType(kind, target.axis),
            value: {
                sheetIdx: activeSheet,
                start: target.start,
                count: target.count,
            },
        } as EditPayload
        await dataService.handleTransaction({
            payloads: [payload],
            undoable: true,
            temp: false,
        })
    }

    /**
     * Ctrl/⌘+Space / Shift+Space: widen the selection to whole columns / rows.
     * A selection of the other axis's lines already covers every cell, so it
     * is left alone.
     */
    function selectWholeLines(axis: 'row' | 'col') {
        const range = getSelectedCellRange(selectedData)
        const lines = getSelectedLines(selectedData)
        let start: number
        let end: number
        if (range) {
            ;[start, end] =
                axis === 'row'
                    ? [range.startRow, range.endRow]
                    : [range.startCol, range.endCol]
        } else if (lines && lines.type === axis) {
            ;[start, end] = [lines.start, lines.end]
        } else return
        const d = buildSelectedDataFromLines(
            Math.min(start, end),
            Math.max(start, end),
            axis,
            'none'
        )
        selectedData = d
        onSelectedDataChange?.(d)
    }

    /**
     * Ctrl/⌘+A: select from A1 to the last used cell. There is no
     * whole-sheet selection to stand for Excel's, and the used range is what
     * a select-all is wanted for (copy it, format it).
     */
    async function selectUsedRange() {
        if (!dataService) return
        const dim = await dataService.getSheetDimension(activeSheet)
        if (isErrorMessage(dim)) return
        applyExtendedSelection(
            { row: 0, col: 0 },
            { row: Math.max(0, dim.maxRow), col: Math.max(0, dim.maxCol) }
        )
    }

    async function fillFromSelection(direction: 'down' | 'right') {
        if (!dataService) return
        const sel = getSelectedCellRange(selectedData)
        if (!sel) return
        const ranges = fillRanges(direction, sel)
        if (!ranges) return // a single line already at row/column 0

        const {src, dst} = ranges
        const result = await dataService.fill(activeSheet, src, dst)
        if (isErrorMessage(result)) console.warn('fill failed:', result.msg)
    }

    /** F2: open the editor pre-filled with the cell's current text/formula. */
    async function editCurrentCell() {
        if (!dataService || !onStartEdit) return
        const sel = getSelectedCellRange(selectedData)
        if (!sel) return
        const {startRow: row, startCol: col} = sel
        const cellInfo = await dataService.getCellInfo(activeSheet, row, col)
        let initialText = ''
        if (cellInfo && !isErrorMessage(cellInfo)) {
            initialText =
                cellInfo.getFormula() !== ''
                    ? '=' + cellInfo.getFormula()
                    : cellInfo.getText()
        }
        onStartEdit(row, col, initialText, 'edit')
    }

    // ========================================================================
    // Key sink: the element that holds the grid's keyboard focus
    // ========================================================================

    // The grid takes its keys through a hidden textarea at the selected cell,
    // not the canvas: an input method (Chinese, Japanese, …) only composes in
    // an editable element. On a focused canvas the first key of a pinyin
    // syllable arrived as a plain letter, opened the editor with it, and the
    // IME woke only for the keys after. Here the IME composes in the sink,
    // shown over the cell while it does, and the committed text opens the
    // editor. The canvas stays focusable and hands focus straight over.
    let keySinkEl: HTMLTextAreaElement | null = $state(null)
    let composing = $state(false)

    function focusKeySink() {
        ;(keySinkEl ?? canvasEl)?.focus({ preventScroll: true })
    }

    function onKeySinkKeyDown(e: KeyboardEvent) {
        // Keys that belong to an IME composition, including the one that
        // starts it (keyCode 229, which WebKit sends without isComposing).
        if (e.isComposing || e.keyCode === 229) return
        onKeyDown(e)
    }

    function onKeySinkCompositionEnd(e: CompositionEvent) {
        composing = false
        const text = e.data || keySinkEl?.value || ''
        if (keySinkEl) keySinkEl.value = ''
        if (!text || !onStartEdit) return
        const sel = getSelectedCellRange(selectedData)
        if (!sel) return
        onStartEdit(sel.startRow, sel.startCol, text, 'enter')
    }

    function onKeySinkInput() {
        // Text outside a composition is never typed here (printable keys
        // start the editor and are prevented); drop whatever slipped in.
        if (!composing && keySinkEl) keySinkEl.value = ''
    }

    // ========================================================================
    // Clipboard
    // ========================================================================

    let marked: MarkedRange | null = $state(null)
    $effect(() => {
        const clipboard = dataService?.clipboard
        if (!clipboard) return
        marked = clipboard.marked
        return clipboard.onMarkedChange(() => (marked = clipboard.marked))
    })
    const markedRect = $derived.by(() => {
        if (!marked || !grid || !dataService) return null
        if (dataService.getSheetIdByIdx(activeSheet) !== marked.sheetId)
            return null
        const { startRow, startCol, endRow, endCol } = marked.rect
        return pixelRectForRange(startRow, startCol, endRow, endCol, grid)
    })

    /** A copy still being read, which a quick paste has to wait for. */
    let copying: Promise<unknown> | null = null
    /** The paste event about to arrive is Ctrl/⌘+Shift+V's. */
    let pasteAsValues = false

    /**
     * Copy (or cut) the selection. Must be called straight from a key press or
     * a click: that is what lets it at the system clipboard.
     */
    export async function copySelection(cut = false) {
        if (!dataService || !canvasEl) return
        let problem: ClipboardProblem | undefined
        const content = dataService.clipboard
            .copy(activeSheet, $state.snapshot(selectedData) as SelectedData, cut)
            .then((r) => {
                if (typeof r !== 'string') return r
                problem = r
                return null
            })
        copying = content
        const written = await writeClipboard(
            hostWindow(canvasEl) as Window & typeof globalThis,
            content
        )
        if (copying === content) copying = null
        if (!written) problem = 'denied'
        if (problem) onClipboard?.({ action: cut ? 'cut' : 'copy', problem })
    }

    /**
     * Paste onto the selection outside a paste event, so the browser may ask
     * the user first. `valuesOnly` leaves formulas and formatting behind.
     */
    export async function pasteSelection(valuesOnly = false) {
        if (!canvasEl) return
        const held = await readClipboard(
            hostWindow(canvasEl) as Window & typeof globalThis
        )
        await paste(held, valuesOnly)
    }

    async function paste(held: ClipboardContent | null, valuesOnly: boolean) {
        if (!dataService) return
        if (copying) {
            // The clipboard was read before the copy reached it.
            await copying
            held = null
        }
        const outcome = await dataService.clipboard.paste(
            activeSheet,
            $state.snapshot(selectedData) as SelectedData,
            held,
            valuesOnly
        )
        const { rect } = outcome
        if (rect) {
            const { startRow, startCol, endRow, endCol } = rect
            if (startRow === endRow && startCol === endCol)
                selectSingleCell(startRow, startCol)
            else
                applyExtendedSelection(
                    { row: startRow, col: startCol },
                    { row: endRow, col: endCol }
                )
        }
        if (
            outcome.problem ||
            outcome.skippedComputed > 0 ||
            outcome.leftBehind > 0 ||
            outcome.rounded
        )
            onClipboard?.({ action: 'paste', ...outcome })
    }

    function onKeySinkPaste(e: ClipboardEvent) {
        e.preventDefault()
        e.stopPropagation()
        const valuesOnly = pasteAsValues
        pasteAsValues = false
        void paste(
            {
                html: e.clipboardData?.getData('text/html') ?? '',
                text: e.clipboardData?.getData('text/plain') ?? '',
            },
            valuesOnly
        )
    }

    /** Copy or Cut chosen from the browser's or the system's own menu. */
    function onKeySinkCopy(e: ClipboardEvent) {
        e.preventDefault()
        void copySelection(e.type === 'cut')
    }

    async function onKeyDown(e: KeyboardEvent) {
        if (e.key === 'Escape' && dataService?.clipboard.cancel()) {
            e.preventDefault()
            return
        }
        // Ctrl/⌘+Shift+V stays the browser's, for its paste event; where that
        // chord pastes nothing (Safari), read the clipboard ourselves.
        if (matchShortcut(e, cfg.keymap) === 'pasteSpecial') {
            pasteAsValues = true
            setTimeout(() => {
                if (!pasteAsValues) return
                pasteAsValues = false
                void pasteSelection(true)
            }, 150)
            return
        }
        // 1) Registered key bindings (navigation, edit, Ctrl/⌘ chords).
        if (dispatchShortcut(e, shortcutHandlers, cfg.keymap)) {
            e.preventDefault()
            e.stopPropagation()
            return
        }
        // 2) Unhandled modifier combos: leave them to the browser/host.
        if (e.metaKey || e.altKey || e.ctrlKey) return
        if (!grid || !dataService || !canvasEl) return
        // 3) Fallback: a printable character starts editing the selected cell.
        if (e.key.length === 1 && onStartEdit) {
            const sel = getSelectedCellRange(selectedData)
            if (!sel) return
            e.preventDefault()
            e.stopPropagation()
            onStartEdit(sel.startRow, sel.startCol, e.key, 'enter')
        }
    }

    // ========================================================================
    // Range extension (Shift+Arrow, Shift+click, Ctrl/⌘+Shift+Arrow)
    // ========================================================================

    // A selection is stored as a plain rect, which loses WHICH corner is
    // fixed. `selAnchor` is that fixed corner and `selFocus` the moving one: a
    // plain click or arrow sets both to the same cell, Shift moves only the
    // focus. Null when the current selection didn't come from cell navigation
    // (a row/column selection, or a host-driven setSelection), in which case
    // an extension seeds them from the range's corners.
    let selAnchor: {row: number; col: number} | null = null
    let selFocus: {row: number; col: number} | null = null

    /** The merged cell containing (r, c) in the current grid, or null. */
    function mergeAt(r: number, c: number) {
        return mergeAtIn(grid?.mergeCells, r, c)
    }

    /**
     * Collapse the selection onto one cell (expanded to its merge) and reseed
     * both extension corners there.
     */
    function selectSingleCell(row: number, col: number) {
        const m = mergeAt(row, col)
        const d = m
            ? buildSelectedDataFromCellRange(
                  m.startRow,
                  m.startCol,
                  m.endRow,
                  m.endCol,
                  'none'
              )
            : buildSelectedDataFromCellRange(row, col, row, col, 'none')
        selectedData = d
        onSelectedDataChange?.(d)
        selAnchor = {row, col}
        selFocus = {row, col}
    }

    /** Select anchor→focus (merge-aware) and remember the two corners. */
    function applyExtendedSelection(
        anchor: {row: number; col: number},
        focus: {row: number; col: number}
    ) {
        selAnchor = anchor
        selFocus = focus
        const rect = expandToMerges(
            rangeFromCorners(anchor, focus),
            grid?.mergeCells
        )
        const d = buildSelectedDataFromCellRange(
            rect.startRow,
            rect.startCol,
            rect.endRow,
            rect.endCol,
            'none'
        )
        selectedData = d
        onSelectedDataChange?.(d)
    }

    /**
     * The corners to extend from. Falls back to the current range's top-left /
     * bottom-right when the anchor/focus pair is unknown, so Shift still does
     * something sensible after a host-driven selection change.
     */
    function extensionCorners() {
        const sel = getSelectedCellRange(selectedData)
        if (!sel) return null
        const anchor = selAnchor ?? {
            row: Math.min(sel.startRow, sel.endRow),
            col: Math.min(sel.startCol, sel.endCol),
        }
        const focus = selFocus ?? {
            row: Math.max(sel.startRow, sel.endRow),
            col: Math.max(sel.startCol, sel.endCol),
        }
        return {anchor, focus}
    }

    /** Whether the laid-out line at `idx` is in full view: among the frozen
     *  ones, or in the scrolling range `start..=end`. */
    function isLineShown(
        idx: number,
        frozen: number | undefined,
        start: number,
        end: number,
    ): boolean {
        return idx >= 0 && (idx < (frozen ?? 0) || (idx >= start && idx <= end))
    }

    /** The anchor that parks a line starting at document px `y` / `x` against
     *  the far edge. Snapping to a line can only move the content back down or
     *  right, so with frozen lines one line more is scrolled. */
    function anchorForBottom(y: number, height: number): number {
        const f = grid?.freeze
        const row = f && f.minAnchorY > 0 ? grid!.rows[f.rowCount]?.height ?? 0 : 0
        return y - height + 50 + (f?.height ?? 0) + row
    }
    function anchorForRight(x: number, width: number): number {
        const f = grid?.freeze
        const col = f && f.minAnchorX > 0 ? grid!.columns[f.colCount]?.width ?? 0 : 0
        return x - width + 100 + (f?.width ?? 0) + col
    }

    /**
     * Scroll just enough to bring (row, col) into view, moving only the axis
     * that's actually out of view. `align` says which edge to park the cell
     * against on each axis — a move chases the cell toward the edge it's
     * heading for, while Ctrl+Home wants top AND left at once.
     */
    async function ensureCellVisible(
        row: number,
        col: number,
        align: {v: 'top' | 'bottom'; h: 'left' | 'right'}
    ) {
        if (!grid || !dataService || !canvasEl) return
        const size = canvasEl.getBoundingClientRect()
        const [rowStart, rowEnd] = findVisibleRowIdxRange(anchorY, size.height - 50, grid)
        const [colStart, colEnd] = findVisibleColIdxRange(anchorX, size.width, grid)
        // findIndex returns -1 for a cell outside the rendered window, which
        // correctly reads as "not visible".
        const rowIdx = grid.rows.findIndex((r) => r.idx === row)
        const colIdx = grid.columns.findIndex((c) => c.idx === col)
        const rowVisible = isLineShown(rowIdx, grid.freeze?.rowCount, rowStart, rowEnd)
        const colVisible = isLineShown(colIdx, grid.freeze?.colCount, colStart, colEnd)
        if (rowVisible && colVisible) return

        const pos = await dataService.getWorkbook().getCellPosition({
            sheetIdx: activeSheet,
            row,
            col,
        })
        if (isErrorMessage(pos)) return
        let newX = pendingAnchorX
        let newY = pendingAnchorY
        if (!rowVisible)
            newY =
                align.v === 'top' ? ptToPx(pos.y) : anchorForBottom(ptToPx(pos.y), size.height)
        if (!colVisible)
            newX =
                align.h === 'left' ? widthToPx(pos.x) : anchorForRight(widthToPx(pos.x), size.width)
        await renderWithAnchor(Math.max(0, newX), Math.max(0, newY))
    }

    /** Shift+Arrow: move the focus corner one cell, keeping the anchor put. */
    async function extendSelection(direction: 'up' | 'down' | 'left' | 'right') {
        if (!grid) return
        const corners = extensionCorners()
        if (!corners) return
        const next = stepFocus(direction, corners.focus, grid?.mergeCells)
        if (!next) return
        applyExtendedSelection(corners.anchor, next)
        await ensureCellVisible(next.row, next.col, alignFor(direction))
    }

    /** One screen, for a page move: how many rows fit right now, and their
     *  height together. */
    function pageSize(g: Grid, canvas: HTMLElement): {rows: number; px: number} {
        const {height} = canvas.getBoundingClientRect()
        const [first, last] = findVisibleRowIdxRange(anchorY, height - 50, g)
        const rows = g.rows.slice(first, Math.max(last, first + 1))
        return {
            rows: rows.length,
            px: rows.reduce((sum, r) => sum + r.height, 0),
        }
    }

    /**
     * PageUp / PageDown: move (or, with Shift, extend to) the cell one screen
     * away, and scroll by one screen so it keeps its place on screen.
     *
     * The row step and the pixel scroll are both derived from the current
     * viewport so they track each other; uneven row heights can leave the
     * target a little off the edge, which the next arrow key pulls back.
     */
    async function pageMove(direction: 'up' | 'down', extend: boolean) {
        if (!grid || !canvasEl) return
        const corners = extensionCorners()
        if (!corners) return
        const page = pageSize(grid, canvasEl)
        const col = corners.focus.col
        // A frozen row does not move with the page: go on from the first row
        // that does.
        const f = grid.freeze
        const from =
            f && f.rowCount > 0 && corners.focus.row <= grid.rows[f.rowCount - 1].idx
                ? grid.rows[f.rowCount]?.idx ?? corners.focus.row
                : corners.focus.row
        const row = Math.max(
            0,
            from + (direction === 'down' ? page.rows : -page.rows)
        )
        if (extend) applyExtendedSelection(corners.anchor, {row, col})
        else selectSingleCell(row, col)
        const newY = Math.max(
            0,
            pendingAnchorY + (direction === 'down' ? page.px : -page.px)
        )
        await renderWithAnchor(pendingAnchorX, newY)
    }

    /**
     * Home / Ctrl+Home / Ctrl+End: jump to the start of the row, to the first
     * cell, or to the last cell that holds data. With Shift each one extends
     * the selection to that cell instead of moving to it.
     */
    async function jumpTo(
        target: 'rowStart' | 'sheetStart' | 'sheetEnd',
        extend: boolean
    ) {
        const corners = extensionCorners()
        if (!corners) return
        let row = corners.focus.row
        let col = 0
        if (target === 'sheetStart') {
            row = 0
        } else if (target === 'sheetEnd') {
            if (!dataService) return
            const dim = await dataService.getSheetDimension(activeSheet)
            if (isErrorMessage(dim)) return
            // maxRow/maxCol are the last USED row and column (inclusive), so an
            // empty sheet correctly sends us to A1.
            row = Math.max(0, dim.maxRow)
            col = Math.max(0, dim.maxCol)
        }
        if (extend) applyExtendedSelection(corners.anchor, {row, col})
        else selectSingleCell(row, col)

        // These jumps scroll unconditionally rather than through
        // ensureCellVisible: where they land is fixed (top-left, or the last
        // cell parked bottom-right), and "is it already visible?" is answered
        // from the last RENDERED grid — which a still-in-flight render can be
        // about to replace, so a jump pressed right after another key could
        // skip its scroll and leave the view behind.
        if (target === 'sheetEnd') {
            if (!dataService || !canvasEl) return
            const pos = await dataService
                .getWorkbook()
                .getCellPosition({sheetIdx: activeSheet, row, col})
            if (isErrorMessage(pos)) return
            const size = canvasEl.getBoundingClientRect()
            await renderWithAnchor(
                Math.max(0, anchorForRight(widthToPx(pos.x), size.width)),
                Math.max(0, anchorForBottom(ptToPx(pos.y), size.height))
            )
            return
        }
        // Home keeps the current rows and only returns to column A;
        // Ctrl/⌘+Home goes all the way back to the top-left.
        await renderWithAnchor(0, target === 'sheetStart' ? 0 : pendingAnchorY)
    }

    // Whether the line before / after the laid-out line at `idx` can be stepped
    // to without scrolling. The last frozen line and the first scrolling one
    // are neighbours on the sheet only while the view is scrolled all the way
    // back (`atStart`).
    function canStepBack(
        idx: number,
        start: number,
        frozen = 0,
        atStart: boolean,
    ): boolean {
        if (idx <= 0) return false
        if (frozen > 0 && idx === frozen) return atStart
        return idx < frozen || idx - 1 >= start
    }
    function canStepOn(
        idx: number,
        end: number,
        frozen = 0,
        atStart: boolean,
    ): boolean {
        if (idx < 0) return false
        if (frozen > 0 && idx === frozen - 1) return atStart
        return idx < frozen - 1 || idx + 1 <= end
    }

    async function moveSelection(direction: 'up' | 'down' | 'left' | 'right') {
        if (!grid || !dataService || !canvasEl) return

        const selectedCells = getSelectedCellRange(selectedData)
        if (!selectedCells) return

        const size = canvasEl.getBoundingClientRect()
        const workbook = dataService.getWorkbook()
        const sheetIdx = activeSheet

        // Merge-aware navigation (see `mergeAt`): treat the whole merge as the
        // origin so an arrow steps OUT past its far edge instead of landing
        // back inside it, and expand whatever cell we land on to its merge so
        // the selection covers the full merge.
        // A plain move collapses the selection onto the new cell (and reseeds
        // the extension corners there).
        const applySelection = (r: number, c: number) => selectSingleCell(r, c)
        // Move from the ACTIVE cell — the extension anchor — rather than the
        // range's top-left, so an arrow after a Shift-extension (or a drag)
        // continues from where the user started, as Excel does. Falls back to
        // the top-left when the anchor is unknown (host-driven selection).
        const active = selAnchor ?? {
            row: selectedCells.startRow,
            col: selectedCells.startCol,
        }
        const origin = mergeAt(active.row, active.col)
        const topRow = origin ? origin.startRow : active.row
        const botRow = origin ? origin.endRow : active.row
        const leftCol = origin ? origin.startCol : active.col
        const rightCol = origin ? origin.endCol : active.col

        switch (direction) {
            case 'up': {
                if (topRow === 0) return
                // Check if the row above the merge is visible
                const [startIdx] = findVisibleRowIdxRange(anchorY, size.height - 50, grid)
                const idx = grid.rows.findIndex((v) => v.idx === topRow)
                if (canStepBack(idx, startIdx, grid.freeze?.rowCount, anchorY <= minAnchorY)) {
                    applySelection(grid.rows[idx - 1].idx, leftCol)
                    return
                }
                // Need to scroll - get position of cell above
                const nextCell = await workbook.getNextVisibleCell({ sheetIdx, rowIdx: topRow, colIdx: leftCol, direction: 'up' })
                if (isErrorMessage(nextCell)) return
                const cellPos = await workbook.getCellPosition({ sheetIdx, row: nextCell.y, col: nextCell.x })
                if (isErrorMessage(cellPos)) return
                await renderWithAnchor(anchorX, ptToPx(cellPos.y))
                applySelection(nextCell.y, leftCol)
                return
            }
            case 'down': {
                // Step past the bottom of the merge; check if that row is visible
                const [, endIdx] = findVisibleRowIdxRange(anchorY, size.height - 50, grid)
                const idx = grid.rows.findIndex((v) => v.idx === botRow)
                if (canStepOn(idx, endIdx, grid.freeze?.rowCount, anchorY <= minAnchorY)) {
                    applySelection(grid.rows[idx + 1].idx, leftCol)
                    return
                }
                // Need to scroll - get position of cell below
                const nextCell = await workbook.getNextVisibleCell({ sheetIdx, rowIdx: botRow, colIdx: leftCol, direction: 'down' })
                if (isErrorMessage(nextCell)) return
                const cellPos = await workbook.getCellPosition({ sheetIdx, row: nextCell.y, col: nextCell.x })
                if (isErrorMessage(cellPos)) return
                await renderWithAnchor(anchorX, anchorForBottom(ptToPx(cellPos.y), size.height))
                applySelection(nextCell.y, leftCol)
                return
            }
            case 'left': {
                if (leftCol === 0) return
                // Check if the column left of the merge is visible
                const [startIdx] = findVisibleColIdxRange(anchorX, size.width, grid)
                const idx = grid.columns.findIndex((v) => v.idx === leftCol)
                if (canStepBack(idx, startIdx, grid.freeze?.colCount, anchorX <= minAnchorX)) {
                    applySelection(topRow, grid.columns[idx - 1].idx)
                    return
                }
                // Need to scroll - get position of cell to left
                const nextCell = await workbook.getNextVisibleCell({ sheetIdx, rowIdx: topRow, colIdx: leftCol, direction: 'left' })
                if (isErrorMessage(nextCell)) return
                const cellPos = await workbook.getCellPosition({ sheetIdx, row: nextCell.y, col: nextCell.x })
                if (isErrorMessage(cellPos)) return
                await renderWithAnchor(widthToPx(cellPos.x), anchorY)
                applySelection(topRow, nextCell.x)
                return
            }
            case 'right': {
                // Step past the right edge of the merge; check if it's visible
                const [, endIdx] = findVisibleColIdxRange(anchorX, size.width, grid)
                const idx = grid.columns.findIndex((v) => v.idx === rightCol)
                if (canStepOn(idx, endIdx, grid.freeze?.colCount, anchorX <= minAnchorX)) {
                    applySelection(topRow, grid.columns[idx + 1].idx)
                    return
                }
                // Need to scroll - get position of cell to right
                const nextCell = await workbook.getNextVisibleCell({ sheetIdx, rowIdx: topRow, colIdx: rightCol, direction: 'right' })
                if (isErrorMessage(nextCell)) return
                const cellPos = await workbook.getCellPosition({ sheetIdx, row: nextCell.y, col: nextCell.x })
                if (isErrorMessage(cellPos)) return
                await renderWithAnchor(anchorForRight(widthToPx(cellPos.x), size.width), anchorY)
                applySelection(topRow, nextCell.x)
                return
            }
        }
    }

    // ========================================================================
    // Public API
    // ========================================================================

    /**
     * Insert a chart from the current selection, inferring its shape the way
     * Excel does (see `chartDataRefsFromSelection`). The chart is anchored just
     * below the selection.
     */
    export async function insertChart(chartType: string = 'col') {
        if (!dataService) return
        const range = getSelectedCellRange(selectedData)
        if (!range) return
        const endRow = Math.max(range.startRow, range.endRow)
        const startCol = Math.min(range.startCol, range.endCol)
        const sheetName = sheets[activeSheet]?.name ?? 'Sheet1'

        const {categoriesRef, series} = await chartDataRefsFromSelection(
            chartType,
            range,
            sheetName,
            {
                isText: async (r, c) => {
                    const info = await dataService!.getCellInfo(activeSheet, r, c)
                    if (isErrorMessage(info)) return false
                    const v = info.toCellInfo().value
                    return v !== 'empty' && v.type === 'str' && v.value !== ''
                },
                textAt: async (r, c) => {
                    const info = await dataService!.getCellInfo(activeSheet, r, c)
                    return isErrorMessage(info) ? undefined : info.getText() || undefined
                },
            }
        )

        // Anchor below the selection, spanning ~8 cols × 15 rows.
        const fromRow = endRow + 2
        const fromCol = startCol
        await dataService.handleTransaction({
            payloads: [
                {
                    type: 'createChart',
                    value: {
                        sheetIdx: activeSheet,
                        chartId: simpleUuid(),
                        chartType,
                        fromRow,
                        fromCol,
                        fromColOff: 0,
                        fromRowOff: 0,
                        toRow: fromRow + 15,
                        toCol: fromCol + 8,
                        toColOff: 0,
                        toRowOff: 0,
                        title: undefined,
                        categoriesRef,
                        series,
                    },
                },
            ],
            undoable: true,
            temp: false,
        })
        // Await the transaction so the worker has applied it before we refetch;
        // createChart changes no cell values, so the cellUpdated callback won't
        // re-trigger the fetch on its own.
        selectedChartId = null
        chartRefreshTick++
    }

    // Returns true when the workbook was loaded, false when it was not — either
    // the beforeLoad gate vetoed it (user declined the overwrite) or the load
    // failed. Callers use this to skip post-load bookkeeping on a no-op.
    export async function loadWorkbook(
        data: Uint8Array,
        name: string
    ): Promise<boolean> {
        if (!dataService) return false
        const res = await dataService.loadWorkbook(data, name)
        if (isErrorMessage(res)) return false
        await render("loadWorkbook")
        await updateDocumentDimensions()
        // A fresh workbook doesn't change activeSheet, so nudge the chart
        // fetch effect explicitly — otherwise charts only appear after the
        // first sheet switch.
        chartRefreshTick++
        return true
    }

    // Programmatic switch (Session.setCurrentSheetIndex). Unlike switchSheet
    // it neither range-checks `idx` nor fires onActiveSheetChange — the
    // Session emits activeSheetChange itself.
    export function setActiveSheet(idx: number) {
        if (!dataService) return
        // Remember the anchor we're leaving so coming back to this sheet
        // lands where the user left off rather than at the new sheet's
        // anchor.
        sheetAnchors.set(activeSheet, { x: anchorX, y: anchorY })
        activeSheet = idx
        const restored = sheetAnchors.get(idx)
        anchorX = restored?.x ?? 0
        anchorY = restored?.y ?? 0
        pendingAnchorX = anchorX
        pendingAnchorY = anchorY
        render("setActiveSheet")
    }

    /**
     * User-initiated sheet switch, shared by the sheet tabs and the
     * Ctrl/⌘+PageUp/PageDown shortcuts. No-ops when `idx` is out of range or
     * already active. Like setActiveSheet it saves/restores the per-sheet
     * anchor, but it also fires onActiveSheetChange and refreshes the document
     * dimensions — matching exactly what clicking a tab does.
     */
    function switchSheet(idx: number) {
        if (!dataService) return
        if (idx < 0 || idx >= sheets.length || idx === activeSheet) return
        sheetAnchors.set(activeSheet, { x: anchorX, y: anchorY })
        activeSheet = idx
        onActiveSheetChange?.(idx)
        const restored = sheetAnchors.get(idx)
        anchorX = restored?.x ?? 0
        anchorY = restored?.y ?? 0
        pendingAnchorX = anchorX
        pendingAnchorY = anchorY
        render("switchSheet")
        updateDocumentDimensions()
    }

    export function getDataService(): DataService | null {
        return dataService
    }

    /** Scroll a cell into view without selecting it (formula point mode). */
    export async function revealCell(row: number, col: number) {
        await scrollToCell(row, col)
    }

    /** Scroll to make a specific cell visible */
    export async function goToCell(row: number, col: number) {
        await scrollToCell(row, col)
        // Also select the cell
        const data = buildSelectedDataFromCellRange(row, col, row, col, 'none')
        selectedData = data
        onSelectedDataChange?.(data)
        selAnchor = {row, col}
        selFocus = {row, col}
    }

    /**
     * External writer for the `selectedData` prop. The host (`engine.setSelection`)
     * uses this so the canvas-side selector and the auto-scroll `$effect` see
     * the new value — without it the prop is only the initial mount value and
     * external selection changes silently miss the visual layer.
     */
    export function setSelectedData(data: SelectedData) {
        selectedData = data
        // The host didn't tell us which corner it considers fixed; drop the
        // pair so the next Shift+Arrow re-seeds it from the new range.
        selAnchor = null
        selFocus = null
    }

    /** Select a cell or range and scroll to it */
    export async function selectRange(startRow: number, startCol: number, endRow: number, endCol: number) {
        const data = buildSelectedDataFromCellRange(startRow, startCol, endRow, endCol, 'none')
        selectedData = data
        onSelectedDataChange?.(data)
        selAnchor = {row: startRow, col: startCol}
        selFocus = {row: endRow, col: endCol}
        await scrollToCell(startRow, startCol)
    }
</script>

<div class="spreadsheet-container" bind:this={rootEl}>
    <div class="canvas-area" class:with-tabs={showSheetTabs}>
        <div class="canvas-wrapper">
            <!-- Corner cell -->
            <div
                class="corner-cell"
                style="width: {LeftTop.width}px; height: {LeftTop.height}px;"
            ></div>

            <!-- Column headers -->
            <ColumnHeaders
                {grid}
                {selectedColumnRange}
                leftTopWidth={LeftTop.width}
                leftTopHeight={LeftTop.height}
                onSelectColumn={(col) => {
                    const data = buildSelectedDataFromLines(col, col, 'col', 'none')
                    selectedData = data
                    onSelectedDataChange?.(data)
                }}
                onSelectColumnRange={(startCol, endCol) => {
                    const data = buildSelectedDataFromLines(startCol, endCol, 'col', 'none')
                    selectedData = data
                    onSelectedDataChange?.(data)
                }}
                onContextMenu={onColumnContextMenu}
                {onResizeCol}
                {onAutoFitCol}
                onUnhideCols={(from, to) => onUnhideLines(false, from, to)}
            />

            <!-- Row headers -->
            <RowHeaders
                {grid}
                {selectedRowRange}
                leftTopWidth={LeftTop.width}
                leftTopHeight={LeftTop.height}
                onSelectRow={(row) => {
                    const data = buildSelectedDataFromLines(row, row, 'row', 'none')
                    selectedData = data
                    onSelectedDataChange?.(data)
                }}
                onSelectRowRange={(startRow, endRow) => {
                    const data = buildSelectedDataFromLines(startRow, endRow, 'row', 'none')
                    selectedData = data
                    onSelectedDataChange?.(data)
                }}
                onContextMenu={onRowContextMenu}
                {onResizeRow}
                {onAutoFitRow}
                onUnhideRows={(from, to) => onUnhideLines(true, from, to)}
            />

            <!-- Main canvas -->
            <canvas
                bind:this={canvasEl}
                id={CANVAS_ID}
                tabindex="0"
                class="main-canvas"
                class:over-link={overLink}
                style="left: {LeftTop.width}px; top: {LeftTop.height}px; width: calc(100% - {LeftTop.width}px - {showScrollbars ? cfg.scrollbarSize : 0}px); height: calc(100% - {LeftTop.height}px - {showScrollbars ? cfg.scrollbarSize : 0}px);"
                onmousedown={onMouseDown}
                onmousemove={onCanvasMouseMove}
                onmouseleave={() => (overLink = false)}
                oncontextmenu={handleCanvasContextMenu}
                onwheel={onWheel}
                onkeydown={onKeyDown}
                onfocus={() => keySinkEl?.focus({ preventScroll: true })}
            >
                Your browser does not support canvas.
            </canvas>

            <!-- Keyboard focus and IME composition (see focusKeySink) -->
            <textarea
                bind:this={keySinkEl}
                class="grid-key-sink"
                class:composing
                aria-label="Grid"
                autocomplete="off"
                autocapitalize="off"
                spellcheck="false"
                tabindex="-1"
                style="left: {selector?.x ?? LeftTop.width}px; top: {selector?.y ?? LeftTop.height}px; min-width: {selector?.width ?? 0}px; height: {selector?.height ?? 20}px;"
                onkeydown={onKeySinkKeyDown}
                oncompositionstart={() => (composing = true)}
                oncompositionend={onKeySinkCompositionEnd}
                oninput={onKeySinkInput}
                onpaste={onKeySinkPaste}
                oncopy={onKeySinkCopy}
                oncut={onKeySinkCopy}
            ></textarea>

            <!-- What was copied or cut, until it is pasted or edited -->
            {#if markedRect}
                <div
                    class="marked-range"
                    style="left: {markedRect.x}px; top: {markedRect.y}px; width: {markedRect.width}px; height: {markedRect.height}px;"
                ></div>
            {/if}

            <!-- Selection indicator -->
            {#if selector}
                <Selector {...selector} active={viewFocused} />
                <!-- Fill handle: small square at the selection's bottom-right corner -->
                <div
                    class="fill-handle"
                    class:inactive={!viewFocused}
                    style="left: {selector.x + selector.width - 3}px; top: {selector.y + selector.height - 3}px;"
                    onmousedown={onFillHandleMouseDown}
                    role="presentation"
                ></div>
            {/if}

            <!-- Fill drag preview -->
            {#if fillPreview}
                <div
                    class="fill-preview"
                    style="left: {fillPreview.x}px; top: {fillPreview.y}px; width: {fillPreview.width}px; height: {fillPreview.height}px;"
                ></div>
            {/if}

            <!-- Fill drag tooltip (value at the drag edge) -->
            {#if fillTooltip}
                <div
                    class="fill-tooltip"
                    style="left: {fillTooltip.x}px; top: {fillTooltip.y}px;"
                >
                    {fillTooltip.text}
                </div>
            {/if}

            <!-- Charts: DOM overlay clipped to the data area, positioned from
                 the grid so they scroll with the cells. -->
            {#if grid && chartBoxes.length}
                {#each chartPanes as pane (pane.key)}
                <div class="chart-layer" style={chartPaneStyle(pane)}>
                    <!-- Source outlines of the selected chart, under the
                         charts themselves. -->
                    {#each chartSourceBoxes(pane.grid) as src (src.key)}
                        <div
                            class="chart-source {src.kind}"
                            style="left: {src.left}px; top: {src.top}px; width: {src.width}px; height: {src.height}px; border-color: {src.color};"
                        ></div>
                    {/each}
                    {#each chartBoxes as box (box.id)}
                        {@const r = displayChartRect(box)}
                        <div
                            class="chart-box"
                            style="left: {r.left - pane.originX}px; top: {r.top - pane.originY}px;"
                        >
                            {#if box.option}
                                <ChartView
                                    option={box.option}
                                    width={r.width}
                                    height={r.height}
                                />
                            {:else}
                                <div
                                    class="chart-preserved"
                                    style="width: {r.width}px; height: {r.height}px;"
                                >
                                    <div class="chart-preserved-kind">
                                        {preservedChartLabel(box.preservedKind ?? '')}
                                    </div>
                                    <div class="chart-preserved-note">
                                        Not displayed here. Kept unchanged when saved.
                                    </div>
                                </div>
                            {/if}
                            <!-- Transparent capture surface above the ECharts
                                 canvas so select/drag works (the canvas would
                                 otherwise swallow the mousedown). -->
                            <div
                                class="chart-cover"
                                role="presentation"
                                onmousedown={(e) => onChartMouseDown(e, box.id)}
                            ></div>
                        </div>
                    {/each}
                </div>
                {/each}
                <!-- What edits the selected chart, over the whole canvas: a
                     pane of a few frozen rows would cut the controls off. -->
                {#each chartBoxes.filter((b) => b.id === selectedChartId) as box (box.id)}
                    {@const r = chartRectOnCanvas(displayChartRect(box))}
                    <div
                        class="chart-layer"
                        style="left: {LeftTop.width}px; top: {LeftTop.height}px; width: calc(100% - {LeftTop.width}px - {showScrollbars ? cfg.scrollbarSize : 0}px); height: calc(100% - {LeftTop.height}px - {showScrollbars ? cfg.scrollbarSize : 0}px);"
                    >
                        <div
                            class="chart-box selected"
                            style="left: {r.left}px; top: {r.top}px; width: {r.width}px; height: {r.height}px;"
                        >
                                <!-- A chartEx chart has its own editor and
                                     cannot change kind; a preserved chart the
                                     core cannot draw is moved, resized and
                                     deleted only. -->
                                {#if !box.preservedKind || selectedChart?.ex}
                                <div
                                    class="chart-toolbar"
                                    role="presentation"
                                    onmousedown={(e) => e.stopPropagation()}
                                >
                                    {#if !box.preservedKind}
                                    <select
                                        class="chart-type-select"
                                        value={box.chartType}
                                        onchange={(e) =>
                                            updateChart(box.id, {
                                                chartType: e.currentTarget.value,
                                            })}
                                    >
                                        {#each CHART_TYPES as t (t)}
                                            <option value={t}>{t}</option>
                                        {/each}
                                    </select>
                                    {/if}
                                    <button
                                        class="chart-settings-btn"
                                        class:active={chartSettingsOpen}
                                        title="Chart settings"
                                        aria-label="Chart settings"
                                        onclick={() =>
                                            (chartSettingsOpen = !chartSettingsOpen)}
                                    >
                                        ⚙
                                    </button>
                                </div>
                                {#if chartSettingsOpen && selectedChart?.ex}
                                    <ChartExSettings
                                        ex={selectedChart.ex}
                                        kind={selectedChart.preservedKind ?? ''}
                                        onUpdate={(patch) =>
                                            updateChartEx(box.id, patch)}
                                        onClose={() => (chartSettingsOpen = false)}
                                    />
                                {:else if chartSettingsOpen && selectedChart}
                                    <ChartSettings
                                        chart={selectedChart}
                                        onUpdate={(patch) =>
                                            updateChart(box.id, patch)}
                                        onClose={() => (chartSettingsOpen = false)}
                                    />
                                {/if}
                                {/if}
                                {#each ['nw', 'ne', 'sw', 'se'] as corner (corner)}
                                    <div
                                        class="chart-handle {corner}"
                                        role="presentation"
                                        onmousedown={(e) =>
                                            onChartResizeMouseDown(e, box.id, corner)}
                                    ></div>
                                {/each}
                        </div>
                    </div>
                {/each}
            {/if}

            <!-- The edge of the frozen rows and columns -->
            {#if grid?.freeze && grid.freeze.height > 0}
                <div
                    class="freeze-line"
                    style="left: 0; right: {showScrollbars ? cfg.scrollbarSize : 0}px; top: {LeftTop.height + grid.freeze.height - 1}px; height: 1px;"
                ></div>
            {/if}
            {#if grid?.freeze && grid.freeze.width > 0}
                <div
                    class="freeze-line"
                    style="top: 0; bottom: {showScrollbars ? cfg.scrollbarSize : 0}px; left: {LeftTop.width + grid.freeze.width - 1}px; width: 1px;"
                ></div>
            {/if}

            <!-- Scrollbars -->
            {#if showScrollbars}
                <div class="scrollbar-y" style="width: {cfg.scrollbarSize}px; top: {LeftTop.height}px; bottom: {cfg.scrollbarSize}px;">
                    <Scrollbar
                        orientation="y"
                        totalLength={Math.max(0, documentHeight - minAnchorY)}
                        position={anchorY - minAnchorY}
                        visibleLength={visibleHeight - (grid?.freeze?.height ?? 0)}
                        onChange={(pos) => {
                            scrollbarRendering = true
                            renderWithAnchor(anchorX, minAnchorY + pos)
                        }}
                        onBlur={() => { scrollbarRendering = false }}
                    />
                </div>
                <div class="scrollbar-x" style="height: {cfg.scrollbarSize}px; left: {LeftTop.width}px; right: {cfg.scrollbarSize}px;">
                    <Scrollbar
                        orientation="x"
                        totalLength={Math.max(0, documentWidth - minAnchorX)}
                        position={anchorX - minAnchorX}
                        visibleLength={visibleWidth - (grid?.freeze?.width ?? 0)}
                        onChange={(pos) => {
                            scrollbarRendering = true
                            renderWithAnchor(minAnchorX + pos, anchorY)
                        }}
                        onBlur={() => { scrollbarRendering = false }}
                    />
                </div>
            {/if}
        </div>
    </div>

    <!-- Sheet tabs -->
    {#if showSheetTabs}
        <SheetTabs
            {sheets}
            {activeSheet}
            onActiveSheetChange={(idx) => switchSheet(idx)}
            onTransaction={async (tx) => {
                if (!dataService) return true
                const result = await dataService.handleTransaction(tx)
                if (result) {
                    // error
                    onInvalidFormula?.()
                    return true
                }
                return false // success
            }}
        />
    {/if}
</div>

<style>
    .spreadsheet-container {
        width: 100%;
        height: 100%;
        position: relative;
        overflow: hidden;
        display: flex;
        flex-direction: column;
        /* A horizontal trackpad swipe is how you scroll the grid sideways.
           `overflow: hidden` makes this a scroll container, so without this
           line the gesture chains out to the page, where the browser spends it
           on back/forward navigation. onWheel's preventDefault already covers
           the canvas; this covers the rest of the widget, and means an
           embedding page gets the behaviour without knowing to ask. */
        overscroll-behavior: none;
    }

    .canvas-area {
        flex: 1;
        position: relative;
        overflow: hidden;
    }

    .canvas-area.with-tabs {
        /* Sheet tabs have their own height in flex layout */
        min-height: 0;
    }

    .canvas-wrapper {
        width: 100%;
        height: 100%;
        position: relative;
    }

    /* Chart overlay: above the grid canvas (z 0), below the selection (z 2).
       Clipped to the data area; charts inside scroll with the grid. Pointer
       events are disabled for now (charts are display-only). */
    .chart-layer {
        position: absolute;
        overflow: hidden;
        pointer-events: none;
        z-index: 1;
    }

    .chart-box {
        position: absolute;
    }

    .freeze-line {
        position: absolute;
        background: var(--logisheets-freeze-line, #80868b);
        pointer-events: none;
        z-index: 1;
    }

    /* Stand-in for a chart kept on save but not drawn here. */
    .chart-preserved {
        box-sizing: border-box;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 4px;
        padding: 8px;
        background: var(--logisheets-header-bg, #fafafa);
        border: 1px dashed #b0b0b0;
        color: var(--logisheets-text-muted, #5f6368);
        text-align: center;
        overflow: hidden;
    }
    .chart-preserved-kind {
        font-size: 14px;
        font-weight: 600;
        color: var(--logisheets-text, #3c4043);
    }
    .chart-preserved-note {
        font-size: 12px;
    }

    /* Outline of a range the selected chart plots. Categories are dashed and
       bubble sizes dotted, so the three kinds stay apart even when a series
       colour happens to match. */
    .chart-source {
        position: absolute;
        box-sizing: border-box;
        border: 2px solid;
        border-radius: 2px;
        pointer-events: none;
    }
    .chart-source.categories {
        border-style: dashed;
    }
    .chart-source.sizes {
        border-style: dotted;
    }

    /* Transparent surface above the chart canvas that opts back into pointer
       events (the layer disables them) so charts can be selected and dragged. */
    .chart-cover {
        position: absolute;
        inset: 0;
        pointer-events: auto;
        cursor: move;
        background: transparent;
    }

    .chart-box.selected {
        outline: 2px solid var(--logisheets-accent, #1a73e8);
        outline-offset: 1px;
    }

    /* Corner resize handles, shown on the selected chart. */
    .chart-handle {
        position: absolute;
        width: 10px;
        height: 10px;
        background: var(--logisheets-surface, #fff);
        border: 1px solid var(--logisheets-accent, #1a73e8);
        border-radius: 2px;
        pointer-events: auto;
        z-index: 1;
    }
    .chart-handle.nw {
        left: -5px;
        top: -5px;
        cursor: nwse-resize;
    }
    .chart-handle.ne {
        right: -5px;
        top: -5px;
        cursor: nesw-resize;
    }
    .chart-handle.sw {
        left: -5px;
        bottom: -5px;
        cursor: nesw-resize;
    }
    .chart-handle.se {
        right: -5px;
        bottom: -5px;
        cursor: nwse-resize;
    }

    /* Quick controls above the selected chart: type picker + settings. */
    .chart-toolbar {
        position: absolute;
        top: -26px;
        left: 0;
        display: flex;
        gap: 4px;
        pointer-events: auto;
        z-index: 2;
    }

    .chart-type-select,
    .chart-settings-btn {
        font-size: 12px;
        padding: 2px 4px;
        border: 1px solid var(--logisheets-accent, #1a73e8);
        border-radius: 3px;
        background: var(--logisheets-surface, #fff);
        cursor: pointer;
        color: var(--logisheets-text, #202124);
    }

    .chart-settings-btn.active {
        background: var(--logisheets-accent-wash, #e8f0fe);
    }

    .corner-cell {
        position: absolute;
        left: 0;
        top: 0;
        background: var(--logisheets-header-bg, #f5f5f5);
        border-right: 1px solid var(--logisheets-line, #e0e0e0);
        border-bottom: 1px solid var(--logisheets-line, #e0e0e0);
        pointer-events: none;
        z-index: 2;
    }

    .main-canvas {
        position: absolute;
        display: block;
        z-index: 0;
        outline: none;
    }

    /* Invisible until an IME composes in it; then it shows the composition
       over the selected cell, where the editor will open with the result. */
    .grid-key-sink {
        position: absolute;
        width: 1px;
        box-sizing: border-box;
        margin: 0;
        padding: 0 3px;
        border: 0;
        outline: none;
        resize: none;
        overflow: hidden;
        white-space: pre;
        opacity: 0;
        pointer-events: none;
        z-index: 0;
        font: 13px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
        color: var(--logisheets-text, #111);
        background: var(--logisheets-surface, #fff);
        caret-color: transparent;
    }
    .grid-key-sink.composing {
        width: auto;
        field-sizing: content;
        opacity: 1;
        z-index: 5;
        border: 2px solid var(--logisheets-accent, #1a73e8);
        caret-color: auto;
    }

    .main-canvas.over-link {
        cursor: pointer;
    }

    .fill-handle {
        position: absolute;
        width: 7px;
        height: 7px;
        box-sizing: border-box;
        background: var(--logisheets-accent, #1a73e8);
        border: 1px solid #fff;
        cursor: crosshair;
        z-index: 11;
    }

    .fill-handle.inactive {
        background: #9aa0a6;
    }

    /* Excel's marching ants: four dashed edges, each sliding along itself. */
    .marked-range {
        --ants: var(--logisheets-accent, #1a73e8);
        --dash: #fff 0 4px, var(--ants) 4px 8px;
        position: absolute;
        pointer-events: none;
        box-sizing: border-box;
        z-index: 11;
        background:
            repeating-linear-gradient(90deg, var(--dash)) 0 0 / calc(100% + 8px) 2px no-repeat,
            repeating-linear-gradient(90deg, var(--dash)) 0 100% / calc(100% + 8px) 2px no-repeat,
            repeating-linear-gradient(0deg, var(--dash)) 0 0 / 2px calc(100% + 8px) no-repeat,
            repeating-linear-gradient(0deg, var(--dash)) 100% 0 / 2px calc(100% + 8px) no-repeat;
    }

    @media (prefers-reduced-motion: no-preference) {
        .marked-range {
            animation: marching-ants 0.5s linear infinite;
        }
    }

    @keyframes marching-ants {
        from {
            background-position: -8px 0, 0 100%, 0 0, 100% -8px;
        }
        to {
            background-position: 0 0, -8px 100%, 0 -8px, 100% 0;
        }
    }

    .fill-preview {
        position: absolute;
        pointer-events: none;
        box-sizing: border-box;
        border: 1px dashed var(--logisheets-accent, #1a73e8);
        background: var(--logisheets-accent-wash, rgba(26, 115, 232, 0.04));
        z-index: 9;
    }

    .fill-tooltip {
        position: absolute;
        pointer-events: none;
        z-index: 12;
        max-width: 240px;
        padding: 2px 6px;
        font-size: 12px;
        line-height: 16px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        color: #fff;
        background: var(--logisheets-tooltip-bg, #3c4043);
        border-radius: 3px;
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
    }

    .scrollbar-y {
        position: absolute;
        right: 0;
        bottom: 16px;
    }

    .scrollbar-x {
        position: absolute;
        bottom: 0;
        right: 16px;
    }
</style>
