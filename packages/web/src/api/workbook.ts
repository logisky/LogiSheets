import {handle, input_async_result} from '../../wasm/logisheets_wasm_server'
import {
    ActionEffect,
    AsyncFuncResult,
    BlockField,
    BlockInfo,
    BlockSortOrder,
    GetBlockSortOrderParams,
    BlockFilterValues,
    GetBlockFilterValuesParams,
    PivotPlan,
    PivotPlanParams,
    PivotExcelNote,
    PivotPlanForParams,
    MayModifyBlockParams,
    CheckDataValidationParams,
    CheckFieldValidationParams,
    DataValidationInfo,
    DataValidationVerdict,
    FieldValidationVerdict,
    GetCellParams,
    HyperlinkInfo,
    DuplicateBlockKey,
    EnumSetInfo,
    DefinedNameInfo,
    BlockOpForPayload,
    BlockOpPolicy,
    GetBlockModifyInfoParams,
    BlockModifyInfo,
    FormulaDisplayInfo,
    ShadowCellInfo,
    SheetCellId,
    SheetInfo,
    SaveFileResult,
    AppData,
    CellInfo,
    CellCoordinateWithSheet,
    Transaction,
    ErrorMessage,
    GetBlockValuesParams,
    GetCellIdParams,
    GetShadowCellIdParams,
    GetShadowCellIdsParams,
    GetAvailableBlockIdParams,
    TempStatusDiff,
    TempStepInfo,
    HistoryInfo,
    StepMeta,
    BlockDataRow,
    CommentMention,
} from '../bindings'
import {ColId, RowId} from '../types'
import {Worksheet} from './worksheet'
import {Calculator, CustomFunc} from './calculator'
import {isErrorMessage, Result} from './utils'
import {BlockManager} from './block_manager'
import {Author} from './author'

// Every engine call is one `handle(msg, bookId)` into the WASM, where `msg` is
// the bare method name for a parameterless call and `{method, value}`
// otherwise. `handle` never throws for an engine failure: it returns an
// `ErrorMessage`, which is why the methods below type their result `Result<T>`.
function rpc(
    method: string,
    params?: Record<string, unknown>,
    bookId?: number
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
): any {
    const msg = params === undefined ? method : {method, value: params}
    return handle(msg, bookId ?? null)
}

// GUID for comment / thread ids, wrapped in braces to match the OOXML
// threaded-comment convention (`{XXXX-...}`).
function newGuid(): string {
    return `{${crypto.randomUUID()}}`
}

export type Callback = () => void
export type CellIdCallback = (cellId: SheetCellId) => void

/**
 * A synchronous handle on one engine workbook, living in the calling thread.
 *
 * In the browser, `initWasm()` must have resolved before the constructor runs;
 * the Node build needs no init. The app does not use this directly on the main
 * thread: logisheets-engine runs one inside its web worker and exposes it as
 * the async {@link Client}. Shared code should target `Client`.
 *
 * Conventions for every method:
 *  - Sheet, row and column indexes are 0-based. `sheetIdx` is the tab
 *    position (changes when sheets move); `sheetId` is stable. Convert with
 *    {@link getSheetId} / {@link getSheetIdx}.
 *  - Reads return `Result<T>`: an `ErrorMessage` on failure, never a throw.
 *  - Writes go through {@link execTransaction}, which reports a rejection in
 *    the returned `ActionEffect` rather than throwing.
 *
 * Call {@link release} when done; the engine keeps the workbook alive until
 * then.
 */
export class Workbook {
    /** Allocates a new, empty workbook in the engine. */
    public constructor() {
        this._id = rpc('newWorkbook') as number
        this._blockManager = new BlockManager(
            (
                sheetIdx: number,
                blockId: number,
                rowCount: number,
                colCount: number
            ) => {
                return rpc(
                    'checkBindBlock',
                    {sheetIdx, blockId, rowCount, colCount},
                    this._id
                ) as boolean
            },
            (sheetIdx: number) => {
                return rpc(
                    'getAvailableBlockId',
                    {sheetIdx},
                    this._id
                ) as number
            }
        )
    }

    /** Current tab position of the sheet with stable id `sheetId`. */
    public getSheetIdx(sheetId: number): Result<number> {
        return rpc('getSheetIdx', {sheetId}, this._id)
    }

    public getBlockValues(
        params: GetBlockValuesParams
    ): Result<readonly string[]> {
        return rpc(
            'getBlockValues',
            params as unknown as Record<string, unknown>,
            this._id
        )
    }

    /**
     * An unused block id on the sheet, asked of the engine every call and not
     * reserved: two calls before a `createBlock` return the same id.
     * {@link createBlockForNewCraft} instead hands out ids from a local
     * counter.
     */
    public getAvailableBlockId(
        params: GetAvailableBlockIdParams
    ): Result<number> {
        return rpc(
            'getAvailableBlockId',
            params as unknown as Record<string, unknown>,
            this._id
        )
    }

    /**
     * Create a `rowCnt` x `colCnt` block whose master (top-left) cell is at
     * (`masterRow`, `masterCol`), as a non-undoable transaction.
     *
     * @returns the new block id, or an `ErrorMessage` if the engine rejected
     * the block. The caller must store the id; nothing else records it.
     */
    public createBlockForNewCraft(
        sheetIdx: number,
        masterRow: number,
        masterCol: number,
        rowCnt: number,
        colCnt: number
    ): Result<number> {
        const id = this._blockManager.getAvailableBlockId(sheetIdx)
        const effect = this.execTransaction({
            payloads: [
                {
                    type: 'createBlock',
                    value: {
                        sheetIdx,
                        id,
                        masterRow,
                        masterCol,
                        rowCnt,
                        colCnt,
                    },
                },
            ],
            undoable: false,
            temp: this.writesToBranch(),
        })
        if (effect.status.type === 'err') {
            return {
                msg: 'failed to create block',
                ty: effect.status.value,
            }
        }
        const bind = this._blockManager.bindBlock(sheetIdx, id, rowCnt, colCnt)
        if (!bind) {
            return {
                msg: 'failed to bind block',
                ty: 1,
            }
        }
        return id
    }

    /**
     * Add a comment (a new root thread, or a reply when `parentId` is given) to
     * a cell. `author` and any `mentions[].author` are identities resolved by
     * the host's {@link AuthorService}; the core dedupes them into stable
     * persons. The note id (GUID) and timestamp are generated here and the id
     * is returned so the host can later edit / reply to / delete this note.
     */
    public addComment(p: {
        sheetIdx: number
        row: number
        col: number
        author: Author
        content: string
        mentions?: readonly CommentMention[]
        parentId?: string
        undoable?: boolean
    }): {commentId: string; effect: ActionEffect} {
        const commentId = newGuid()
        const effect = this.execTransaction({
            payloads: [
                {
                    type: 'addComment',
                    value: {
                        sheetIdx: p.sheetIdx,
                        row: p.row,
                        col: p.col,
                        commentId,
                        parentId: p.parentId,
                        author: p.author,
                        dt: new Date().toISOString(),
                        content: p.content,
                        mentions: p.mentions ?? [],
                    },
                },
            ],
            undoable: p.undoable ?? true,
            temp: this.writesToBranch(),
        })
        return {commentId, effect}
    }

    /** Replace an existing note's text + mentions. */
    public editComment(p: {
        sheetIdx: number
        commentId: string
        content: string
        mentions?: readonly CommentMention[]
        undoable?: boolean
    }): ActionEffect {
        return this.execTransaction({
            payloads: [
                {
                    type: 'editComment',
                    value: {
                        sheetIdx: p.sheetIdx,
                        commentId: p.commentId,
                        content: p.content,
                        mentions: p.mentions ?? [],
                    },
                },
            ],
            undoable: p.undoable ?? true,
            temp: this.writesToBranch(),
        })
    }

    /**
     * Delete a note. Deleting a thread's root note removes the whole thread
     * (root + all replies).
     */
    public deleteComment(p: {
        sheetIdx: number
        commentId: string
        undoable?: boolean
    }): ActionEffect {
        return this.execTransaction({
            payloads: [
                {
                    type: 'deleteComment',
                    value: {sheetIdx: p.sheetIdx, commentId: p.commentId},
                },
            ],
            undoable: p.undoable ?? true,
            temp: this.writesToBranch(),
        })
    }

    /** Mark a comment thread resolved / reopened. */
    public resolveComment(p: {
        sheetIdx: number
        commentId: string
        resolved: boolean
        undoable?: boolean
    }): ActionEffect {
        return this.execTransaction({
            payloads: [
                {
                    type: 'resolveComment',
                    value: {
                        sheetIdx: p.sheetIdx,
                        commentId: p.commentId,
                        resolved: p.resolved,
                    },
                },
            ],
            undoable: p.undoable ?? true,
            temp: this.writesToBranch(),
        })
    }

    /**
     * Pre-register (or refresh) a directory person so they can be `@mentioned`
     * before they've authored anything. Typically fed from an enterprise
     * {@link AuthorService.searchUsers} result.
     */
    public upsertPerson(author: Author): ActionEffect {
        return this.execTransaction({
            payloads: [{type: 'upsertPerson', value: author}],
            undoable: false,
            temp: this.writesToBranch(),
        })
    }

    /** Undo the last undoable transaction. `false` when there was nothing to
     *  undo; on `true` the cell and sheet update callbacks fire. */
    public undo(): boolean {
        const result = rpc('undo', undefined, this._id) as boolean
        if (result) {
            this._onCellUpdate()
            this._onSheetUpdate()
        }
        return result
    }

    /** Redo the last undone transaction. Same contract as {@link undo}. */
    public redo(): boolean {
        const result = rpc('redo', undefined, this._id) as boolean
        if (result) {
            this._onCellUpdate()
            this._onSheetUpdate()
        }
        return result
    }

    /** Called after a transaction reporting cell changes, after undo/redo,
     *  and when async custom-function results land. No unsubscribe. */
    public registerCellUpdatedCallback(callback: Callback) {
        this._cellUpdatedCallbacks.push(callback)
    }

    /** Called after a transaction reporting sheet-level changes, and after
     *  undo/redo. No unsubscribe. */
    public registerSheetInfoUpdateCallback(callback: Callback) {
        this._sheetInfoUpdatedCallbacks.push(callback)
    }

    /**
     * Fires after a transaction with sheet indices whose row/column headers
     * changed (i.e. SetRowHeight / SetColWidth payloads). Useful for the UI
     * to know which sheets need their header strip re-rendered.
     */
    public registerHeaderUpdatedCallback(
        callback: (sheetIdxes: readonly number[]) => void
    ) {
        this._headerUpdatedCallbacks.push(callback)
    }

    public getSheetNameByIdx(idx: number): Result<string> {
        return rpc('getSheetNameByIdx', {idx}, this._id)
    }

    /** Every sheet, in tab order. */
    public getAllSheetInfo(): Array<SheetInfo> {
        return rpc('getAllSheetInfo', undefined, this._id)
    }

    /**
     * Every distinct formula function name used across the workbook (cell
     * formulas + defined names), read from the parsed ASTs. Uppercased as
     * stored at parse time, sorted + deduped.
     */
    public getFormulaFunctionNames(): Result<string[]> {
        return rpc('getFormulaFunctionNames', undefined, this._id)
    }

    /** Whether `f` looks like a formula: it must start with `=` and the rest
     *  must lex. A cheap syntax screen, not a full parse; nothing is evaluated. */
    public checkFormula(f: string): boolean {
        return rpc('checkFormula', {formula: f}, this._id)
    }

    /**
     * Evaluate a boolean formula on sheet `sheetIdx`. `f` is written as cell
     * content into one engine-owned scratch ephemeral cell, so a formula needs
     * its leading `=`. An `ErrorMessage` when the result is an error value or
     * the write is rejected.
     */
    public calcCondition(sheetIdx: number, f: string): Result<boolean> {
        return rpc('calcCondition', {sheetIdx, condition: f}, this._id)
    }

    /**
     * Resolve a (refName, key, field) triple to a concrete cell, the same
     * way the BLOCKREF formula resolves at evaluation time. Useful for
     * subscribing to block cells without threading sheet/block/row/col
     * coordinates.
     */
    public getCellIdByBlockRef(
        refName: string,
        key: string,
        field: string
    ): Result<SheetCellId> {
        return rpc('getCellIdByBlockRef', {refName, key, field}, this._id)
    }

    /**
     * Export a block's data as a row-per-key, column-per-field matrix of
     * values. `keyFilter`/`fieldFilter` narrow the rows/columns (omit for
     * all). Columns follow the schema's field order (filtered); pair them with
     * the field metadata from the field manager — including which field is the
     * key — on the caller side.
     */
    public exportBlockData(
        refName: string,
        keyFilter?: readonly string[],
        fieldFilter?: readonly string[]
    ): Result<readonly BlockDataRow[]> {
        return rpc(
            'exportBlockData',
            {refName, keyFilter, fieldFilter},
            this._id
        )
    }

    /**
     * Snapshot of all cell-value differences between the active temp
     * branch and the committed (fork) status. Returns an empty diff
     * when no temp branch is active. Used by the host's diff layer to
     * drive its overlay without needing JS-side snapshot/compare.
     */
    public getTempStatusChanges(): Result<TempStatusDiff> {
        return rpc('getTempStatusChanges', undefined, this._id)
    }

    /**
     * Whether a temp branch is currently open on this workbook. There is only
     * one branch per workbook — a review workspace — and while it is open a
     * non-temp write is refused, so a caller must either write into it
     * (`temp: true`) or leave the workbook alone until it is closed.
     */
    public isInTempMode(): Result<boolean> {
        return rpc('isInTempMode', undefined, this._id)
    }

    /**
     * The live steps of the open temp branch, oldest first — who made each
     * one and what it changed. Empty when no branch is open.
     */
    public getTempSteps(): Result<readonly TempStepInfo[]> {
        return rpc('getTempSteps', undefined, this._id)
    }

    /**
     * Why the review saved with the loaded file did not reopen in full — a
     * step it could not read or apply — or `null` when it did (or the file
     * had none). The steps before the failing one are open regardless.
     */
    public getReviewIssue(): Result<string | null> {
        return rpc('getReviewIssue', undefined, this._id)
    }

    /**
     * Show the workbook as it was right after temp step `step`, read-only;
     * omit it to return to the latest version. While an earlier version is on
     * show, `getTempStatusChanges` reports what changed from the fork up to
     * that step, and every write is refused. Returns whether the state on
     * show changed.
     */
    /** Leave (or clear, with null/blank) the reviewer's note on a pending
     *  step. Saved with the review; not an edit. */
    public setStepFeedback(id: number, feedback: string | null): Result<void> {
        return rpc('setStepFeedback', {id, feedback}, this._id) as Result<void>
    }

    public viewTempStep(step?: number): Result<boolean> {
        const res = rpc('viewTempStep', {step}, this._id) as Result<boolean>
        if (res === true) {
            this._onCellUpdate()
            this._onSheetUpdate()
        }
        return res
    }

    /**
     * The whole history: the main history's steps, oldest first, then the
     * temp branch's steps under review. Session-only.
     */
    public getHistory(): Result<HistoryInfo> {
        return rpc('getHistory', undefined, this._id)
    }

    /**
     * What steps `from..=to` (ids from {@link getHistory}, in one list)
     * changed together, judged against the state before `from`.
     */
    public getHistoryChanges(from: number, to: number): Result<TempStatusDiff> {
        return rpc('getHistoryChanges', {from, to}, this._id)
    }

    /**
     * Show the version after step `step` read-only (`0`: before the oldest);
     * omit it to return to the latest. Every write is refused meanwhile.
     */
    public viewVersion(step?: number): Result<boolean> {
        const res = rpc('viewVersion', {step}, this._id) as Result<boolean>
        if (res === true) {
            this._onCellUpdate()
            this._onSheetUpdate()
        }
        return res
    }

    /**
     * Carry on from the version after step `step`, DISCARDING everything
     * after it (later steps, redo, and the temp branch unless `step` is in
     * it). Tell the user first.
     */
    public resumeFrom(step: number): Result<boolean> {
        const res = rpc('resumeFrom', {step}, this._id) as Result<boolean>
        if (res === true) {
            this._onCellUpdate()
            this._onSheetUpdate()
        }
        return res
    }

    /**
     * {@link commitTempStatus}, naming the step the branch becomes; or, with
     * `separate`, keeping each of the branch's steps a step of its own (each
     * undone on its own, `meta` ignored).
     */
    public commitTempStatusWith(
        meta: StepMeta,
        separate = false
    ): Result<void> {
        const res = rpc(
            'commitTempStatusWith',
            {meta, separate},
            this._id
        ) as Result<void>
        this._onCellUpdate()
        this._onSheetUpdate()
        return res
    }

    /**
     * Keep the first `keep` steps of the temp branch and drop the rest; the
     * branch stays open on what is kept. `keep: 0` discards it. Only a prefix
     * can be kept — a later step may build on an earlier one. Returns whether
     * anything changed.
     */
    public rollbackTempStatus(keep: number): Result<boolean> {
        const res = rpc(
            'rollbackTempStatus',
            {keep},
            this._id
        ) as Result<boolean>
        if (res === true) {
            this._onCellUpdate()
            this._onSheetUpdate()
        }
        return res
    }

    /**
     * Whether the convenience writers below (comments, fill, sort, …) should
     * land on the temp branch. They are user actions, so while a branch is
     * open they join it as steps for review — a plain write would be refused.
     */
    private writesToBranch(): boolean {
        return this.isInTempMode() === true
    }

    /** Stable id of the sheet at tab position `sheetIdx`. */
    public getSheetId(sheetIdx: number): Result<number> {
        return rpc('getSheetId', {sheetIdx}, this._id)
    }

    public getBlockRowId(
        sheetId: number,
        blockId: number,
        rowIdx: number
    ): Result<RowId> {
        return rpc('getBlockRowId', {sheetId, blockId, rowIdx}, this._id)
    }

    public getBlockColId(
        sheetId: number,
        blockId: number,
        colIdx: number
    ): Result<ColId> {
        return rpc('getBlockColId', {sheetId, blockId, colIdx}, this._id)
    }

    public getDisplayUnitsOfFormula(f: string): Result<FormulaDisplayInfo> {
        return rpc('getDisplayUnitsOfFormula', {formula: f}, this._id)
    }

    /**
     * Subscribe to value changes of the cell now at (sheetIdx, rowIdx,
     * colIdx). The coordinate is resolved to a cell id once, up front.
     * Returns an `ErrorMessage` if it cannot be resolved.
     */
    public onCellValueChanged(
        sheetIdx: number,
        rowIdx: number,
        colIdx: number,
        callback: Callback
    ): Result<void> {
        const cellId = this.getCellId({sheetIdx, rowIdx, colIdx})
        if (isErrorMessage(cellId)) {
            return cellId
        }
        this._registerCellValueChangedCallback(cellId, callback)
    }

    public onCellRemoved(
        sheetIdx: number,
        rowIdx: number,
        colIdx: number,
        callback: Callback
    ): Result<void> {
        const cellId = this.getCellId({sheetIdx, rowIdx, colIdx})
        if (isErrorMessage(cellId)) {
            return cellId
        }
        this._registerCellRemovedCallback(cellId, callback)
    }

    public onShadowCellValueChanged(
        sheetIdx: number,
        rowIdx: number,
        colIdx: number,
        callback: Callback
    ): Result<void> {
        const shadowId = this.getShadowCellId({
            sheetIdx,
            rowIdx,
            colIdx,
        }) as Result<SheetCellId>
        if (isErrorMessage(shadowId)) {
            return shadowId
        }

        this._registerCellValueChangedCallback(shadowId, callback)
    }

    private _registerCellRemovedCallback(
        cellId: SheetCellId,
        callback: Callback
    ) {
        if (!this._cellRemovedCallbacks.has(cellId)) {
            this._cellRemovedCallbacks.set(cellId, [])
        }
        this._cellRemovedCallbacks.get(cellId)?.push(callback)
    }

    private _registerCellValueChangedCallback(
        id: SheetCellId,
        callback: Callback
    ) {
        if (!this._cellValueChangedCallbacks.has(id)) {
            this._cellValueChangedCallbacks.set(id, [])
        }
        this._cellValueChangedCallbacks.get(id)?.push(callback)
    }

    public registerCellValueChangedByCellId(
        cellId: SheetCellId,
        callback: Callback
    ): void {
        this._registerCellValueChangedCallback(cellId, callback)
    }

    /**
     * Temp branch (a review workspace). Transactions sent with `temp: true`
     * land as steps on ONE workbook-wide branch; {@link commitTempStatus}
     * folds the live steps into the real state as one undo step,
     * {@link rollbackTempStatus} keeps a prefix of them, and
     * {@link cleanupTempStatus} discards all of it. A non-temp write is
     * refused while the branch is open. Saving writes the committed state.
     */
    public commitTempStatus(): Result<void> {
        return rpc('commitTempStatus', undefined, this._id)
    }

    public cleanupTempStatus(): Result<void> {
        return rpc('cleanupTempStatus', undefined, this._id)
    }

    /** Serve reads from the temp branch (`true`) or the committed state. */
    public toggleStatus(useTemp: boolean): Result<void> {
        return rpc('toggleStatus', {useTemp}, this._id)
    }

    /** Cell infos for stable cell ids, in input order. Works for ephemeral and
     *  shadow cells, which have no coordinate. */
    public batchGetCellInfoById(
        ids: readonly SheetCellId[]
    ): Result<readonly CellInfo[]> {
        return rpc('batchGetCellInfoById', {ids}, this._id)
    }

    public batchGetCellCoordinateWithSheetById(
        ids: readonly SheetCellId[]
    ): Result<readonly CellCoordinateWithSheet[]> {
        return rpc('batchGetCellCoordinateWithSheetById', {ids}, this._id)
    }

    /**
     * Apply a transaction: all payloads, in order, as one unit and (when
     * `tx.undoable`) one undo step.
     *
     * Never throws for an engine refusal. A rejected transaction applies
     * nothing and returns an `ActionEffect` with `status.type === 'err'` and
     * the reason (naming the offending payload) in `errorMessage`; check it
     * whenever the write must land. Callbacks fire only on success.
     *
     * Custom-function calls in the new formulas come back as `asyncTasks`;
     * they are run here through the registered {@link CustomFunc}s and their
     * results fed back later, so those cells update after this returns.
     */
    public execTransaction(tx: Transaction): ActionEffect {
        const result = rpc(
            'handleTransaction',
            {transaction: tx},
            this._id
        ) as ActionEffect
        return this._afterTransaction(result)
    }

    /**
     * {@link execTransaction} past the write lock (see {@link setWriteLock}).
     * An `ErrorMessage` when `key` does not open the lock; any other refusal
     * comes back in the `ActionEffect` as usual.
     */
    public execTransactionWithKey(
        key: string,
        tx: Transaction
    ): ActionEffect | ErrorMessage {
        const result = rpc(
            'handleTransactionWithKey',
            {key, transaction: tx},
            this._id
        ) as ActionEffect | ErrorMessage
        if (isErrorMessage(result)) return result
        return this._afterTransaction(result)
    }

    /**
     * Lock the workbook against writes with `key`, or lift the lock (no
     * key). While locked every write is refused except the `…WithKey` ones;
     * reading and browsing the history stay open. Not saved with the file.
     */
    public setWriteLock(key?: string): Result<void> {
        return rpc('setWriteLock', {key}, this._id)
    }

    /** {@link undo} past the write lock. */
    public undoWithKey(key: string): Result<boolean> {
        return this._stepWithKey('undoWithKey', key)
    }

    /** {@link redo} past the write lock. */
    public redoWithKey(key: string): Result<boolean> {
        return this._stepWithKey('redoWithKey', key)
    }

    private _stepWithKey(
        method: 'undoWithKey' | 'redoWithKey',
        key: string
    ): Result<boolean> {
        const result = rpc(method, {key}, this._id) as Result<boolean>
        if (result === true) {
            this._onCellUpdate()
            this._onSheetUpdate()
        }
        return result
    }

    private _afterTransaction(result: ActionEffect): ActionEffect {
        if (result.asyncTasks.length > 0) {
            const asyncResult = this._calculator.calc(result.asyncTasks)
            asyncResult.then((result) => {
                this._inputAsyncResult(result)
                this._onCellUpdate()
            })
        }
        if (result.status.type === 'ok') {
            switch (result.status.value) {
                case 'cell':
                    this._onCellUpdate()
                    break
                case 'sheet':
                    this._onSheetUpdate()
                    break
                case 'sheetAndCell':
                    this._onCellUpdate()
                    this._onSheetUpdate()
                    break
                case 'undoNothing':
                case 'redoNothing':
                case 'doNothing':
                    break
                default:
                    this._onCellUpdate()
                    this._onSheetUpdate()
            }
            result.valueChanged.forEach((cellId) => {
                this._cellValueChangedCallbacks
                    .get(cellId)
                    ?.forEach((callback) => {
                        callback()
                    })
            })
            result.cellRemoved.forEach((cellId) => {
                this._cellRemovedCallbacks.get(cellId)?.forEach((callback) => {
                    callback()
                })
                this._cellRemovedCallbacks.delete(cellId)
                this._cellValueChangedCallbacks.delete(cellId)
            })
            if (result.headerUpdated.length > 0) {
                this._headerUpdatedCallbacks.forEach((cb) =>
                    cb(result.headerUpdated)
                )
            }
        }
        return result
    }

    /**
     * Replace this workbook's contents with a parsed .xlsx. An unreadable file
     * comes back as an {@link ErrorMessage} and leaves this workbook as it was.
     */
    public load(buf: Uint8Array, bookName: string): Result<void> {
        return rpc(
            'loadWorkbook',
            {content: Array.from(buf), name: bookName},
            this._id
        ) as Result<void>
    }

    /**
     * Serialize to .xlsx bytes.
     *
     * `resolveBlockRefs` writes block formulas as ordinary A1 references
     * instead of `BLOCKREF(...)`. Off by default: the named form is readable
     * and reopens here intact, but no other spreadsheet knows those functions,
     * so a file Excel must recalculate needs the coordinates. One-way — a
     * resolved `BLOCKREFS` becomes a plain range, which LogiSheets does not
     * parse back when it straddles a block.
     *
     * `data` is the opaque AppData string stored in the file (craft state and
     * friends); read it back with {@link getAppData} after a load. The
     * LogiSheets app reads it as a JSON envelope
     * `{"version": 1, "blockManager": "<json>", ...}`; a headless author whose
     * file will be opened there should write that (or `''`, which the app
     * treats as "no app data"), never some other string. Despite the
     * return type, a failed save returns an `ErrorMessage`: check with
     * `isErrorMessage`.
     *
     * With `step` — a step id from {@link getHistory}, `0` for the start —
     * the version right after that step is written instead of the committed
     * workbook, a pending temp step's included. What is on show does not
     * change.
     */
    public save(
        data: string,
        resolveBlockRefs = false,
        step?: number
    ): SaveFileResult {
        return rpc(
            'saveWorkbook',
            {appData: data, resolveBlockRefs, step},
            this._id
        )
    }

    /** The AppData entries carried by the loaded file (see {@link save}). */
    public getAppData(): readonly AppData[] {
        return rpc('getAppData', undefined, this._id)
    }

    /** Monotonic counter bumped on every committed write — snapshot it to
     *  detect concurrent modification (optimistic concurrency). */
    public getVersion(): number {
        return rpc('getVersion', undefined, this._id)
    }

    /** Free the engine workbook. Every later call on this handle, or on a
     *  `Worksheet` taken from it, is invalid. */
    public release() {
        rpc('release', undefined, this._id)
    }

    public getSheetCount(): number {
        return rpc('getSheetCount', undefined, this._id)
    }

    /** The sheet at tab position `idx`. THROWS when `idx` is out of range,
     *  unlike the `Result`-returning reads. */
    public getWorksheet(idx: number): Worksheet {
        if (idx >= this.getSheetCount())
            throw Error(`invalid sheet index: ${idx}`)
        return new Worksheet(this._id, idx)
    }

    /**
     * Fill-handle drag: predict the contents for `dst` from the source
     * block `src` and commit them as a single (undoable) transaction.
     *
     * The semantics (formula reference shift, arithmetic series, value
     * copy) live in the Rust engine; this just predicts then dispatches.
     * Returns the prediction error if the ranges don't align on one axis.
     */
    public fill(
        sheetIdx: number,
        src: {
            startRow: number
            startCol: number
            endRow: number
            endCol: number
        },
        dst: {
            startRow: number
            startCol: number
            endRow: number
            endCol: number
        }
    ): Result<ActionEffect> {
        const inputs = this.getWorksheet(sheetIdx).predictFill(src, dst)
        if (isErrorMessage(inputs)) return inputs
        return this.execTransaction({
            payloads: inputs.map((value) => ({type: 'cellInput', value})),
            undoable: true,
            temp: this.writesToBranch(),
        })
    }

    /**
     * Read-only: compute the row/column order that sorts a block by one of
     * its fields. The engine compares typed cell values (numbers numerically,
     * text lexicographically, blanks last), so this is the reliable source of
     * a sort order. Fails for random-schema blocks (no fields).
     */
    public getBlockSortOrder(
        params: GetBlockSortOrderParams
    ): Result<BlockSortOrder> {
        return rpc(
            'getBlockSortOrder',
            params as unknown as Record<string, unknown>,
            this._id
        )
    }

    /**
     * Read-only: the distinct values of one field, to build a block filter's
     * `in` / `notIn` list from. Other fields' conditions already narrow it.
     */
    public getBlockFilterValues(
        params: GetBlockFilterValuesParams
    ): Result<BlockFilterValues> {
        return rpc(
            'getBlockFilterValues',
            params as unknown as Record<string, unknown>,
            this._id
        )
    }

    /**
     * Read-only: the shape a PIVOT block should have, what it has now, and the
     * difference.
     *
     * A pivot's rows and columns are the source's distinct dimension values,
     * so its shape is data and no formula can produce it. The engine computes
     * the plan; a host applies it as one transaction in the order
     * `design/block-pivot.md` §6 pins.
     *
     * Read `isStale` before trusting a pivot's totals: a stale pivot's numbers
     * are each correct while a whole group is absent, which is the one way a
     * block can mislead without being wrong. `missingKeys` /
     * `unassignedRecords` say what is not being shown.
     */
    public pivotPlan(params: PivotPlanParams): Result<PivotPlan> {
        return rpc(
            'pivotPlan',
            params as unknown as Record<string, unknown>,
            this._id
        )
    }

    /**
     * Read-only: why this pivot could NOT be saved as a real Excel pivot
     * table, or `null` when it can.
     *
     * The saver decides this on every write. Asking it here means a recipe can
     * be chosen knowing whether it survives the trip, instead of the file
     * quietly degrading to a grid of numbers Excel cannot recompute.
     */
    public pivotExcelNote(params: PivotPlanParams): Result<PivotExcelNote> {
        return rpc(
            'pivotExcelNote',
            params as unknown as Record<string, unknown>,
            this._id
        )
    }

    /**
     * Read-only: the shape a pivot over `sourceBlock` WOULD have, for a recipe
     * no block carries yet.
     *
     * This is what lets a host create a pivot at its right size in ONE
     * transaction — and therefore one undo. Without it, creating would mean
     * making the block, asking what shape it should be, and reshaping it,
     * leaving an empty declared pivot as an intermediate state.
     */
    public pivotPlanFor(params: PivotPlanForParams): Result<PivotPlan> {
        return rpc(
            'pivotPlanFor',
            params as unknown as Record<string, unknown>,
            this._id
        )
    }

    /**
     * Whether `actor` may perform `op` on this block.
     *
     * The engine cannot enforce a block's write policy on its own — a payload
     * carries no trace of who prompted it — so a host that offers an
     * operation should ask this first and refuse it itself. The decision lives
     * in the core so this app, node, the desktop build and the craft runtime
     * cannot drift apart on what a policy means.
     *
     * The block's `description`, `owner`, `modifyPolicy` and `permissions`
     * come back on `getBlockInfo` if you need to explain the refusal.
     */
    public mayModifyBlock(params: MayModifyBlockParams): Result<boolean> {
        return rpc(
            'mayModifyBlock',
            params as unknown as Record<string, unknown>,
            this._id
        )
    }

    /**
     * Whether writing `proposed` into this cell would break its field's
     * validation rule.
     *
     * The companion to {@link mayModifyBlock} for `overrideValidation`: that
     * answers whether this actor may write a violating value, this answers
     * whether the value in hand is a violating one. A host gating a write
     * needs both, and needs them BEFORE the write — the marker on the cell
     * only ever judges a value the cell already holds.
     *
     * Reads nothing into the workbook: the rule is evaluated against the
     * proposed value and the cell is left exactly as it was.
     */
    public checkFieldValidation(
        params: CheckFieldValidationParams
    ): Result<FieldValidationVerdict> {
        return rpc(
            'checkFieldValidation',
            params as unknown as Record<string, unknown>,
            this._id
        )
    }

    /**
     * The data-validation rule (Excel's Data ▸ Data validation) covering a
     * cell, or `null`. Set one with the `setDataValidation` payload.
     */
    public getDataValidation(
        params: GetCellParams
    ): Result<DataValidationInfo | null> {
        return rpc(
            'getDataValidation',
            params as unknown as Record<string, unknown>,
            this._id
        )
    }

    /**
     * Whether writing `proposed` would break the cell's data-validation rule —
     * the verdict an Excel-style "Stop" alert needs BEFORE the write, since the
     * cell's marker only ever judges a value it already holds. Carries the
     * rule's error style and message. Writes nothing but the cell's validation
     * shadow, which the write would install anyway.
     */
    public checkDataValidation(
        params: CheckDataValidationParams
    ): Result<DataValidationVerdict> {
        return rpc(
            'checkDataValidation',
            params as unknown as Record<string, unknown>,
            this._id
        )
    }

    /**
     * Where the link in a cell goes, or `null` when the cell is not a link.
     * `CellInfo.isHyperlink` says which cells are; this is the click-time
     * half. A `HYPERLINK` formula's target is evaluated now, so it reflects
     * the cells it reads — and nothing is written.
     */
    public getHyperlink(params: GetCellParams): Result<HyperlinkInfo | null> {
        // `None` crosses the wasm boundary as `undefined`.
        return (
            rpc(
                'getHyperlink',
                params as unknown as Record<string, unknown>,
                this._id
            ) ?? null
        )
    }

    /**
     * A block's governance metadata on its own — owner, default policy,
     * per-operation overrides, description. `getBlockInfo` carries the same
     * fields but drags every cell along with them, which is the wrong shape
     * for a check that runs once per payload.
     */
    public getBlockModifyInfo(
        params: GetBlockModifyInfoParams
    ): Result<BlockModifyInfo> {
        return rpc(
            'getBlockModifyInfo',
            params as unknown as Record<string, unknown>,
            this._id
        )
    }

    /**
     * Sort a block's records by the named field and commit the reorder as a
     * single (undoable) transaction. The engine computes the type-aware order;
     * this just dispatches the resulting `reorderBlockLines` payload.
     */
    public sortBlock(
        sheetIdx: number,
        blockId: number,
        field: string,
        asc: boolean
    ): Result<ActionEffect> {
        const order = this.getBlockSortOrder({sheetIdx, blockId, field, asc})
        if (isErrorMessage(order)) return order
        return this.execTransaction({
            payloads: [
                {
                    type: 'reorderBlockLines',
                    value: {
                        sheetIdx,
                        blockId,
                        isRow: order.isRow,
                        newOrder: order.newOrder,
                    },
                },
            ],
            undoable: true,
            temp: this.writesToBranch(),
        })
    }

    /** The sheet with stable id `id`. Not validated: an unknown id yields a
     *  `Worksheet` whose calls fail. */
    public getWorksheetById(id: number): Worksheet {
        return new Worksheet(this._id, id, false)
    }

    /** Make `customFunc.funcName` callable from formulas. The engine hands
     *  such calls back as async tasks, see {@link execTransaction}. */
    public registryCustomFunc(customFunc: CustomFunc) {
        this._calculator.registry(customFunc)
    }

    /**
     * The id of a cell's shadow: an ephemeral companion cell the engine keeps
     * per (cell, kind) for validation-style formulas. Allocated on first ask
     * and stable afterwards.
     */
    public getShadowCellId(params: GetShadowCellIdParams): Result<number> {
        return rpc(
            'getShadowCellId',
            params as unknown as Record<string, unknown>,
            this._id
        )
    }

    public getShadowCellIds(
        params: GetShadowCellIdsParams
    ): Result<readonly number[]> {
        return rpc(
            'getShadowCellIds',
            params as unknown as Record<string, unknown>,
            this._id
        )
    }

    public getShadowInfoById(params: {
        shadowId: number
    }): Result<ShadowCellInfo> {
        return rpc(
            'getShadowInfoById',
            params as unknown as Record<string, unknown>,
            this._id
        )
    }

    /** The stable id of the cell at a coordinate. It survives row/column
     *  insertion and deletion, unlike the coordinate. */
    public getCellId(params: GetCellIdParams): Result<SheetCellId> {
        return rpc(
            'getCellId',
            params as unknown as Record<string, unknown>,
            this._id
        )
    }

    public getAllBlockFields(): Result<readonly BlockField[]> {
        return rpc('getAllBlockFields', undefined, this._id)
    }

    /**
     * Which block operation each payload counts as, keyed by the payload's
     * `type`. Static — fetch once and cache.
     *
     * The engine defines the operations, so it answers this. Every host that
     * enforces a policy needs the mapping, and each keeping its own table is
     * how the same payload comes to be governed differently in different
     * hosts. A payload absent from the table is not unguarded: the caller
     * falls back to its own owner check.
     */
    public getBlockOpForPayloads(): Result<readonly BlockOpForPayload[]> {
        return rpc('getBlockOpForPayloads', undefined, this._id)
    }

    /**
     * What a block declares for each operation — the policy in force, and
     * whether the block says anything about that operation at all.
     *
     * `stated` is the half a host cannot compute for itself: "anyone may,
     * because nobody said" and "anyone may, because someone said so" are
     * different facts, and only the first leaves room for the host's own owner
     * check. Whether a given ACTOR is allowed is `mayModifyBlock`.
     */
    public getBlockOpPolicies(params: {
        sheetIdx: number
        blockId: number
    }): Result<readonly BlockOpPolicy[]> {
        return rpc(
            'getBlockOpPolicies',
            params as unknown as Record<string, unknown>,
            this._id
        )
    }

    /**
     * The workbook's enum sets — the option lists `enum` / `multiSelect` fields
     * draw from.
     *
     * A field's declaration names a set by id and does not carry it, so without
     * this a host can read the declaration and still not know what is allowed.
     * That was every headless host's position while the sets lived in the
     * browser's AppData blob.
     *
     * Ids and labels only: a variant's colour is presentation and stays in the
     * host, keyed by variant id.
     */
    public getEnumSets(): Result<readonly EnumSetInfo[]> {
        return rpc('getEnumSets', undefined, this._id)
    }

    /**
     * The workbook's defined names, ordered by name. Each definition is
     * sheet-qualified (`Sheet1!$B$2:$B$9`) so it reads the same from any sheet.
     * Define, rename and remove them with the `defineName` / `renameName` /
     * `removeName` payloads.
     */
    public getDefinedNames(): Result<readonly DefinedNameInfo[]> {
        return rpc('getDefinedNames', undefined, this._id)
    }

    /**
     * Every duplicated block row key in the workbook.
     *
     * The engine refuses to CREATE a duplicate: a transaction that would leave
     * two records of one block sharing a key is rejected whole. That guard
     * judges only the keys the transaction itself wrote, so a block that
     * arrived already broken — from an .xlsx written elsewhere, or by an older
     * build — stays editable rather than being locked out of its own repair.
     *
     * This is the other half. Nothing surfaces those on its own: `BLOCKREF`
     * resolves a repeated key to its first match and reports no error, so one
     * record is unreachable and every aggregate over the block counts the
     * reachable one twice, silently. Poll it at a decision point (opening a
     * file, before trusting a total) and filter by sheet or block yourself.
     *
     * An empty key is not a duplicate — that is what an inserted row starts
     * life with, and it is unaddressable rather than wrong.
     */
    public duplicateBlockKeys(): Result<readonly DuplicateBlockKey[]> {
        return rpc('duplicateBlockKeys', undefined, this._id)
    }

    /**
     * Enumerate blocks across the workbook.
     *
     * Scope:
     *   - `sheetId` set → only that sheet
     *   - `sheetIdx` set → resolve to sheetId, then that sheet
     *   - neither set → every sheet
     * `sheetId` wins if both are set.
     */
    public getAllBlocks(params?: {
        sheetIdx?: number
        sheetId?: number
    }): Result<readonly BlockInfo[]> {
        return rpc(
            'getAllBlocks',
            {
                sheetIdx: params?.sheetIdx,
                sheetId: params?.sheetId,
            } as unknown as Record<string, unknown>,
            this._id
        )
    }

    // ---- Named checkpoints --------------------------------------------
    //
    // Save / delete / list go through dedicated RPCs (not the
    // transaction pipeline) — they manage session-only checkpoint
    // storage and don't touch sheet state. To restore, send a normal
    // `restoreCheckpoint` payload via handleTransaction; that lands on
    // the undo stack so users can Ctrl-Z to reverse the restore.

    /** Snapshot the current workbook state under `label`. Overwrites
     *  any existing checkpoint with the same label. Returns the number
     *  of checkpoints currently stored after this save. */
    public saveCheckpoint(label: string, description?: string): Result<number> {
        return rpc(
            'saveCheckpoint',
            {label, description} as unknown as Record<string, unknown>,
            this._id
        )
    }

    /** Drop a named checkpoint. Returns `true` if it existed. */
    public deleteCheckpoint(label: string): Result<boolean> {
        return rpc(
            'deleteCheckpoint',
            {label} as unknown as Record<string, unknown>,
            this._id
        )
    }

    /** List all checkpoints (newest first). */
    public listCheckpoints(): Result<
        ReadonlyArray<{label: string; description?: string}>
    > {
        return rpc('listCheckpoints', undefined, this._id)
    }

    private _inputAsyncResult(r: AsyncFuncResult): ActionEffect {
        return input_async_result(this._id, r) as ActionEffect
    }

    private _onCellUpdate() {
        this._cellUpdatedCallbacks.forEach((exec) => {
            exec()
        })
    }

    private _onSheetUpdate() {
        this._sheetInfoUpdatedCallbacks.forEach((exec) => {
            exec()
        })
    }

    private _cellUpdatedCallbacks: Callback[] = []
    private _sheetInfoUpdatedCallbacks: Callback[] = []
    private _headerUpdatedCallbacks: Array<
        (sheetIdxes: readonly number[]) => void
    > = []

    // NOTE: keyed by SheetCellId OBJECT identity, while execTransaction looks
    // up the fresh objects each ActionEffect carries, so these lookups do not
    // match. logisheets-engine's client keys by a string form instead.
    private _cellValueChangedCallbacks: Map<SheetCellId, Callback[]> = new Map()
    private _cellRemovedCallbacks: Map<SheetCellId, Callback[]> = new Map()
    // The book id which is generated by `WASM`
    private _id: number

    private _blockManager!: BlockManager
    private _calculator = new Calculator()
}
