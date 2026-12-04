/**
 * logisheets-formula-editor/inline
 *
 * Framework-agnostic in-cell editor controller — the glue that turns
 * `logisheets-engine` + the formula editor into a drop-in editable grid, with
 * no React (or any framework). Mirrors the engine's imperative model:
 *
 *   const ed = createInlineCellEditor({ container, eventSource: session, dataService, ... })
 *   session.on('gridChange', (g) => ed.setGrid(g))
 *   // ...later
 *   ed.destroy()
 *
 * It listens for the view's `startEdit` / `selectionChange` / `invalidFormula`
 * events, opens a {@link createFormulaEditor} positioned over the target cell,
 * handles commit / cancel / validation, inserts cell references as the user
 * clicks around during a formula edit, repositions on scroll, and paints
 * reference-highlight overlays. App-specific concerns (committing a value,
 * edit permissions, the invalid-formula UI) are injected as callbacks.
 *
 * This entry depends on `logisheets-engine` (peer) for the grid geometry,
 * event types, and selection helpers; the package core/root stay engine-free.
 * The root app wraps it in src/components/spreadsheet-view/inline-cell-editor.tsx
 * and implements `FormulaCoordinator` in src/core/formula-edit-coordinator.ts.
 *
 * Rows / cols / sheet indices throughout are 0-based engine indices.
 */

import {
    createFormulaEditor,
    type FormulaEditMode,
    type FormulaEditorHandle,
} from './editor'
import {createEngineFormulaSource, type EngineFormulaServices} from './engine'
import {builtinFormulaFunctions} from './functions'
import {measureText} from './utils'
import {
    getCellRefColor,
    type FormulaEditorConfig,
    type FormulaFunction,
} from './types'
import {
    getCellRect,
    isCellInGridWindow,
    getReferenceHighlightRects,
    getReferenceString,
    qualifyReference,
    buildSelectedDataFromCell,
    isErrorMessage,
} from 'logisheets-engine'
import type {
    Grid,
    SelectedData,
    Session,
    FormulaCellRef,
} from 'logisheets-engine'

/** A rectangle of cells, 0-based and inclusive. */
export interface CellSpan {
    startRow: number
    startCol: number
    endRow: number
    endCol: number
}

/**
 * A single in-progress formula edit, registered with a {@link FormulaCoordinator}
 * so OTHER views can feed it references (Excel "point mode" across sheets/views).
 */
export interface FormulaEditEntry {
    /** Stable id of the view that owns this edit. */
    readonly viewId: string
    /** Sheet index the cell being edited lives on. */
    getEditSheetIdx(): number
    /** Display reference of the edited cell, e.g. "Sheet1!B2". */
    getCellRef(): string
    /** Current (live) formula text. */
    getText(): string
    /** Insert a reference for a selection made in `sourceSheetIdx`. */
    insertExternalRef(sourceSheetIdx: number, data: SelectedData): void
    /**
     * The references in the live text, for views to highlight. An edit with
     * no canvas of its own (the formula bar) relies on this to be seen; call
     * `notifyChange` when they change.
     */
    getCellRefs?(): readonly FormulaCellRef[]
    /** The cell the edit writes to. */
    getEditCell?(): {
        sheetIdx: number
        sheetName: string
        row: number
        col: number
    } | null
    /**
     * Give the edit up to another editor that carries it on (the formula bar,
     * clicked mid-edit, as in Excel): close without committing and without
     * taking focus. The taker reads `getText` and `getEditCell` first.
     */
    handOver?(): void
    /** Refocus the editor (e.g. after a sheet tab grabbed focus) so Enter
     *  keeps committing. */
    focus(): void
    /** Commit / cancel the edit (for the cross-sheet reminder's buttons). */
    commit(): void
    cancel(): void
}

/**
 * App-provided coordinator that tracks the one active formula edit across all
 * views, so any view's cell click routes a reference to it instead of
 * committing, and sheet tabs / other canvases know not to steal focus.
 */
export interface FormulaCoordinator {
    /** Called when an edit enters formula mode (text starts with '='). */
    setActive(entry: FormulaEditEntry): void
    /**
     * Called when that edit leaves formula mode or finishes. Implementations
     * should ignore an entry that is no longer the active one.
     */
    clear(entry: FormulaEditEntry): void
    getActive(): FormulaEditEntry | null
    isFormulaEditing(): boolean
    /** Notify that the active entry's live text changed (for the reminder). */
    notifyChange?(entry: FormulaEditEntry): void
    /**
     * Hear of every setActive / clear / notifyChange. Views use it to redraw
     * the active edit's reference highlights. Returns the unsubscribe.
     */
    subscribe?(listener: () => void): () => void
}

export interface InlineCellEditorOptions {
    /** Element the editor + highlight overlays mount into (the view's canvas
     *  container; also the positioning origin and refocus target). */
    container: HTMLElement
    /** Emits startEdit / selectionChange / invalidFormula for this view
     *  (an engine `Session`, or the `Engine` itself for the main view). */
    eventSource: Pick<Session, 'on' | 'off'>
    /**
     * Engine data service — `getWorkbook()` (display units + point-mode
     * navigation), `checkFormula()`, and `getSheetNameByIdx()` for qualifying
     * cross-sheet refs.
     */
    dataService: EngineFormulaServices
    /** Stable id of the view that owns this editor (cross-view routing). */
    viewId: string
    /** This view's CURRENT sheet index (read fresh; changes as tabs switch). */
    getViewSheetIdx: () => number
    /** Current sheet name (read fresh; used for local cell-ref coloring). */
    getSheetName: () => string
    /** Commit a cell value (the host's input/ops layer). The return value is
     *  awaited but otherwise ignored, so `void`/any Promise is fine. `text` is
     *  trimmed; a formula has already passed `checkFormula`. A rejection
     *  propagates and leaves the editor open. */
    inputCell: (
        sheetIdx: number,
        row: number,
        col: number,
        text: string
    ) => unknown
    /** Move the view's selection (e.g. after committing). */
    setSelection: (data: SelectedData) => void
    /**
     * Scroll a cell into view without selecting it. Arrows in point mode use
     * it: the selection stays on the edited cell, as in Excel, and only the
     * reference highlight moves. Without it a pointed cell past the edge of
     * the view is not scrolled to.
     */
    revealCell?: (row: number, col: number) => void
    /**
     * Fill `dst` from `src` the way the fill handle does: formula references
     * shift per cell, a single value is copied. Ctrl/⌘+Enter uses it to put
     * the entry into every selected cell; without it Ctrl/⌘+Enter commits
     * only the edited cell.
     */
    fill?: (sheetIdx: number, src: CellSpan, dst: CellSpan) => unknown
    /** Switch the view to a sheet — used to return to the edited cell's sheet
     *  after committing a formula built from another sheet. */
    setViewSheet?: (sheetIdx: number) => void
    /** Cross-view formula-edit coordinator (Excel point mode across views). */
    coordinator?: FormulaCoordinator
    /** Initial grid; keep updated via {@link InlineCellEditorHandle.setGrid}. */
    grid?: Grid | null
    /** Header panel offsets (engine config leftTopWidth/Height). Default 32/24. */
    origin?: {x: number; y: number}
    /** Permission gate before opening. Default: always editable. */
    canEdit?: (
        sheetIdx: number,
        row: number,
        col: number,
        grid: Grid
    ) => boolean
    /**
     * Called instead of opening the editor when {@link canEdit} refuses.
     * Without it a keystroke on a read-only cell does nothing at all, which
     * reads as a broken grid rather than a locked one — hosts use this to say
     * why. Default: no-op.
     */
    onEditRefused?: (sheetIdx: number, row: number, col: number) => void
    /** Autocomplete / signature functions. Default: bundled built-ins. */
    formulaFunctions?: FormulaFunction[]
    /**
     * Maps a reference index to a CSS color for the grid overlays. Default:
     * built-in palette. The in-editor text highlight always uses the built-in
     * palette, so a custom mapping makes the two disagree.
     */
    getHighlightColor?: (index: number) => string
    /** Base editor config (merged over the in-cell defaults). */
    editorConfig?: FormulaEditorConfig
    /**
     * Called when a committed formula fails validation (the editor stays
     * open), and on the event source's `invalidFormula` event.
     */
    onInvalidFormula?: () => void
    /**
     * Reports whether an editor is open (so the canvas can avoid stealing
     * focus). `false` is also reported by `destroy()`, open editor or not.
     */
    onEditingChange?: (editing: boolean) => void
    /** Bumped after commits / selection moves so dependents re-read content. */
    onContentChanged?: () => void
    /**
     * Override point-mode arrow handling. By default, arrows / Ctrl+Arrow while
     * editing a formula move the grid selection (via the engine's cell
     * navigation) so a reference is inserted — the keyboard analogue of clicking
     * a cell. Provide this to replace that behavior. Return `true` to consume
     * the key, `false` to let it move the text caret.
     */
    onArrowKey?: (
        direction: 'up' | 'down' | 'left' | 'right',
        modifiers: {ctrl: boolean; shift: boolean}
    ) => boolean
}

/** Handle returned by {@link createInlineCellEditor}. */
export interface InlineCellEditorHandle {
    /** Call on every grid change/render: repositions the editor and repaints
     *  highlights (parks the editor off-screen if its cell scrolled away). */
    setGrid(grid: Grid | null): void
    isEditing(): boolean
    /** Editing and the text starts with '=' (i.e. point mode is on). */
    isEditingFormula(): boolean
    /**
     * Unsubscribe from the event source and close any open edit WITHOUT
     * committing it. Call when the view is torn down.
     */
    destroy(): void
}

interface EditCtx {
    sheetName: string
    /** Sheet the edited cell lives on (captured at edit start; independent of
     *  the view's current sheet, which may change while editing a formula). */
    sheetIdx: number
    row: number
    col: number
    position: {x: number; y: number; width: number; height: number}
}

const MEASURE_FONT = '13px Consolas, Monaco, "Courier New", monospace'

/** Where an arrow that commits the entry moves the selection. */
const ARROW_STEP = {
    up: {row: -1, col: 0},
    down: {row: 1, col: 0},
    left: {row: 0, col: -1},
    right: {row: 0, col: 1},
} as const

/**
 * Wire an in-cell formula editor to one engine view. Subscribes to
 * `eventSource` immediately; nothing is mounted until a `startEdit` arrives.
 *
 * The host must keep the grid current via `setGrid` — `startEdit` is ignored
 * while no grid is known, and positions / highlights go stale otherwise.
 * Commit runs on Enter, on blur of a plain-text edit, or when the selection
 * moves to another cell; a formula edit is not committed on blur (point mode)
 * and a failing `checkFormula` keeps it open. Escape cancels.
 */
export function createInlineCellEditor(
    options: InlineCellEditorOptions
): InlineCellEditorHandle {
    const {
        container,
        eventSource,
        dataService,
        viewId,
        getViewSheetIdx,
        getSheetName,
        inputCell,
        setSelection,
        revealCell,
        fill,
        setViewSheet,
        coordinator,
        origin = {x: 32, y: 24},
        canEdit = () => true,
        onEditRefused,
        formulaFunctions = builtinFormulaFunctions,
        getHighlightColor = getCellRefColor,
        editorConfig,
        onInvalidFormula,
        onEditingChange,
        onContentChanged,
        onArrowKey,
    } = options

    let grid: Grid | null = options.grid ?? null
    // The view's own selection (not point-mode references), so Ctrl/⌘+Enter
    // knows which cells the entry goes into.
    let viewSelection: SelectedData | null = null
    let editing = false
    let ctx: EditCtx | null = null
    let editorHandle: FormulaEditorHandle | null = null
    let cellRefs: readonly FormulaCellRef[] = []
    let prevInsertion: {text: string; startPos: number} | null = null
    let inserting = false
    let editorText = ''
    let lastRef = ''
    // Point-mode: the cell the arrow keys are currently "pointing" at. Starts at
    // the edited cell and moves with each arrow; reset when the user types.
    let pointCell: {row: number; col: number} | null = null
    // Whether this editor is currently registered with the coordinator as the
    // active formula edit (true only while in formula "point" mode).
    let registered = false

    let wrapperEl: HTMLDivElement | null = null
    const highlightEls: HTMLDivElement[] = []

    const source = createEngineFormulaSource(dataService, {
        formulaFunctions,
        onCellRefs: (refs) => {
            cellRefs = refs as readonly FormulaCellRef[]
            renderHighlights()
            // Other views draw them too, from the coordinator.
            if (registered) coordinator?.notifyChange?.(coordinatorEntry)
        },
    })

    function isEditingFormula(): boolean {
        return editing && editorText.trim().startsWith('=')
    }

    function focusCanvas() {
        const canvas = container.querySelector('canvas') as HTMLElement | null
        canvas?.focus({preventScroll: true})
    }

    function clearHighlights() {
        for (const el of highlightEls) el.remove()
        highlightEls.length = 0
    }

    /**
     * The references to highlight: this view's own edit's, or else those of
     * the active edit in another view or in the formula bar, so pointing
     * from anywhere shows on every canvas.
     */
    function shownRefs(): readonly FormulaCellRef[] {
        let refs: readonly FormulaCellRef[]
        let editSheet: number
        if (editing && ctx) {
            refs = cellRefs
            editSheet = ctx.sheetIdx
        } else {
            const active = coordinator?.getActive()
            if (!active?.getCellRefs) return []
            refs = active.getCellRefs()
            editSheet = active.getEditSheetIdx()
        }
        // A reference without a sheet means the edited cell's sheet; on any
        // other sheet only the qualified ones belong.
        return getViewSheetIdx() === editSheet
            ? refs
            : refs.filter((r) => r.sheet1 !== undefined)
    }

    function renderHighlights() {
        clearHighlights()
        if (!grid) return
        const rects = getReferenceHighlightRects(
            shownRefs(),
            grid,
            getSheetName(),
            {
                originX: origin.x,
                originY: origin.y,
            }
        )
        for (const r of rects) {
            const el = document.createElement('div')
            el.className = 'logisheets-ref-highlight'
            el.style.cssText = `position:absolute;pointer-events:none;opacity:0.3;z-index:0;left:${
                r.x
            }px;top:${r.y}px;width:${r.width}px;height:${
                r.height
            }px;background-color:${getHighlightColor(r.colorIndex)};`
            container.appendChild(el)
            highlightEls.push(el)
        }
    }

    function applyWrapperPosition() {
        if (!wrapperEl || !ctx) return
        wrapperEl.style.left = `${ctx.position.x}px`
        wrapperEl.style.top = `${ctx.position.y}px`
        wrapperEl.style.height = `${ctx.position.height}px`
    }

    function autoExpand(value: string) {
        if (!wrapperEl || !ctx) return
        const textWidth = measureText(value, MEASURE_FONT) + 20
        wrapperEl.style.width = `${Math.max(ctx.position.width, textWidth)}px`
    }

    function handleChange(value: string) {
        editorText = value
        autoExpand(value)
        // Manual typing clears the replace-tracking (and the point-mode anchor,
        // so the next arrow starts a fresh pick); a programmatic reference
        // insertion sets `inserting` first so this doesn't clear it.
        if (!inserting) {
            prevInsertion = null
            pointCell = null
            lastRef = ''
        }
        inserting = false
        // Entering/leaving formula mode (toggling the leading `=`) flips
        // coordinator registration; also pushes live text to the reminder.
        updateFormulaRegistration()
    }

    function insertReference(ref: string) {
        if (!editorHandle) return
        const cursorPos = editorHandle.getCursorPosition()
        inserting = true
        if (prevInsertion) {
            editorHandle.replaceRange(
                prevInsertion.startPos,
                prevInsertion.startPos + prevInsertion.text.length,
                ref
            )
        } else {
            editorHandle.insertText(ref)
        }
        prevInsertion = {
            text: ref,
            startPos: prevInsertion?.startPos ?? cursorPos,
        }
    }

    /**
     * Turn a selection made in `sourceSheetIdx` into a reference and insert it,
     * qualifying with the sheet name when it differs from the edited cell's
     * sheet (e.g. `Sheet2!A1`). Dedupes and replaces the previous insertion so
     * clicking around swaps a single ref rather than appending.
     */
    function applySelectionAsRef(sourceSheetIdx: number, data: SelectedData) {
        if (!ctx) return
        const body = getReferenceString(data)
        if (!body) return
        const ref =
            sourceSheetIdx === ctx.sheetIdx
                ? body
                : qualifyReference(
                      body,
                      dataService.getSheetNameByIdx(sourceSheetIdx)
                  )
        if (ref === lastRef) return
        lastRef = ref
        insertReference(ref)
    }

    /** The caret sits right after the reference the last point wrote. */
    function isPointing(): boolean {
        if (!prevInsertion || !editorHandle) return false
        const {startPos, text} = prevInsertion
        return editorHandle.getCursorPosition() === startPos + text.length
    }

    // Point moves in flight, run in order; see movePoint.
    let pointMoves: Promise<void> = Promise.resolve()

    /**
     * Default point-mode arrow handling: move the pointed cell one step (or to
     * the data boundary with Ctrl) and insert its reference — the keyboard
     * analogue of clicking a cell. Returns synchronously (the key is consumed);
     * the engine round-trip + ref insertion follow.
     */
    function movePoint(
        dir: 'up' | 'down' | 'left' | 'right',
        mod: {ctrl: boolean; shift: boolean}
    ): boolean {
        if (!ctx || !isEditingFormula()) return false
        // One after another: each move starts from the cell the previous one
        // reached, which a quick second press (or key repeat) would otherwise
        // read before the engine answered, and so lose.
        pointMoves = pointMoves
            .then(() => applyPointMove(dir, mod.ctrl))
            .catch(() => {})
        return true
    }

    async function applyPointMove(
        dir: 'up' | 'down' | 'left' | 'right',
        ctrl: boolean
    ) {
        if (!ctx) return
        const sheetIdx = getViewSheetIdx()
        const from = pointCell ?? {row: ctx.row, col: ctx.col}
        const params = {
            sheetIdx,
            rowIdx: from.row,
            colIdx: from.col,
            direction: dir,
        }
        const wb = dataService.getWorkbook()
        const resp = ctrl
            ? await wb.getDataBoundary(params)
            : await wb.getNextVisibleCell(params)
        // No cell in that direction (edge / no boundary): keep the key consumed
        // but do nothing.
        if (!resp || isErrorMessage(resp)) return
        const {x: col, y: row} = resp as {x: number; y: number}
        pointCell = {row, col}
        // The selection stays on the edited cell; the reference highlight
        // marks the pointed one. Moving the selector here left it behind on a
        // cell whose reference Backspace had already removed.
        applySelectionAsRef(
            sheetIdx,
            buildSelectedDataFromCell(row, col, 'none')
        )
        revealCell?.(row, col)
        onContentChanged?.()
    }

    // Identity handed to the coordinator so other views can feed refs to this
    // edit and the reminder can read its live target/text.
    const coordinatorEntry: FormulaEditEntry = {
        viewId,
        getEditSheetIdx: () => ctx?.sheetIdx ?? -1,
        getCellRef: () => {
            if (!ctx) return ''
            const body = getReferenceString(
                buildSelectedDataFromCell(ctx.row, ctx.col, 'none')
            )
            return qualifyReference(body, ctx.sheetName)
        },
        getText: () => editorText,
        insertExternalRef: (srcIdx, data) => applySelectionAsRef(srcIdx, data),
        getCellRefs: () => cellRefs,
        getEditCell: () =>
            ctx
                ? {
                      sheetIdx: ctx.sheetIdx,
                      sheetName: ctx.sheetName,
                      row: ctx.row,
                      col: ctx.col,
                  }
                : null,
        handOver: () => finishEditing(),
        focus: () => editorHandle?.focus(),
        commit: () => commitEdit(editorText, true),
        cancel: () => cancelEdit(),
    }

    /**
     * Register / unregister with the coordinator as formula "point" mode
     * toggles (text starts with `=`), and push live text while active.
     */
    function updateFormulaRegistration() {
        const nowFormula = isEditingFormula()
        if (nowFormula && !registered) {
            registered = true
            coordinator?.setActive(coordinatorEntry)
        } else if (!nowFormula && registered) {
            registered = false
            coordinator?.clear(coordinatorEntry)
        }
        if (registered) coordinator?.notifyChange?.(coordinatorEntry)
    }

    function teardownEditor() {
        editorHandle?.destroy()
        editorHandle = null
        wrapperEl?.remove()
        wrapperEl = null
    }

    function finishEditing() {
        if (registered) {
            registered = false
            coordinator?.clear(coordinatorEntry)
        }
        editing = false
        ctx = null
        cellRefs = []
        prevInsertion = null
        inserting = false
        editorText = ''
        lastRef = ''
        pointCell = null
        teardownEditor()
        clearHighlights()
        onEditingChange?.(false)
    }

    function startEditing(
        row: number,
        col: number,
        initialText: string,
        mode: FormulaEditMode,
        cursorPosition: 'start' | 'end' = 'end'
    ) {
        if (!grid) return
        const editSheetIdx = getViewSheetIdx()
        if (!canEdit(editSheetIdx, row, col, grid)) {
            onEditRefused?.(editSheetIdx, row, col)
            return
        }
        if (editing) finishEditing()

        const position = getCellRect(grid, row, col, {
            originX: origin.x,
            originY: origin.y,
            defaultWidth: 100,
            defaultHeight: 25,
        })
        editorText = initialText
        ctx = {
            sheetName: getSheetName(),
            sheetIdx: editSheetIdx,
            row,
            col,
            position,
        }
        editing = true
        onEditingChange?.(true)

        wrapperEl = document.createElement('div')
        // Stable hook for hosts/tests to find the open in-cell editor.
        wrapperEl.className = 'logisheets-inline-cell-editor'
        // Typing here is typing into the grid: the engine keeps drawing the
        // selection as focused while the keyboard is in this editor.
        wrapperEl.dataset.gridInput = ''
        // Explicit, opaque box so the in-cell editor clearly stands out over
        // the grid (white fill, defined border + shadow, above everything).
        wrapperEl.style.cssText =
            'position:absolute;display:flex;align-items:center;box-sizing:border-box;' +
            'z-index:1000;background:#fff;overflow:hidden;' +
            'border:1px solid #4a90d9;box-shadow:0 1px 4px rgba(0,0,0,0.18);'
        container.appendChild(wrapperEl)
        const inner = document.createElement('div')
        inner.style.width = '100%'
        inner.style.boxSizing = 'border-box'
        wrapperEl.appendChild(inner)
        applyWrapperPosition()
        autoExpand(initialText)

        editorHandle = createFormulaEditor(inner, {
            getDisplayUnits: source.getDisplayUnits,
            formulaFunctions: source.formulaFunctions,
            sheetName: ctx.sheetName,
            defaultValue: initialText,
            initialCursorPosition: cursorPosition,
            mode,
            config: {
                fontSize: 12,
                lineHeight: 1.2,
                autoFocus: true,
                placeholder: '',
                showBorder: false,
                ...editorConfig,
            },
            style: {width: '100%', boxSizing: 'border-box'},
            onChange: handleChange,
            // While picking references for a formula (point mode), losing focus
            // — clicking a sheet tab, another view, the reminder — must NOT
            // commit (Excel behavior); only Enter / the reminder button do.
            // Plain-text edits still commit on blur.
            onBlur: (v) => {
                if (!isEditingFormula()) commitEdit(v, false)
            },
            // Enter commits and steps down, Shift+Enter up (Excel behavior).
            onSubmit: (v, shift) =>
                commitEdit(v, true, {row: shift ? -1 : 1, col: 0}),
            onSubmitAll: (v) => commitIntoSelection(v),
            onCancel: cancelEdit,
            // Point mode: default to moving the grid selection (host may override).
            onArrowKey: onArrowKey ?? movePoint,
            isPointing,
            // Enter mode away from a reference slot: commit and step that way.
            onArrowCommit: (dir, v) => commitEdit(v, true, ARROW_STEP[dir]),
        })

        // The initial text may already be a formula (user typed `=` to start),
        // so register point mode immediately.
        updateFormulaRegistration()
    }

    /**
     * `step` moves the selection that far from the edited cell after a
     * restoring commit (Enter: one row down, an arrow: one cell its way); the
     * default re-selects the cell. Resolves whether the value was committed
     * (an invalid formula is not).
     */
    async function commitEdit(
        value: string,
        restoreSelection = true,
        step = {row: 0, col: 0}
    ): Promise<boolean> {
        if (!ctx) return false
        const {row, col, sheetIdx: editSheetIdx} = ctx
        const newText = value.trim()
        if (newText.startsWith('=')) {
            const valid = await source.checkFormula(newText)
            if (!valid) {
                onInvalidFormula?.()
                return false
            }
        }
        await inputCell(editSheetIdx, row, col, newText)
        if (restoreSelection) {
            // If the user built the formula from another sheet, return to the
            // edited cell's sheet before selecting it (Excel behavior).
            if (getViewSheetIdx() !== editSheetIdx) setViewSheet?.(editSheetIdx)
            setSelection(
                buildSelectedDataFromCell(
                    Math.max(0, row + step.row),
                    Math.max(0, col + step.col),
                    'none'
                )
            )
        }
        finishEditing()
        onContentChanged?.()
        focusCanvas()
        return true
    }

    /**
     * Ctrl/⌘+Enter (Excel): commit, then fill the rest of the view's
     * selection from the edited cell — down its column, then that column out
     * to the right — so a formula's relative references shift per cell. The
     * selection stays put. Falls back to an in-place commit when the
     * selection is one cell, the edited cell is not its top-left corner, the
     * view has moved to another sheet, or the host gave no `fill`.
     */
    async function commitIntoSelection(value: string) {
        if (!ctx) return
        const {row, col, sheetIdx} = ctx
        const d = viewSelection?.data
        const r = d?.ty === 'cellRange' ? d.d : null
        const spans =
            !!fill &&
            !!r &&
            getViewSheetIdx() === sheetIdx &&
            Math.min(r.startRow, r.endRow) === row &&
            Math.min(r.startCol, r.endCol) === col &&
            (r.startRow !== r.endRow || r.startCol !== r.endCol)
        if (!spans || !r || !fill) {
            await commitEdit(value, true)
            return
        }
        const endRow = Math.max(r.startRow, r.endRow)
        const endCol = Math.max(r.startCol, r.endCol)
        if (!(await commitEdit(value, false))) return
        if (endRow > row)
            await fill(
                sheetIdx,
                {startRow: row, startCol: col, endRow: row, endCol: col},
                {startRow: row + 1, startCol: col, endRow, endCol: col}
            )
        if (endCol > col)
            await fill(
                sheetIdx,
                {startRow: row, startCol: col, endRow, endCol: col},
                {startRow: row, startCol: col + 1, endRow, endCol}
            )
        onContentChanged?.()
    }

    function cancelEdit() {
        finishEditing()
        focusCanvas()
    }

    // ---- Event wiring -----------------------------------------------------

    const onStartEdit = async (data: {
        row: number
        col: number
        initialText: string
        mode?: FormulaEditMode
    }) => {
        // Defer one microtask so the dblclick's 2nd mousedown doesn't blur the
        // freshly-opened editor (matches the app's prior behavior).
        await Promise.resolve()
        // A formula edit elsewhere (another view, the formula bar) is still
        // open: one edit at a time, or Enter commits the wrong one and the
        // open formula keeps the grid from taking the keyboard back.
        const active = coordinator?.getActive()
        if (active && active !== coordinatorEntry) return
        // An older engine sends no mode; `edit` (arrows move the caret) is the
        // mode that cannot commit or rewrite anything by surprise.
        startEditing(data.row, data.col, data.initialText, data.mode ?? 'edit')
    }

    const onSelectionChange = (data: SelectedData) => {
        // This view owns the active formula edit: insert the ref, qualifying by
        // this view's CURRENT sheet (which may differ from the edited cell's).
        if (isEditingFormula()) {
            applySelectionAsRef(getViewSheetIdx(), data)
            // Arrows after a click carry on from the clicked cell (Excel).
            const d = data.data
            if (d?.ty === 'cellRange' && prevInsertion) {
                pointCell = {row: d.d.startRow, col: d.d.startCol}
            }
            return
        }
        // Another view owns an active formula edit and this view has nothing of
        // its own open: feed it the ref (cross-session point mode). The
        // selection stays put, as in Excel; the ref's highlight is the
        // feedback. Don't commit.
        if (!editing) {
            const active = coordinator?.getActive()
            if (active && active !== coordinatorEntry) {
                active.insertExternalRef(getViewSheetIdx(), data)
                onContentChanged?.()
                return
            }
        }
        if (editing && ctx && data.data?.ty === 'cellRange') {
            const {startRow, startCol} = data.data.d
            if (startRow !== ctx.row || startCol !== ctx.col) {
                commitEdit(editorText, false)
            }
        }
        viewSelection = data
        setSelection(data)
        onContentChanged?.()
    }

    const onInvalid = () => onInvalidFormula?.()

    eventSource.on('startEdit', onStartEdit)
    eventSource.on('selectionChange', onSelectionChange)
    eventSource.on('invalidFormula', onInvalid)
    const unsubscribe = coordinator?.subscribe?.(renderHighlights)

    return {
        setGrid(next: Grid | null) {
            grid = next
            if (editing && ctx && grid) {
                // Park the in-cell editor off-screen when the view is showing a
                // different sheet than the edited cell (its coordinates might
                // coincide with a real cell there) — the reminder is the cue —
                // or when the cell has scrolled out of the window.
                if (
                    getViewSheetIdx() !== ctx.sheetIdx ||
                    !isCellInGridWindow(grid, ctx.row, ctx.col)
                ) {
                    ctx.position.x = -9999
                    ctx.position.y = -9999
                } else {
                    const {x, y} = getCellRect(grid, ctx.row, ctx.col, {
                        originX: origin.x,
                        originY: origin.y,
                    })
                    ctx.position.x = x
                    ctx.position.y = y
                }
                applyWrapperPosition()
            }
            renderHighlights()
        },
        isEditing: () => editing,
        isEditingFormula,
        destroy() {
            eventSource.off('startEdit', onStartEdit)
            eventSource.off('selectionChange', onSelectionChange)
            eventSource.off('invalidFormula', onInvalid)
            unsubscribe?.()
            finishEditing()
        },
    }
}
