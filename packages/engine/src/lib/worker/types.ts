/**
 * Worker types and constants used for communication between main thread and workers.
 */

import type {
    BlockInfo,
    CellInfo,
    CellPosition,
    DisplayWindowWithStartPoint,
    ErrorMessage,
    SheetDimension,
    SheetInfo,
    MergeCell,
    ReproducibleCell,
    Value,
    FormulaDisplayInfo,
    BlockDisplayInfo,
    ActionEffect,
    CellCoordinate,
    BlockSortOrder,
    BlockFilterValues,
} from 'logisheets-web'

import type {ColFitWidth, Grid, RowFitHeight} from '$types/index'
export type {ColFitWidth, RowFitHeight} from '$types/index'

// ============================================================================
// Worker Update Events - Posted from worker to main thread
// ============================================================================

export const enum WorkerUpdate {
    Cell = 0,
    Sheet = 1,
    CellAndSheet = 2,
    Ready = 3,
    CellValueChanged = 4,
    CellRemoved = 5,
    /// Posted after a transaction whose payloads changed row/column
    /// dimensions on one or more sheets. `result` carries the affected
    /// sheet indices (readonly number[]).
    HeaderUpdated = 6,
}

// ============================================================================
// Workbook Worker Method Names
// ============================================================================

export enum MethodName {
    GetSheetDimension = 'getSheetDimension',
    GetDependents = 'getDependents',
    GetPrecedents = 'getPrecedents',
    GetLinkableBlocks = 'getLinkableBlocks',
    GetLinks = 'getLinks',
    GetAllSheetInfo = 'getAllSheetInfo',
    GetFormulaFunctionNames = 'getFormulaFunctionNames',
    GetDisplayWindow = 'getDisplayWindow',
    GetBlockDisplayWindow = 'getBlockDisplayWindow',
    GetCell = 'getCell',
    GetCellListValidation = 'getCellListValidation',
    GetCells = 'getCells',
    GetCellsExceptWindow = 'getCellsExceptWindow',
    PredictFill = 'predictFill',
    PlanMoveCells = 'planMoveCells',
    ReadCellsForCopy = 'readCellsForCopy',
    GetBlockInfo = 'getBlockInfo',
    GetCellPosition = 'getCellPosition',
    Undo = 'undo',
    Redo = 'redo',
    UndoWithKey = 'undoWithKey',
    RedoWithKey = 'redoWithKey',
    SetWriteLock = 'setWriteLock',
    HandleTransactionWithKey = 'handleTransactionWithKey',
    CleanHistory = 'cleanHistory',
    HandleTransaction = 'handleTransaction',
    HandleTransactionWithoutEvents = 'handleTransactionWithoutEvents',
    LoadWorkbook = 'loadWorkbook',
    IsReady = 'isReady',
    GetMergedCells = 'getMergedCells',
    GetComments = 'getComments',
    GetCellImages = 'getCellImages',
    GetCharts = 'getCharts',
    GetConditionalFormattingRules = 'getConditionalFormattingRules',
    CalcCondition = 'calcCondition',
    GetCellIdByBlockRef = 'getCellIdByBlockRef',

    ExportBlockData = 'exportBlockData',
    GetTempStatusChanges = 'getTempStatusChanges',
    CheckFormula = 'checkFormula',
    Save = 'save',

    CleanupTempStatus = 'cleanupTempStatus',
    IsInTempMode = 'isInTempMode',
    GetTempSteps = 'getTempSteps',
    GetReviewIssue = 'getReviewIssue',
    SetStepFeedback = 'setStepFeedback',
    RollbackTempStatus = 'rollbackTempStatus',
    ViewTempStep = 'viewTempStep',
    GetHistory = 'getHistory',
    GetHistoryChanges = 'getHistoryChanges',
    ViewVersion = 'viewVersion',
    ResumeFrom = 'resumeFrom',
    CommitTempStatusWith = 'commitTempStatusWith',
    ToggleStatus = 'toggleStatus',
    CommitTempStatus = 'commitTempStatus',
    BatchGetCellInfoById = 'batchGetCellInfoById',
    BatchGetCellCoordinateWithSheetById = 'batchGetCellCoordinateWithSheetById',
    GetSheetNameByIdx = 'getSheetNameByIdx',

    LookupAppendixUpward = 'lookupAppendixUpward',

    GetBlockRowId = 'getBlockRowId',
    GetBlockColId = 'getBlockColId',

    GetSheetIdx = 'getSheetIdx',
    GetSheetId = 'getSheetId',
    GetBlockValues = 'getBlockValues',
    GetBlockSortOrder = 'getBlockSortOrder',
    GetBlockFilterValues = 'getBlockFilterValues',
    PivotPlan = 'pivotPlan',
    PivotExcelNote = 'pivotExcelNote',
    PivotPlanFor = 'pivotPlanFor',
    MayModifyBlock = 'mayModifyBlock',
    CheckFieldValidation = 'checkFieldValidation',
    GetDataValidation = 'getDataValidation',
    CheckDataValidation = 'checkDataValidation',
    GetHyperlink = 'getHyperlink',
    GetBlockModifyInfo = 'getBlockModifyInfo',
    GetAvailableBlockId = 'getAvailableBlockId',

    GetDiyCellIdWithBlockId = 'getDiyCellIdWithBlockId',

    GetReproducibleCell = 'getReproducibleCell',
    GetReproducibleCells = 'getReproducibleCells',
    GetCellValue = 'getCellValue',

    GetShadowCellId = 'getShadowCellId',
    GetShadowCellIds = 'getShadowCellIds',
    GetShadowInfoById = 'getShadowInfoById',
    GetCellId = 'getCellId',

    GetDisplayUnitsOfFormula = 'getDisplayUnitsOfFormula',

    GetNextVisibleCell = 'getNextVisibleCell',

    GetDataBoundary = 'getDataBoundary',

    GetAllBlockFields = 'getAllBlockFields',
    DuplicateBlockKeys = 'duplicateBlockKeys',
    GetEnumSets = 'getEnumSets',
    GetDefinedNames = 'getDefinedNames',
    GetBlockOpForPayloads = 'getBlockOpForPayloads',
    GetBlockOpPolicies = 'getBlockOpPolicies',
    GetAppData = 'getAppData',
    GetVersion = 'getVersion',
    GetFullyCoveredBlocks = 'getFullyCoveredBlocks',
    GetAllBlocks = 'getAllBlocks',
    SaveCheckpoint = 'saveCheckpoint',
    DeleteCheckpoint = 'deleteCheckpoint',
    ListCheckpoints = 'listCheckpoints',
}

// ============================================================================
// Offscreen Worker Method Names
// ============================================================================

export enum OffscreenRenderName {
    Render = 'render',
    Resize = 'resize',
    Init = 'init',
    Dispose = 'dispose',
    GetRowFitHeights = 'getRowFitHeights',
    GetColFitWidths = 'getColFitWidths',
    SetGridLines = 'setGridLines',
    SetZoom = 'setZoom',
    SetShowCellValues = 'setShowCellValues',
    SetShowFormulas = 'setShowFormulas',
}

// ============================================================================
// Worker Result Type
// ============================================================================

export type Result<T> = T | ErrorMessage

/** A rectangle's cells for the clipboard, three parallel row-major lists. */
export interface CellsForCopy {
    infos: readonly CellInfo[]
    cells: readonly ReproducibleCell[]
    /** Each value as the grid displays it. */
    texts: readonly string[]
}

// ============================================================================
// Workbook Worker Interface
// ============================================================================

export interface IWorkbookWorker {
    isReady(): Result<boolean>
    getAllSheetInfo(): Result<readonly SheetInfo[]>
    getFormulaFunctionNames(): Result<readonly string[]>
    getDisplayWindow(params: any): Result<DisplayWindowWithStartPoint>
    getCell(params: any): Result<CellInfo>
    getCells(params: any): Result<readonly CellInfo[]>
    getReproducibleCell(params: any): Result<ReproducibleCell>
    getReproducibleCells(params: any): Result<readonly ReproducibleCell[]>
    getValue(params: any): Result<Value>
    getBlockInfo(params: any): Result<BlockInfo>
    getCellPosition(params: any): Result<CellPosition>
    getSheetDimension(sheetIdx: number): Result<SheetDimension>
    undo(): Result<boolean>
    redo(): Result<boolean>
    handleTransaction(params: any): Result<ActionEffect>
    loadWorkbook(params: any): Result<void>
    getSheetIdx(params: any): Result<number>
    getBlockValues(params: any): Result<readonly string[]>
    getBlockSortOrder(params: any): Result<BlockSortOrder>
    getBlockFilterValues(params: any): Result<BlockFilterValues>
    getAvailableBlockId(params: any): Result<number>
    getSheetId(params: any): Result<number>
    getDisplayUnitsOfFormula(f: string): Result<FormulaDisplayInfo>
    getWorkbook(): any
}

// ============================================================================
// Offscreen Worker Interface
// ============================================================================

export interface IOffscreenWorker {
    render(
        canvasId: number,
        sheetId: number,
        anchorX: number,
        anchorY: number
    ): Result<Grid>
    resize(
        canvasId: number,
        width: number,
        height: number,
        dpr: number
    ): Result<Grid>
    init(canvasId: number, canvas: OffscreenCanvas, dpr: number): void
    getRowFitHeights(
        sheetIdx: number,
        fromRow: number,
        toRow: number,
        force?: boolean
    ): Result<RowFitHeight[]>
    getColFitWidths(
        sheetIdx: number,
        fromCol: number,
        toCol: number
    ): Result<ColFitWidth[]>
}

// ============================================================================
// Worker Request/Response Types
// ============================================================================

export interface WorkerRequest {
    id: number
    m: string
    args?: any
}

export interface WorkerResponse {
    id: number
    result?: any
    error?: any
}

export interface OffscreenRequest {
    rid: number
    m: string
    args?: any
}

export interface OffscreenResponse {
    rid: number
    result?: any
    error?: any
}
