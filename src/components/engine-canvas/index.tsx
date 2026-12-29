/**
 * EngineCanvas - React wrapper for logisheets-engine's Spreadsheet UI (the
 * MAIN view). Mounts the engine's default session, bridges its selection /
 * active-sheet / grid to React state, and layers the shared inline editor +
 * overlays on top. Secondary views use SpreadsheetView, which reuses the same
 * InlineCellEditor + ViewOverlayLayer building blocks.
 */

import {FC, useRef, useEffect, useState, useCallback} from 'react'
import {useEngine} from '@/core/engine/provider'
import type {Grid, SelectedData, SessionEventMap} from 'logisheets-engine'
import {
    buildSelectedDataFromCell,
    getSelectedCellRange,
} from 'logisheets-engine'
import {FindOverlay} from '@/components/find-dialog'
import {formulaEditCoordinator} from '@/core/formula-edit-coordinator'
import {ViewOverlayLayer} from '@/components/spreadsheet-view/view-overlay-layer'
import {InlineCellEditor} from '@/components/spreadsheet-view/inline-cell-editor'
import {DiffLayer} from '@/components/diff-layer'
import {CanvasContextMenu, type ContextMenuTrigger} from './canvas-context-menu'
import {useCraftInputInterception} from '@/core/craft-input/use-interception'
import {globalStore} from '@/store'
import {goToChange} from '@/components/temp-mode/go-to-change'
import {reaction} from 'mobx'
import {
    HyperlinkDialog,
    useFollowHyperlink,
    useFollowHyperlinkEvent,
    useInsertHyperlinkShortcut,
} from '@/components/hyperlink'
import {useClipboardNotices} from '@/components/clipboard'
import styles from './engine-canvas.module.scss'

// The grid's own canvas, not an overlay drawn over it (see DiffLayer).
const GRID_CANVAS = 'canvas:not([data-overlay])'

export interface EngineCanvasProps {
    selectedData: SelectedData
    selectedData$: (data: SelectedData) => void
    activeSheet: number
    activeSheet$: (sheet: number) => void
    selectedDataContentChanged$: (e: object) => void
    grid: Grid | null
    setGrid: (grid: Grid | null) => void
}

export const EngineCanvas: FC<EngineCanvasProps> = ({
    selectedData,
    selectedData$,
    activeSheet,
    activeSheet$,
    selectedDataContentChanged$,
    grid,
    setGrid,
}) => {
    const containerRef = useRef<HTMLDivElement>(null)
    const engine = useEngine()
    const dataSvc = engine.getDataService()
    const mountedRef = useRef(false)

    // Route this view's canvas input through the active craft (if any) before
    // the engine sees it. The Engine facade hit-tests the primary view.
    useCraftInputInterception(containerRef, engine, 'main')

    // Set by InlineCellEditor; read by the engine mount so the canvas doesn't
    // steal focus while an editor is open.
    const editingRef = useRef<() => boolean>(() => false)

    // The context-menu component reads live activeSheet / selection setters,
    // so route them through refs that stay current across renders.
    const activeSheetRef = useRef(activeSheet)
    activeSheetRef.current = activeSheet
    const setSelectionRef = useRef(selectedData$)
    setSelectionRef.current = selectedData$
    const getActiveSheet = useCallback(() => activeSheetRef.current, [])
    const getGrid = useCallback(() => engine.getGrid(), [engine])
    const setSelection = useCallback(
        (d: SelectedData) => setSelectionRef.current(d),
        []
    )

    // Find overlay (Ctrl/⌘+F). The engine emits `find`; we own the UI.
    const [findOpen, setFindOpen] = useState(false)
    const [findReplace, setFindReplace] = useState(false)
    const selectedDataRef = useRef(selectedData)
    selectedDataRef.current = selectedData
    useEffect(() => {
        const openFind = () => {
            setFindReplace(false)
            setFindOpen(true)
        }
        engine.on('find', openFind)
        return () => engine.off('find', openFind)
    }, [engine])
    // The toolbar's Find button and Ctrl+H (from any view) raise a store
    // request rather than a keystroke. Subscribed with a reaction: this
    // component is not an observer, so reading the counter during render only
    // worked when something else happened to re-render it — in Chromium the
    // clicked button took focus and did; in WebKit (the desktop app) buttons
    // don't, and the Find button did nothing.
    useEffect(
        () =>
            reaction(
                () => globalStore.findRequest,
                () => {
                    setFindReplace(globalStore.findReplace)
                    setFindOpen(true)
                }
            ),
        []
    )
    const getActiveCell = useCallback(() => {
        const r = getSelectedCellRange(selectedDataRef.current)
        return r ? {row: r.startRow, col: r.startCol} : null
    }, [])
    const navigateToCell = useCallback(
        (row: number, col: number) =>
            setSelectionRef.current(
                buildSelectedDataFromCell(row, col, 'none')
            ),
        []
    )
    // Ctrl/⌘+click on a link cell: the engine emits `followHyperlink`.
    const activeSheetSetterRef = useRef(activeSheet$)
    activeSheetSetterRef.current = activeSheet$
    const setActiveSheet = useCallback(
        (idx: number) => activeSheetSetterRef.current(idx),
        []
    )
    const followLink = useFollowHyperlink({
        dataSvc,
        setActiveSheet,
        setSelection,
    })
    useFollowHyperlinkEvent(engine, followLink)
    // Select a cell on any sheet: a trace's tag leads to another sheet.
    const goToCell = useCallback(
        (sheetIdx: number, row: number, col: number) =>
            goToChange(
                {sheetIdx, row, col},
                activeSheetRef.current,
                setActiveSheet,
                setSelection
            ),
        [setActiveSheet, setSelection]
    )
    // Ctrl/⌘+K: insert or edit the link on the active cell.
    const [linkTarget, setLinkTarget] = useInsertHyperlinkShortcut(engine)
    useClipboardNotices(engine)
    // The engine renders no menu — it emits `contextMenu`; the host menu below
    // subscribes here.
    const subscribeContextMenu = useCallback(
        (cb: (e: ContextMenuTrigger) => void) => {
            engine.on('contextMenu', cb)
            return () => engine.off('contextMenu', cb)
        },
        [engine]
    )
    const subscribeShortcut = useCallback(
        (cb: (e: SessionEventMap['shortcutIntent']) => void) => {
            engine.on('shortcutIntent', cb)
            return () => engine.off('shortcutIntent', cb)
        },
        [engine]
    )

    // Mount the engine UI (default session)
    useEffect(() => {
        if (!containerRef.current || mountedRef.current) return
        engine.mount(containerRef.current, {
            showSheetTabs: false, // We use our own SheetsTabComponent
            showScrollbars: true,
            // Don't steal focus while THIS view is editing, or while ANY view
            // has an open formula edit (so clicking cells here points into it).
            getIsEditingFormula: () =>
                editingRef.current() ||
                formulaEditCoordinator.isFormulaEditing(),
        })
        mountedRef.current = true
        return () => {
            engine.unmount()
            mountedRef.current = false
        }
    }, [engine])

    // Sync active sheet changes from engine → React state
    useEffect(() => {
        const handleActiveSheetChange = (sheet: number) => activeSheet$(sheet)
        engine.on('activeSheetChange', handleActiveSheetChange)
        return () => engine.off('activeSheetChange', handleActiveSheetChange)
    }, [engine, activeSheet$])

    // Sync grid changes from engine → React state
    useEffect(() => {
        const handleGridChange = (g: Grid | null) => setGrid(g)
        engine.on('gridChange', handleGridChange)
        return () => engine.off('gridChange', handleGridChange)
    }, [engine, setGrid])

    // Sync React activeSheet → engine (external changes, e.g. sheet tabs)
    useEffect(() => {
        if (engine.getCurrentSheetIndex() !== activeSheet) {
            engine.setCurrentSheetIndex(activeSheet)
        }
    }, [engine, activeSheet])

    // Sync React selection → engine (external changes). By identity, not
    // content: an echo of the engine's own selection is the very object it
    // emitted, while a jump (name box, Go To, a craft, a link) builds a new
    // one — and must reach the engine even when it names the cell already
    // selected, because selecting is what gives the grid the keyboard.
    useEffect(() => {
        if (engine.getSelection() !== selectedData) {
            engine.setSelection(selectedData)
        }
    }, [engine, selectedData])

    // Track canvas position (viewport coords) for the overlay layer's hover.
    const [canvasPos, setCanvasPos] = useState({x: 0, y: 0})
    useEffect(() => {
        const updateCanvasPos = () => {
            const canvas = containerRef.current?.querySelector(GRID_CANVAS)
            if (!canvas) return
            const rect = canvas.getBoundingClientRect()
            setCanvasPos((prev) =>
                prev.x === rect.left && prev.y === rect.top
                    ? prev
                    : {x: rect.left, y: rect.top}
            )
        }
        updateCanvasPos()
        // `resize` and `scroll` alone miss the common case: a side panel
        // opening does not resize the window and does not scroll anything, it
        // just makes the canvas narrower. The overlay layer hit-tests the
        // pointer against this origin, so a stale one puts every block's
        // hover target a panel-width away from the block. Observe the canvas
        // itself and the miss goes away.
        const canvas = containerRef.current?.querySelector(GRID_CANVAS)
        const observer = new ResizeObserver(updateCanvasPos)
        if (canvas) observer.observe(canvas)
        window.addEventListener('resize', updateCanvasPos)
        window.addEventListener('scroll', updateCanvasPos)
        return () => {
            observer.disconnect()
            window.removeEventListener('resize', updateCanvasPos)
            window.removeEventListener('scroll', updateCanvasPos)
        }
    }, [])

    return (
        <div ref={containerRef} className={styles.host}>
            <DiffLayer grid={grid} sheetIdx={activeSheet} />
            <InlineCellEditor
                eventSource={engine}
                grid={grid}
                viewId="main"
                sheetIdx={activeSheet}
                sheetName={dataSvc.getSheetNameByIdx(activeSheet)}
                dataSvc={dataSvc}
                containerRef={containerRef}
                editingRef={editingRef}
                onSelectionChange={selectedData$}
                setViewSheet={activeSheet$}
                onContentChanged={() => selectedDataContentChanged$({})}
            />
            {/* Block + craft overlays (clip to this view) */}
            <ViewOverlayLayer
                grid={grid}
                activeSheet={activeSheet}
                canvasStartX={canvasPos.x}
                canvasStartY={canvasPos.y}
                navigateToCell={navigateToCell}
                goToCell={goToCell}
                selectedData={selectedData}
            />
            <CanvasContextMenu
                subscribe={subscribeContextMenu}
                dataSvc={dataSvc}
                getActiveSheet={getActiveSheet}
                setSelection={setSelection}
                setActiveSheet={setActiveSheet}
                subscribeShortcut={subscribeShortcut}
                clipboard={engine.getDefaultSession()}
                getGrid={getGrid}
            />
            <HyperlinkDialog
                dataSvc={dataSvc}
                target={linkTarget}
                onClose={() => setLinkTarget(null)}
            />
            <FindOverlay
                open={findOpen}
                // The find bar kept the keyboard while it moved the
                // selection; hand it back to the grid with the bar.
                onClose={() => {
                    setFindOpen(false)
                    engine.focus()
                }}
                engine={engine}
                sheetIdx={activeSheet}
                getActiveCell={getActiveCell}
                onNavigate={navigateToCell}
                replaceMode={findReplace}
            />
        </div>
    )
}

export default EngineCanvas
