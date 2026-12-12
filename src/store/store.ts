import {makeObservable, observable, observableRef, action, computed} from 'mobx'
import {createContext} from 'react'
import {SelectedData} from 'logisheets-engine'
import type {
    CellLayout,
    TempBlockChange,
    TempPropChange,
    TempCellChange,
    TempLineChange,
    TempStatusDiff,
    TempStepInfo,
    HistoryInfo,
} from 'logisheets-web'
import {
    lineMarks,
    reviewPlaces,
    type LineMark,
    type ReviewPlace,
    type ViewWindow,
} from '@/components/temp-mode/review-model'

/** What one history list's steps changed, ready for the panel. */
export interface HistoryDetail {
    places: readonly ReviewPlace[]
    /** Changes with no place left: a deleted sheet, a constant name. */
    gone: readonly TempPropChange[]
}

export function historyDetail(d: TempStatusDiff): HistoryDetail {
    return {
        places: reviewPlaces(d.cells, lineMarks(d.lines), d.blocks, d.props),
        gone: d.props.filter(
            (p) => p.sheetIdx === undefined || p.sheetIdx === null
        ),
    }
}

/** Persisted choice: route Watson's edits through temp mode for review. */
const KEY_REVIEW_AI_EDITS = 'logisheets.reviewAiEdits'
/** Persisted choice: mark temp-mode changes on the grid. */
const KEY_SHOW_TEMP_CHANGES = 'logisheets.showTempChanges'

/**
 * How a temp-mode review ended, as Watson relays it to the model so the next
 * turn knows which of its edits are really in the workbook.
 */
export interface TempReviewOutcome {
    /** Bumped on every report, so an observer sees two equal outcomes twice. */
    seq: number
    kind: 'commit' | 'discard' | 'rollback'
    /** Steps that remain (committed, or still on the branch after a rollback). */
    kept: readonly TempStepInfo[]
    /** Steps thrown away. */
    dropped: readonly TempStepInfo[]
}

/**
 * The selection context of whichever view is currently active. The single
 * top edit bar reads/writes through this, so typing a value or formula lands
 * in the view the user last focused (highlighted), not always the main view.
 */
export interface ActiveViewContext {
    selectedData: SelectedData
    /** Active view's current sheet index. */
    sheetIdx: number
    /**
     * Move the active view's selection (e.g. after committing with Enter).
     * Selecting also gives that view the keyboard.
     */
    setSelection: (d: SelectedData) => void
    /** Give the active view the keyboard without moving its selection. */
    focus: () => void
}

/** View id of the pop-out window's view (see `popoutWindow`). */
export const POPOUT_VIEW_ID = 'popout'

export class GlobalStore {
    constructor() {
        makeObservable(this, {
            isTempMode: observable,
            tempModeOpenedBy: observable,
            reviewAiEdits: observable,
            tempReviewOutcome: observableRef,
            tempReviewPanelOpen: observable,
            tempSteps: observableRef,
            history: observableRef,
            spanKey: observable,
            spanSteps: observableRef,
            historyDetails: observableRef,
            historyExpanded: observableRef,
            toggleHistoryExpanded: action,
            resumeRequest: observableRef,
            requestResume: action,
            settleResume: action,
            historyRefreshes: observable,
            commitDialogOpen: observable,
            setCommitDialogOpen: action,
            refreshHistory: action,
            tempChanges: observableRef,
            tempLines: observableRef,
            tempBlocks: observableRef,
            tempProps: observableRef,
            tempBarSlot: observableRef,
            setTempBarSlot: action,
            tempLineMarks: computed,
            tempPlaces: computed,
            tempViewWindow: observableRef,
            setTempViewWindow: action,
            hoveredTempStep: observable,
            tempViewedStep: observable,
            focusedTempStep: computed,
            historyViewing: computed,
            pointedTempStep: observable,
            setPointedTempStep: action,
            showTempChanges: observable,
            setReviewAiEdits: action,
            requestTempReview: action,
            reportTempReview: action,
            setTempReviewPanelOpen: action,
            historyFocusTick: observable,
            focusHistory: action,
            setTempReviewData: action,
            setHoveredTempStep: action,
            setShowTempChanges: action,
            llmSetupRequests: observable,
            alwaysShowBlockInfo: observable,
            splitView: observable,
            popoutWindow: observableRef,
            activeViewId: observable,
            activeViewContext: observableRef,
            showGridlines: observable,
            showComments: observable,
            showFormulas: observable,
            cellLayouts: observableRef,
            pendingCommentCell: observableRef,
            findRequest: observable,
            findReplace: observable,
            saveRequest: observable,
            traceRequest: observableRef,
            traceResult: observableRef,
            linkRevision: observable,
            setTempMode: action,
            requestLlmSetup: action,
            setAlwaysShowBlockInfo: action,
            setSplitView: action,
            setPopoutWindow: action,
            setActiveViewId: action,
            setActiveViewContext: action,
            setShowGridlines: action,
            setShowComments: action,
            setShowFormulas: action,
            setCellLayouts: action,
            requestAddComment: action,
            clearPendingCommentCell: action,
            requestFind: action,
            requestSave: action,
            requestTrace: action,
            setTraceResult: action,
            clearTrace: action,
            bumpLinkRevision: action,
        })
    }

    /**
     * Temp mode: the workbook's review workspace. While it is on, every edit
     * — the user's, Watson's, a craft's — lands as a step on the engine's
     * temp branch, and nothing reaches the workbook until the user accepts
     * it. See the engine's `TempStatus`.
     */
    isTempMode = false

    /**
     * Who turned temp mode on: `'user'`, `'ai'` or `'craft:<id>'`. A craft
     * may end temp mode itself only when it opened it and every step on the
     * branch is its own (see the craft panel's workbook wrapper); anything
     * else is the user's to accept or throw away. `null` while off.
     */
    tempModeOpenedBy: string | null = null

    /**
     * `by` is recorded only when temp mode turns on — re-asserting it while
     * already on does not change who opened it.
     */
    setTempMode(v: boolean, by = 'user') {
        if (v && !this.isTempMode) this.tempModeOpenedBy = by
        if (!v) {
            this.tempModeOpenedBy = null
            this.tempSteps = []
            this.tempChanges = []
            this.tempLines = []
            this.tempBlocks = []
            this.hoveredTempStep = null
            this.tempViewedStep = null
            this.pointedTempStep = null
        }
        this.isTempMode = v
    }

    /**
     * Whether Watson's edits go through temp mode, so the user reviews them
     * before they land. On by default.
     */
    reviewAiEdits = readReviewAiEdits()

    setReviewAiEdits(v: boolean) {
        this.reviewAiEdits = v
        try {
            localStorage.setItem(KEY_REVIEW_AI_EDITS, v ? '1' : '0')
        } catch {
            // Private mode / quota: the choice just won't survive a reload.
        }
    }

    /**
     * Show the review panel — the toolbar's temp-mode button while there are
     * steps to decide on, or Watson's "review" link.
     */
    requestTempReview() {
        this.tempReviewPanelOpen = true
    }

    /** Whether the review panel (the step list, docked right) is open. */
    tempReviewPanelOpen = false

    setTempReviewPanelOpen(v: boolean) {
        this.tempReviewPanelOpen = v
        if (!v) this.hoveredTempStep = null
    }

    /**
     * Bumped to hand the keyboard to the history panel's timeline (opened by
     * its chord): the panel focuses it once it has rendered.
     */
    historyFocusTick = 0

    focusHistory() {
        this.historyFocusTick += 1
    }

    /**
     * The open review, as the engine reports it: its steps, oldest first, and
     * every cell that differs from the committed workbook (all sheets). Kept
     * here so the grid marks, the bar, the sheet tabs and the panel all read
     * the same snapshot. Refreshed by `useTempReviewSync`.
     */
    tempSteps: readonly TempStepInfo[] = []
    tempChanges: readonly TempCellChange[] = []
    /** Rows and columns the review inserted or removed. */
    tempLines: readonly TempLineChange[] = []

    /** Blocks the branch created, removed or moved. */
    tempBlocks: readonly TempBlockChange[] = []

    /** Sheets, merges, sizes and block settings the branch changed. */
    tempProps: readonly TempPropChange[] = []

    /**
     * Where the temp-mode bar goes: a place in the top bar, beside the
     * document actions. The bar is rendered by the grid's view (it needs the
     * grid) and portalled here; without a slot it floats over the grid.
     */
    tempBarSlot: HTMLElement | null = null

    setTempBarSlot(el: HTMLElement | null) {
        this.tempBarSlot = el
    }

    /**
     * The workbook's history as the engine reports it (`getHistory`): the
     * main steps, then the temp branch's. Refreshed by `useTempReviewSync`
     * while the history panel is open, temp mode is on, or a version is on
     * show; `null` otherwise.
     */
    history: HistoryInfo | null = null

    /** The step whose version is on show read-only, if an earlier one is. */
    get historyViewing(): number | null {
        return this.history?.viewing ?? null
    }

    /**
     * The list the grid's marks are read from, and its steps: the change
     * records name steps by index into it. `'pending'` for the temp branch,
     * `'main'` for the main history, `'g:<id>'` for a committed group's steps.
     */
    spanKey: string | null = null
    spanSteps: readonly TempStepInfo[] = []

    /**
     * What every step shown in the history panel changed, per list (keys as
     * `spanKey`): read over the WHOLE list, so a step the version on show has
     * not made yet — undone, or after the one viewed — still says what it
     * does. Places are where things sit after the list's last step.
     */
    historyDetails: ReadonlyMap<string, HistoryDetail> = new Map()

    /** Committed groups opened in the history panel, by step id. */
    historyExpanded: ReadonlySet<number> = new Set()

    toggleHistoryExpanded(id: number) {
        const next = new Set(this.historyExpanded)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        this.historyExpanded = next
    }

    /** The "commit as one step" dialog, from the bar or the history panel. */
    commitDialogOpen = false

    setCommitDialogOpen(v: boolean) {
        this.commitDialogOpen = v
    }

    /** Bumped to make `useTempReviewSync` read the history again. */
    historyRefreshes = 0

    refreshHistory() {
        this.historyRefreshes++
    }

    /**
     * A write made while an earlier version is on show, waiting for the user
     * to agree to drop everything after that version. See `requestResume`.
     */
    resumeRequest: {
        step: number
        resolve: (ok: boolean) => void
    } | null = null

    /**
     * Ask the user whether to carry on from the version on show — which
     * discards every later step. Resolves `false` if they decline, or if a
     * question is already open.
     */
    requestResume(step: number): Promise<boolean> {
        if (this.resumeRequest) return Promise.resolve(false)
        return new Promise((resolve) => {
            this.resumeRequest = {step, resolve}
        })
    }

    settleResume(ok: boolean) {
        const r = this.resumeRequest
        this.resumeRequest = null
        r?.resolve(ok)
    }

    /** The line runs as the grid marks them: removals at one gap merged. */
    get tempLineMarks(): readonly LineMark[] {
        return lineMarks(this.tempLines)
    }

    /**
     * What the main grid shows now, so the review panel can tell which steps
     * are entirely out of sight. Set by the content view as it scrolls.
     */
    tempViewWindow: ViewWindow | null = null

    setTempViewWindow(w: ViewWindow | null) {
        const o = this.tempViewWindow
        if (
            o === w ||
            (o &&
                w &&
                o.sheetIdx === w.sheetIdx &&
                o.r0 === w.r0 &&
                o.r1 === w.r1 &&
                o.c0 === w.c0 &&
                o.c1 === w.c1)
        )
            return
        this.tempViewWindow = w
    }

    /** Every stop of the review — cells and line marks — in reading order. */
    get tempPlaces(): readonly ReviewPlace[] {
        return reviewPlaces(
            this.tempChanges,
            this.tempLineMarks,
            this.tempBlocks,
            this.tempProps
        )
    }

    /**
     * The history as the engine reports it, and the changes the grid marks:
     * those of `spanSteps` (the list `spanKey`) up to the step on show, or
     * of the whole temp branch. No diff clears the changes.
     */
    setTempReviewData(
        history: HistoryInfo | null,
        span: {key: string; steps: readonly TempStepInfo[]} | null,
        diff: TempStatusDiff | null,
        viewedIdx: number | null,
        details: ReadonlyMap<string, TempStatusDiff> = new Map()
    ) {
        this.history = history
        this.historyDetails = new Map(
            [...details].map(([key, d]) => [key, historyDetail(d)])
        )
        this.tempSteps = history?.pending ?? []
        this.spanKey = span?.key ?? null
        this.spanSteps = span?.steps ?? []
        const steps = this.spanSteps
        this.tempChanges = diff?.cells ?? []
        this.tempLines = diff?.lines ?? []
        this.tempBlocks = diff?.blocks ?? []
        this.tempProps = diff?.props ?? []
        this.tempViewedStep = viewedIdx
        // A step rolled away cannot stay focused.
        if (
            this.hoveredTempStep !== null &&
            this.hoveredTempStep >= steps.length
        )
            this.hoveredTempStep = null
    }

    /**
     * The step the grid singles out: the one under the pointer in the review
     * panel. Its cells stay marked, the rest fade.
     */
    hoveredTempStep: number | null = null

    get focusedTempStep(): number | null {
        return this.hoveredTempStep
    }

    /**
     * The step whose version is on show, read-only, when an earlier one is
     * being viewed; `null` on the latest. The engine's word, re-read with the
     * changes (which are then those up to this step), so it cannot drift from
     * what the grid shows.
     */
    tempViewedStep: number | null = null

    setHoveredTempStep(idx: number | null) {
        this.hoveredTempStep = idx
    }

    /**
     * The step behind the changed cell under the pointer on the grid, so the
     * review panel can light that step's row. `null` off a change.
     */
    pointedTempStep: number | null = null

    setPointedTempStep(idx: number | null) {
        this.pointedTempStep = idx
    }

    /** Whether temp-mode changes are marked on the grid. On by default. */
    showTempChanges = readFlag(KEY_SHOW_TEMP_CHANGES, true)

    setShowTempChanges(v: boolean) {
        this.showTempChanges = v
        writeFlag(KEY_SHOW_TEMP_CHANGES, v)
    }

    /** The latest end of a review; see {@link TempReviewOutcome}. */
    tempReviewOutcome: TempReviewOutcome | null = null

    reportTempReview(outcome: Omit<TempReviewOutcome, 'seq'>) {
        this.tempReviewOutcome = {
            ...outcome,
            seq: (this.tempReviewOutcome?.seq ?? 0) + 1,
        }
    }

    // Bumped when something asks the host to open LLM setup — a craft whose
    // AI features are dark because no key is configured, for instance.
    //
    // A counter rather than a boolean: two asks in a row should open the
    // panel twice, and a boolean that is already true is indistinguishable
    // from one nobody reset. Nothing here knows what a key IS; a craft must
    // never see one. It can only ask the host to show its own settings.
    llmSetupRequests = 0

    requestLlmSetup() {
        this.llmSetupRequests += 1
    }

    // When true, block overlays (border, settings button, field headers,
    // add-row button) are always shown. When false (default), they only
    // appear while the mouse is over the block.
    alwaysShowBlockInfo = false

    setAlwaysShowBlockInfo(v: boolean) {
        this.alwaysShowBlockInfo = v
    }

    // When true, a second, independent view of the same workbook is shown
    // side-by-side with the main view (engine.createSession()).
    splitView = false

    setSplitView(v: boolean) {
        this.splitView = v
        // Closing the split returns focus to the main view.
        if (!v) this.activeViewId = 'main'
    }

    // When set, a second view of the same workbook is shown in this OS
    // window (a pop-out sharing this page's engine), e.g. on another screen.
    // The window itself, not a flag: it must be opened in the click handler
    // (see openPopoutWindow), before anything renders.
    popoutWindow: Window | null = null

    setPopoutWindow(w: Window | null) {
        this.popoutWindow = w
        if (!w && this.activeViewId === POPOUT_VIEW_ID)
            this.activeViewId = 'main'
    }

    // Which view currently has focus. With a split view both views can hold
    // selections, so the active one is highlighted to make it obvious where
    // a typed value / formula will land. 'main' is the primary EngineCanvas.
    activeViewId = 'main'

    setActiveViewId(id: string) {
        this.activeViewId = id
    }

    // Published by whichever view is active; consumed by the edit bar so it
    // targets that view. observableRef: replaced wholesale, not mutated.
    activeViewContext: ActiveViewContext | null = null

    setActiveViewContext(c: ActiveViewContext | null) {
        this.activeViewContext = c
    }

    // When true (default), the engine draws the default cell gridlines. The
    // View toolbar toggle mirrors this to engine.setShowGridLines.
    showGridlines = true

    setShowGridlines(v: boolean) {
        this.showGridlines = v
    }

    // When true (default), cell comment indicators are drawn on the grid and
    // their threads can be opened. The View toolbar toggle mirrors this.
    showComments = true

    setShowComments(v: boolean) {
        this.showComments = v
    }

    // Excel's "Show formulas" (Ctrl+`): formula cells draw their formula
    // instead of the result. View-only. Raised by the View toggle or the
    // shortcut from any view; the toolbar mirrors it to engine.setShowFormulas.
    showFormulas = false

    setShowFormulas(v: boolean) {
        this.showFormulas = v
    }

    // Cell tints and tooltips a craft asked for (`window.setCellLayouts`),
    // every sheet's at once; each view's overlay draws its own sheet's. A new
    // call replaces the whole list.
    cellLayouts: readonly CellLayout[] = []

    setCellLayouts(layouts: readonly CellLayout[]) {
        this.cellLayouts = layouts
    }

    // A one-shot request to open the "new comment" editor on a specific cell,
    // raised by the right-click "Add comment" menu item and consumed by the
    // matching view's CommentLayer. Cleared once handled.
    pendingCommentCell: PendingComment | null = null

    requestAddComment(c: PendingComment) {
        // Replace with a fresh object each time so repeated requests on the
        // same cell still re-trigger the editor.
        this.pendingCommentCell = {...c, nonce: (c.nonce ?? 0) + 1}
    }

    clearPendingCommentCell() {
        this.pendingCommentCell = null
    }

    // A one-shot request to open the find/replace overlay, raised by the
    // toolbar's Find button and consumed by EngineCanvas (which owns the
    // dialog). The engine's own Ctrl+F path emits a `find` event instead; both
    // end at the same state. A counter rather than a boolean so a second click
    // re-opens it after the user closed it.
    findRequest = 0
    // Whether the latest request asked for the Replace row (Ctrl+H).
    findReplace = false

    requestFind(replace = false) {
        this.findReplace = replace
        this.findRequest += 1
    }

    // A one-shot Ctrl/⌘+S from whichever view has focus, consumed by the
    // toolbar, which owns saving. A counter for the same reason as above.
    saveRequest = 0

    requestSave() {
        this.saveRequest += 1
    }

    // ─── Formula auditing: trace precedents / dependents ────────────────────
    // A one-shot request raised by the right-click "Trace precedents" and
    // "Trace dependents" items,
    // fulfilled by TraceLayer (which has workbook access): it calls the engine's
    // get_precedents / get_dependents, then publishes `traceResult` for the
    // overlay to highlight. Mirrors the pendingCommentCell one-shot pattern.
    traceRequest: TraceRequest | null = null

    requestTrace(r: Omit<TraceRequest, 'nonce'>) {
        this.traceRequest = {...r, nonce: (this.traceRequest?.nonce ?? 0) + 1}
    }

    // The highlighted result: the origin cell + the cells/ranges it traces to.
    traceResult: TraceResult | null = null

    setTraceResult(r: TraceResult | null) {
        this.traceResult = r
        this.traceRequest = null
    }

    clearTrace() {
        this.traceResult = null
        this.traceRequest = null
    }

    // ─── Range→block links ──────────────────────────────────────────────────
    // Bumped whenever a link is created/removed so LinkLayer refetches and draws
    // the outer border immediately. Linking an empty range changes no cell
    // value, so the normal gridChange/cellUpdated signals don't fire — this is
    // the explicit nudge for that case.
    linkRevision = 0

    bumpLinkRevision() {
        this.linkRevision += 1
    }
}

export type TraceKind = 'precedents' | 'dependents'

export interface TraceRequest {
    sheetIdx: number
    row: number
    col: number
    kind: TraceKind
    /** Bumped so the same cell can be re-traced. */
    nonce?: number
}

/** A rectangle to highlight (a single cell has start == end). */
export interface TraceRect {
    sheetIdx: number
    startRow: number
    startCol: number
    endRow: number
    endCol: number
    /** A whole-column reference (`A:A`): every row; the row fields are 0. */
    allRows?: boolean
    /** A whole-row reference (`3:3`): every column; the col fields are 0. */
    allCols?: boolean
}

export interface TraceResult {
    origin: {sheetIdx: number; row: number; col: number}
    kind: TraceKind
    rects: TraceRect[]
    /** Sheet names by index when traced, to name a range on another sheet. */
    sheetNames: string[]
}

export interface PendingComment {
    sheetIdx: number
    row: number
    col: number
    /** Bumped so requesting the same cell twice still re-fires the editor. */
    nonce?: number
}

export const globalStore = new GlobalStore()

export const GlobalContext = createContext({})

function readReviewAiEdits(): boolean {
    try {
        return localStorage.getItem(KEY_REVIEW_AI_EDITS) !== '0'
    } catch {
        return true
    }
}

function readFlag(key: string, fallback: boolean): boolean {
    try {
        const v = localStorage.getItem(key)
        return v === null ? fallback : v !== '0'
    } catch {
        return fallback
    }
}

function writeFlag(key: string, v: boolean) {
    try {
        localStorage.setItem(key, v ? '1' : '0')
    } catch {
        // Private mode / quota: the choice just won't survive a reload.
    }
}
