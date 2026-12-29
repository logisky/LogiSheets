import {tokens} from '@/ui/theme'
import {useEffect, useRef, useState, useCallback} from 'react'
import {observer} from 'mobx-react-lite'
import {useEngine} from '@/core/engine/provider'
import type {
    Session,
    Grid,
    SelectedData,
    SessionEventMap,
} from 'logisheets-engine'
import {buildSelectedDataFromCell} from 'logisheets-engine'
import {SheetsTabComponent} from '@/components/sheets-tab'
import {globalStore} from '@/store'
import {
    CanvasContextMenu,
    type ContextMenuTrigger,
} from '@/components/engine-canvas/canvas-context-menu'
import {ViewOverlayLayer} from './view-overlay-layer'
import {DiffLayer} from '@/components/diff-layer'
import {goToChange} from '@/components/temp-mode/go-to-change'
import {InlineCellEditor} from './inline-cell-editor'
import {ActiveViewBadge} from './active-view-badge'
import {formulaEditCoordinator} from '@/core/formula-edit-coordinator'
import {useCraftInputInterception} from '@/core/craft-input/use-interception'
import {useHostWindow} from '@/ui/popout-window'
import {
    HyperlinkDialog,
    useFollowHyperlink,
    useFollowHyperlinkEvent,
    useInsertHyperlinkShortcut,
} from '@/components/hyperlink'
import {useClipboardNotices} from '@/components/clipboard'

// The grid's own canvas, not an overlay drawn over it (see DiffLayer).
const GRID_CANVAS = 'canvas:not([data-overlay])'

/**
 * A self-contained, independent view of the shared workbook.
 *
 * Rendering one `<SpreadsheetView />` creates a new `engine.createSession()`,
 * mounts its canvas, and layers the app's block overlays + sheet-tab bar on
 * top — all scoped to THIS session's own grid, viewport and active sheet.
 * Destroyed on unmount (callbacks unregistered, worker canvas released).
 *
 * This is the reusable view unit: a second, third, … view is just another
 * instance. Block overlays live in {@link BlockOverlayLayer}, which clips to
 * this view, so nothing bleeds across views.
 *
 * (The main view still uses the richer EngineCanvas — it shares the same
 * BlockOverlayLayer for consistency and containment.)
 */
export const SpreadsheetView = observer(function SpreadsheetView({
    viewId,
}: {
    viewId: string
}) {
    const engine = useEngine()
    const hostWin = useHostWindow()
    const dataSvc = engine.getDataService()
    const containerRef = useRef<HTMLDivElement | null>(null)
    const sessionRef = useRef<Session | null>(null)
    const editingRef = useRef<() => boolean>(() => false)
    const [session, setSession] = useState<Session | null>(null)
    const [activeSheet, setActiveSheet] = useState(0)
    const [grid, setGrid] = useState<Grid | null>(null)
    const [canvasPos, setCanvasPos] = useState({x: 0, y: 0})
    const [selectedData, setSelectedData] = useState<SelectedData>({
        source: 'none',
    })

    // Route this view's canvas input through the active craft (if any) before
    // the engine sees it. Re-runs once the session is created.
    useCraftInputInterception(containerRef, session, viewId)

    // Route live activeSheet / selection through stable callbacks for the
    // context-menu component.
    const activeSheetRef = useRef(activeSheet)
    activeSheetRef.current = activeSheet
    const getActiveSheet = useCallback(() => activeSheetRef.current, [])
    const getGrid = useCallback(() => sessionRef.current?.getGrid() ?? null, [])
    const setSelection = useCallback((d: SelectedData) => {
        sessionRef.current?.setSelection(d)
        setSelectedData(d)
    }, [])
    // The in-cell editor reports both selections it makes itself (Enter
    // stepping down after a commit) and ones the session already emitted.
    // Push only the former into the session: re-setting an equal selection
    // would emit `selectionChange` straight back to the editor.
    const syncEditorSelection = useCallback((d: SelectedData) => {
        const s = sessionRef.current
        if (s && JSON.stringify(s.getSelection()) !== JSON.stringify(d)) {
            s.setSelection(d)
        }
        setSelectedData(d)
    }, [])
    // Select a cell and scroll it into view. Handed to the block overlay,
    // where a block and its analysis are navigable from either end.
    const navigateToCell = useCallback(
        (row: number, col: number) =>
            setSelection(buildSelectedDataFromCell(row, col, 'none')),
        [setSelection]
    )
    const setViewSheet = useCallback((idx: number) => {
        setActiveSheet(idx)
        sessionRef.current?.setCurrentSheetIndex(idx)
    }, [])
    // Select a cell on any sheet: a trace's tag leads to another sheet.
    const goToCell = useCallback(
        (sheetIdx: number, row: number, col: number) =>
            goToChange(
                {sheetIdx, row, col},
                activeSheet,
                setViewSheet,
                setSelection
            ),
        [activeSheet, setViewSheet, setSelection]
    )
    // Ctrl/⌘+click on a link cell in this view.
    const followLink = useFollowHyperlink({
        dataSvc,
        setActiveSheet: setViewSheet,
        setSelection,
    })
    useFollowHyperlinkEvent(session, followLink)
    const [linkTarget, setLinkTarget] = useInsertHyperlinkShortcut(session)
    useClipboardNotices(session)
    // Subscribe to THIS session's contextMenu event (re-binds once the session
    // is created). The engine renders no menu; the host menu below does.
    const subscribeContextMenu = useCallback(
        (cb: (e: ContextMenuTrigger) => void) => {
            const s = session
            if (!s) return () => {}
            s.on('contextMenu', cb)
            return () => s.off('contextMenu', cb)
        },
        [session]
    )
    const subscribeShortcut = useCallback(
        (cb: (e: SessionEventMap['shortcutIntent']) => void) => {
            const s = session
            if (!s) return () => {}
            s.on('shortcutIntent', cb)
            return () => s.off('shortcutIntent', cb)
        },
        [session]
    )

    useEffect(() => {
        if (!containerRef.current) return
        const s = engine.createSession()
        sessionRef.current = s
        setSession(s)
        const onActiveSheet = (idx: number) => setActiveSheet(idx)
        const onGrid = (g: Grid | null) => setGrid(g)
        s.on('activeSheetChange', onActiveSheet)
        s.on('gridChange', onGrid)
        s.mount(containerRef.current, {
            showSheetTabs: false,
            showScrollbars: true,
            getIsEditingFormula: () =>
                editingRef.current() ||
                formulaEditCoordinator.isFormulaEditing(),
        })
        return () => {
            s.off('activeSheetChange', onActiveSheet)
            s.off('gridChange', onGrid)
            s.destroy()
            sessionRef.current = null
            setSession(null)
            // Hand focus back to the main view if this view was active.
            if (globalStore.activeViewId === viewId) {
                globalStore.setActiveViewId('main')
            }
        }
    }, [engine, viewId])

    // While this view is the active one, publish its selection context so the
    // top edit bar reads/writes here instead of the main view.
    useEffect(() => {
        if (globalStore.activeViewId !== viewId) return
        globalStore.setActiveViewContext({
            selectedData,
            sheetIdx: activeSheet,
            setSelection: (d) => sessionRef.current?.setSelection(d),
            focus: () => sessionRef.current?.focus(),
        })
    }, [viewId, selectedData, activeSheet, globalStore.activeViewId])

    // Track this view's canvas position (viewport coords) for the block
    // overlay's hover math. Re-measure on layout shifts and grid changes.
    useEffect(() => {
        const update = () => {
            const canvas = containerRef.current?.querySelector(GRID_CANVAS)
            if (!canvas) return
            const rect = canvas.getBoundingClientRect()
            setCanvasPos((prev) =>
                prev.x === rect.left && prev.y === rect.top
                    ? prev
                    : {x: rect.left, y: rect.top}
            )
        }
        update()
        // `resize` and `scroll` alone miss the common case: a side panel
        // opening does not resize the window and does not scroll anything, it
        // just makes the canvas narrower. The overlay layer hit-tests the
        // pointer against this origin, so a stale one puts every block's
        // hover target a panel-width away from the block. Observe the canvas
        // itself and the miss goes away.
        const canvas = containerRef.current?.querySelector(GRID_CANVAS)
        // This view may live in a pop-out: observe from ITS window (a
        // ResizeObserver from another realm never reports).
        const win = hostWin as typeof window
        const observer = new win.ResizeObserver(update)
        if (canvas) observer.observe(canvas)
        win.addEventListener('resize', update)
        win.addEventListener('scroll', update, true)
        return () => {
            observer.disconnect()
            win.removeEventListener('resize', update)
            win.removeEventListener('scroll', update, true)
        }
    }, [grid, hostWin])

    const isActive = globalStore.activeViewId === viewId
    return (
        <div
            onPointerDownCapture={() => globalStore.setActiveViewId(viewId)}
            style={{
                display: 'flex',
                flexDirection: 'column',
                flex: 1,
                minWidth: 0,
                height: '100%',
                borderLeft: `1px solid ${tokens.color.line}`,
            }}
        >
            <div
                ref={containerRef}
                style={{flex: 1, minHeight: 0, position: 'relative'}}
            >
                <DiffLayer grid={grid} sheetIdx={activeSheet} />
                {session && (
                    <InlineCellEditor
                        eventSource={session}
                        grid={grid}
                        viewId={viewId}
                        sheetIdx={activeSheet}
                        sheetName={dataSvc.getSheetNameByIdx(activeSheet)}
                        dataSvc={dataSvc}
                        containerRef={containerRef}
                        editingRef={editingRef}
                        onSelectionChange={syncEditorSelection}
                        setViewSheet={(idx) => {
                            setActiveSheet(idx)
                            sessionRef.current?.setCurrentSheetIndex(idx)
                        }}
                    />
                )}
                <ViewOverlayLayer
                    grid={grid}
                    activeSheet={activeSheet}
                    canvasStartX={canvasPos.x}
                    canvasStartY={canvasPos.y}
                    navigateToCell={navigateToCell}
                    goToCell={goToCell}
                    selectedData={selectedData}
                />
                <ActiveViewBadge active={isActive} />
            </div>
            <CanvasContextMenu
                subscribe={subscribeContextMenu}
                dataSvc={dataSvc}
                getActiveSheet={getActiveSheet}
                setSelection={setSelection}
                setActiveSheet={setViewSheet}
                subscribeShortcut={subscribeShortcut}
                clipboard={session}
                getGrid={getGrid}
            />
            <HyperlinkDialog
                dataSvc={dataSvc}
                target={linkTarget}
                onClose={() => setLinkTarget(null)}
            />
            <SheetsTabComponent
                shortcutSource={session}
                activeSheet={activeSheet}
                activeSheet$={(idx) => {
                    setActiveSheet(idx)
                    sessionRef.current?.setCurrentSheetIndex(idx)
                }}
                grid={grid}
                // This pane keeps its own selection, so its strip reports that
                // one rather than the main view's.
                selectedData={selectedData}
            />
        </div>
    )
})
