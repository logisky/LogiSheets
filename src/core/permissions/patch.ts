import {isFollowing} from '@/core/follow'
import {
    BlockActor,
    BlockModifyInfo,
    BlockOp,
    BlockOpPolicy,
    WorkbookClient,
    Transaction,
    Payload,
    isErrorMessage,
} from 'logisheets-engine'
import type {BlockDisplayInfo, EarlierCellWrite} from 'logisheets-engine'
import {toast} from 'react-toastify'
import {getEngine} from '@/core/engine'
import {fieldAt} from './field-editable'
import type {BlockInfo} from 'logisheets-web'
import {callerRegistry} from 'logisheets-core'
import i18n from '@/core/i18n/i18n'
import {globalStore} from '@/store'
import {queryLedger} from '@/core/data-connections'
import {insideGroup} from '@/components/temp-mode/HistoryDialogs'

const CALLER_UUID_KEY = '__callerUuid'
const PATCHED_FLAG = '__logisheetsPermPatched'

declare module 'logisheets-engine' {
    interface WorkbookClient {
        validate(transaction: unknown, callerUuid: string): Promise<boolean>
    }
}

interface ParamsWithCaller {
    transaction: Transaction
    temp?: boolean
    [CALLER_UUID_KEY]?: string
}

/**
 * One id for every "that cell is not yours to write" toast of one attempt, so
 * the first and most specific is the one shown.
 */
export const WRITE_REFUSED_TOAST = 'write-refused'

function permissionDeniedError() {
    return {msg: 'permission denied by modify policy', ty: 403}
}

/**
 * Which of the block's declared operations a payload counts as.
 *
 * The table comes from the ENGINE, which is what defines the operations. It
 * used to be spelled out here, and the craft runtime and Watson each had their
 * own notion — which is how the same payload comes to be governed by different
 * rules depending on who sent it. Static, so it is fetched once and cached.
 *
 * `undefined` means the payload is not one a block can single out; those keep
 * the owner check below rather than silently becoming unguarded.
 */
let opTable: Map<string, BlockOp> | undefined
let opTableLoading: Promise<void> | undefined

/** Drop the cached table. For tests; the mapping is static in a real session. */
export function resetOpTableForTest(): void {
    opTable = undefined
    opTableLoading = undefined
}

export async function loadOpTable(client: WorkbookClient): Promise<void> {
    if (opTable) return
    if (!opTableLoading) {
        opTableLoading = (async () => {
            const got = await client.getBlockOpForPayloads()
            if (!isErrorMessage(got)) {
                opTable = new Map(got.map((e) => [e.payloadType, e.op]))
            }
        })().finally(() => {
            opTableLoading = undefined
        })
    }
    await opTableLoading
}

export function blockOpForPayload(type: string): BlockOp | undefined {
    return opTable?.get(type)
}

/**
 * Ask the engine whether this caller may perform `op` on the block.
 *
 * The decision deliberately is not made here: the block's owner and its
 * per-operation policies are saved in the file, and the same question is asked
 * by the craft runtime and by Watson, so re-implementing the rules in the app
 * is how the three come to disagree. `undefined` when the engine cannot say
 * (no such block, or an unidentified caller), leaving the caller to fall back.
 */
async function mayCallerModify(
    client: WorkbookClient,
    sheetIdx: number,
    blockId: number,
    op: BlockOp,
    callerUuid: string
): Promise<boolean | undefined> {
    const resolved = callerRegistry.resolveActor(callerUuid)
    if (!resolved) return undefined
    const actor: BlockActor =
        resolved.type === 'user'
            ? 'user'
            : {type: 'craft', value: resolved.craftId}
    const verdict = await client.mayModifyBlock({sheetIdx, blockId, op, actor})
    if (isErrorMessage(verdict)) return undefined
    return verdict
}

/** A block's governance metadata, read once per block per transaction. */
async function modifyInfo(
    client: WorkbookClient,
    cache: Map<string, BlockModifyInfo | undefined>,
    ref: {sheetIdx: number; blockId: number}
): Promise<BlockModifyInfo | undefined> {
    const key = `${ref.sheetIdx}-${ref.blockId}`
    if (cache.has(key)) return cache.get(key)
    const got = await client.getBlockModifyInfo({
        sheetIdx: ref.sheetIdx,
        blockId: ref.blockId,
    })
    const info = isErrorMessage(got) ? undefined : got
    cache.set(key, info)
    return info
}

/**
 * Whether the caller is the block's owner according to the *saved* owner.
 *
 * A fact check, not a policy decision, so it belongs here rather than in the
 * core: `resolveActor` turns the session uuid back into the craft id that a
 * block's `owner` was written as.
 */
export function isPersistedOwner(
    info: BlockModifyInfo | undefined,
    callerUuid: string
): boolean {
    if (!info?.owner) return false
    const resolved = callerRegistry.resolveActor(callerUuid)
    return resolved?.type === 'craft' && resolved.craftId === info.owner
}

/**
 * Whether the block states a policy for `op` at all — an explicit override, or
 * a default that is not simply "anyone".
 *
 * Asked of the ENGINE rather than reconstructed from `modifyPolicy` and
 * `permissions` here. It is not a permission decision (that is
 * `mayModifyBlock`'s), it is the difference between a block that says "anyone
 * may" and one that says nothing — and a block created with an `owner` but no
 * policy falls in the second group, where the owner check below still applies.
 * Reading an unstated policy as "anyone" would make such a block LESS protected
 * than it was before the engine knew about policies.
 */
async function declaresPolicy(
    client: WorkbookClient,
    cache: Map<string, readonly BlockOpPolicy[] | undefined>,
    ref: {sheetIdx: number; blockId: number},
    op: BlockOp
): Promise<boolean> {
    const key = `${ref.sheetIdx}-${ref.blockId}`
    let policies = cache.get(key)
    if (!cache.has(key)) {
        const got = await client.getBlockOpPolicies(ref)
        policies = isErrorMessage(got) ? undefined : got
        cache.set(key, policies)
    }
    return policies?.find((p) => p.op === op)?.stated ?? false
}

/**
 * The transaction as it may be written: signed, and with every data source it
 * records either the host's own record or stripped of the claim to be one.
 *
 * An unsigned write reaching here is the person's — crafts and Watson sign
 * theirs on the way — unless the caller id says it is a craft's.
 */
export function attest(tx: Transaction, callerUuid: string): Transaction {
    const actor = callerRegistry.resolveActor(callerUuid)
    const author =
        tx.meta?.author ??
        (actor?.type === 'craft'
            ? `craft:${actor.craftId}`
            : actor?.type === 'user'
              ? 'user'
              : undefined)
    const payloads = tx.payloads.some((p) => p.type === 'setBlockSources')
        ? tx.payloads.map((p) =>
              p.type === 'setBlockSources'
                  ? {
                        ...p,
                        value: {
                            ...p.value,
                            sources: p.value.sources.map((s) =>
                                queryLedger.vouch(s)
                            ),
                        },
                    }
                  : p
          )
        : tx.payloads
    return {
        ...tx,
        payloads,
        meta: {...tx.meta, ...(author ? {author} : {})},
    }
}

function isBlockPayload(payload: Payload): boolean {
    const blockTypes = [
        'blockInput',
        'moveBlock',
        'removeBlock',
        'resizeBlock',
        'convertBlock',
        'bindFormSchema',
        'bindRandomSchema',
        // Rewriting a field's value or validation rule changes what the block
        // computes and what it accepts — as much a schema change as rebinding
        // it, and governed the same way.
        'upsertFieldFormulas',
        'upsertFieldRenderInfo',
        'blockStyleUpdate',
        'blockLineStyleUpdate',
        'blockLineNameFieldUpdate',
        'insertColsInBlock',
        'deleteColsInBlock',
        'insertRowsInBlock',
        'deleteRowsInBlock',
        'reorderBlockLines',
        'moveBlockLine',
        'setBlockDescription',
        'setBlockSources',
        'setBlockPermissions',
    ]
    return blockTypes.includes(payload.type)
}

function getBlockRefFromPayload(
    payload: Payload
): {sheetIdx: number; blockId: number} | undefined {
    const v = payload.value as unknown as Record<string, unknown>
    if (
        payload.type === 'moveBlock' ||
        payload.type === 'removeBlock' ||
        payload.type === 'resizeBlock' ||
        payload.type === 'convertBlock'
    ) {
        return {
            sheetIdx: v.sheetIdx as number,
            blockId: v.id as number,
        }
    }
    if ('blockId' in v && 'sheetIdx' in v) {
        return {
            sheetIdx: v.sheetIdx as number,
            blockId: v.blockId as number,
        }
    }
    return undefined
}

/**
 * Read the per-cell UserEditable shadow value (if any). The engine
 * installs the shadow's formula at BindFormSchema / InsertRowsInBlock
 * time; calling getShadowCellId with kind='userEditable' gets the
 * ephemeral id, then a single getCell read returns the current bool.
 *
 * Returns:
 *   - `true`  — formula evaluated truthy → allow the edit
 *   - `false` — formula evaluated falsy / error → reject the edit
 *   - `undefined` — no userEditable formula on this field → caller
 *                   should fall back to the static userEditable flag
 *                   and block-owner rules.
 */
async function lookupUserEditableShadow(
    client: WorkbookClient,
    sheetIdx: number,
    row: number,
    col: number
): Promise<boolean | undefined> {
    try {
        const shadowSheetCellId = await client.getShadowCellId({
            sheetIdx,
            rowIdx: row,
            colIdx: col,
            kind: 'userEditable',
        })
        if (isErrorMessage(shadowSheetCellId)) return undefined
        if (shadowSheetCellId.cellId.type !== 'ephemeralCell') return undefined
        const shadowId = shadowSheetCellId.cellId.value as number
        // No formula installed → engine still allocates an id on demand
        // (idempotent), but its cell value will be `empty`. Treat empty
        // as "no rule" so callers fall through. A populated shadow that
        // evaluates to false is a real reject.
        const info = await client.getShadowInfoById({shadowId})
        if (isErrorMessage(info)) return undefined
        const v = info.value
        if (v === 'empty') return undefined
        if (v.type === 'bool') return v.value
        // Truthy/falsy coercion for non-bool results: number 0 → false,
        // anything else → true (Excel semantics). Error values → false
        // (fail-closed).
        if (v.type === 'number') return v.value !== 0
        if (v.type === 'str') return v.value !== ''
        if (v.type === 'error') return false
        return undefined
    } catch {
        return undefined
    }
}

async function validateCellInput(
    client: WorkbookClient,
    payload: Payload,
    callerUuid: string,
    modifyInfoCache: Map<string, BlockModifyInfo | undefined>,
    policyCache: Map<string, readonly BlockOpPolicy[] | undefined>,
    earlier: readonly EarlierCellWrite[]
): Promise<boolean> {
    if (
        !(await mayWriteHere(
            client,
            payload,
            callerUuid,
            modifyInfoCache,
            policyCache
        ))
    ) {
        return false
    }
    // Being allowed to write here is a separate question from being allowed to
    // write THIS — a value the field's validation rule rejects. Asked last, so
    // a write refused for any other reason never reaches the extra RPC.
    return mayWriteAViolatingValue(client, payload, callerUuid, earlier)
}

/**
 * Whether the caller may write a value the field's validation rule rejects.
 *
 * `true` whenever there is nothing to gate: no rule on this field, or a value
 * that satisfies it. When the value does violate, the block's
 * `overrideValidation` policy decides — left unstated it falls back to the
 * block's own policy, which for an ordinary block is `all`, i.e. exactly what
 * happened before this gate existed: the value lands and the marker shows.
 *
 * A craft seeding a row it knows is incomplete is the case this protects: the
 * owner keeps writing while a person typing into the same block is held to the
 * rule.
 */
async function mayWriteAViolatingValue(
    client: WorkbookClient,
    payload: Payload,
    callerUuid: string,
    earlier: readonly EarlierCellWrite[]
): Promise<boolean> {
    const v = payload.value as {
        sheetIdx: number
        row: number
        col: number
        content: string
    }
    const verdict = await client.checkFieldValidation({
        sheetIdx: v.sheetIdx,
        row: v.row,
        col: v.col,
        proposed: v.content ?? '',
        // The transaction lands in order, so judge this write after the ones
        // before it. Judged against the workbook as it was, a paste that adds
        // a name to one table and uses it in another was refused as a whole.
        earlier: earlier.length > 0 ? [...earlier] : undefined,
    })
    if (isErrorMessage(verdict)) return true
    if (!verdict.hasRule || !verdict.violates) return true

    const sheetCellId = await client.getCellId({
        sheetIdx: v.sheetIdx,
        rowIdx: v.row,
        colIdx: v.col,
    })
    if (isErrorMessage(sheetCellId)) return true
    if (sheetCellId.cellId.type !== 'blockCell') return true

    const allowed = await mayCallerModify(
        client,
        v.sheetIdx,
        sheetCellId.cellId.value.blockId,
        'overrideValidation',
        callerUuid
    )
    // `undefined` means the caller could not be identified; don't turn an
    // unknown actor into a refusal on the strength of a validation rule.
    if (allowed === false) {
        // The one refusal in this file worth spelling out: the person can see
        // the cell, the value looks reasonable to them, and the rule that
        // rejected it lives in the block's schema where they will not think to
        // look. Quote it.
        toast.error(
            `“${v.content}” doesn’t satisfy this field’s validation rule (${verdict.rule}), and this block doesn’t allow overriding it.`,
            {toastId: WRITE_REFUSED_TOAST}
        )
        return false
    }
    return true
}

/**
 * Excel's data-validation alert, for a value a person types into a cell.
 *
 * Only a lone typed value is judged: Excel does not validate paste, fill or
 * replace either, and those still land and are flagged by the cell's marker.
 * A craft is a program, like a VBA macro, and is not stopped. "Stop" refuses
 * the value; "Warning" and "Information" keep it and say so.
 */
async function passesDataValidation(
    client: WorkbookClient,
    payload: Payload,
    callerUuid: string
): Promise<boolean> {
    if (callerRegistry.resolveActor(callerUuid)?.type === 'craft') return true
    const v = payload.value as {
        sheetIdx: number
        row: number
        col: number
        content: string
    }
    const verdict = await client.checkDataValidation({
        sheetIdx: v.sheetIdx,
        row: v.row,
        col: v.col,
        proposed: v.content ?? '',
    })
    if (isErrorMessage(verdict) || !verdict.hasRule || !verdict.violates)
        return true
    const message =
        verdict.error ||
        i18n.t(
            verdict.errorStyle === 'stop' ? 'ui.dv.refused' : 'ui.dv.warned',
            {value: v.content}
        )
    const text = verdict.errorTitle
        ? `${verdict.errorTitle}: ${message}`
        : message
    switch (verdict.errorStyle) {
        case 'warning':
            toast.warning(text)
            return true
        case 'information':
            toast.info(text)
            return true
        default:
            toast.error(text)
            return false
    }
}

async function mayWriteHere(
    client: WorkbookClient,
    payload: Payload,
    callerUuid: string,
    modifyInfoCache: Map<string, BlockModifyInfo | undefined>,
    policyCache: Map<string, readonly BlockOpPolicy[] | undefined>,
    /** The block written to, when known: it may be scrolled out of the grid. */
    block?: BlockInfo
): Promise<boolean> {
    const v = payload.value as {
        sheetIdx: number
        row: number
        col: number
    }
    const sheetCellId = await client.getCellId({
        sheetIdx: v.sheetIdx,
        rowIdx: v.row,
        colIdx: v.col,
    })
    if (isErrorMessage(sheetCellId)) {
        return true
    }
    if (sheetCellId.cellId.type !== 'blockCell') {
        return true
    }
    const blockCellId = sheetCellId.cellId.value
    const blockId = blockCellId.blockId
    const owner = callerRegistry.getBlockOwner(v.sheetIdx, blockId)

    // Dynamic editability formula takes precedence over the static
    // flag — the formula lets the schema author express conditions
    // like "editable only while level<3". Only consult the shadow when
    // the schema actually declares an editability formula for this
    // field (post-Phase-1+2 authoritative source); otherwise we skip
    // the extra RPC and avoid allocating a wasteful shadow id.
    if (
        await lookupFieldEditabilityFormula(
            client,
            v.sheetIdx,
            blockId,
            blockCellId.col
        )
    ) {
        const dynamicEditable = await lookupUserEditableShadow(
            client,
            v.sheetIdx,
            v.row,
            v.col
        )
        if (dynamicEditable === true) return true
        if (dynamicEditable === false) return false
        // Shadow read returned `undefined` (no formula installed
        // or value still 'empty'). This means the craft declared
        // a userEditable formula on the FieldInfo but never
        // installed the corresponding shadow — a bug in the
        // craft's setup, not a permission decision. Fall through
        // to the static-flag / owner check below so we don't
        // silently grant blanket access.
    }

    // Field-level override: if this cell's field has an explicit
    // userEditable flag, that flag wins over the block-owner check.
    // Otherwise (undefined) we fall back to block-owner rules.
    const fieldEditable = lookupFieldUserEditable(
        v.sheetIdx,
        blockId,
        blockCellId.row,
        blockCellId.col,
        block
    )
    if (fieldEditable === true) {
        return true
    }

    const info = await modifyInfo(client, modifyInfoCache, {
        sheetIdx: v.sheetIdx,
        blockId,
    })
    const isOwner = isPersistedOwner(info, callerUuid) || owner === callerUuid

    // A field marked non-editable is off limits to everyone but the craft that
    // maintains it — a computed column, typically. Finer than the block's own
    // policy, so it is decided first and either notion of ownership counts.
    if (fieldEditable === false && !isOwner) {
        return false
    }

    // Then the block's `cellInput` policy. This is the path a person typing
    // into a cell takes (the grid sends `cellInput`, not `blockInput`), so
    // without it the policy would be the one nobody enforced.
    const allowed = await mayCallerModify(
        client,
        v.sheetIdx,
        blockId,
        'cellInput',
        callerUuid
    )
    if (allowed === false) {
        return false
    }
    if (
        allowed === true &&
        (await declaresPolicy(
            client,
            policyCache,
            {sheetIdx: v.sheetIdx, blockId},
            'cellInput'
        ))
    ) {
        return true
    }

    // The block declares nothing about typing: keep the older in-memory owner
    // rule rather than letting an unstated policy read as "anyone may".
    if (owner !== undefined && owner !== callerUuid) {
        return false
    }
    return true
}

/**
 * Whether the field permits user writes, as the SCHEMA declares it.
 *
 * Read off the block's schema, which the grid already carries — this used to
 * go through the caller registry to a renderId and then into the host's own
 * field store, three hops to reach a flag the schema now states. Returns
 * `boolean | string | undefined`:
 *   - `boolean` — static decision (`false` blocks edits permanently).
 *   - `string`  — a formula. The patch path doesn't evaluate formulas
 *     synchronously (that would require an async shadow lookup per
 *     payload); it routes through {@link lookupUserEditableShadow}
 *     when a string is present.
 *   - `undefined` — fall back to block-owner rules.
 */
function lookupFieldUserEditable(
    sheetIdx: number,
    blockId: number,
    blockRow: number,
    blockCol: number,
    known?: BlockInfo
): boolean | string | undefined {
    try {
        const info =
            known ??
            getEngine()
                .getGrid()
                ?.blockInfos?.find(
                    (b: BlockDisplayInfo) =>
                        b.info.sheetIdx === sheetIdx &&
                        b.info.blockId === blockId
                )?.info
        if (!info) return undefined
        const field = fieldAt(
            info,
            info.rowStart + blockRow,
            info.colStart + blockCol
        )
        switch (field?.writePolicy) {
            case 'ownerOnly':
                return false
            case 'anyone':
                return true
            default:
                // `inherit`, or no schema field: the field says nothing, so
                // the block's own owner rules decide.
                return undefined
        }
    } catch {
        return undefined
    }
}

/**
 * "Does this field declare a dynamic editability formula?" — used by
 * validateCellInput to gate whether to look up the per-cell shadow.
 * Reads `BlockInfo.schema.fields[i].editabilityFormula` directly from
 * the Rust schema (the authoritative source since Phase 1+2). One
 * extra getBlockInfo RPC per validate; cheap because schema fetch
 * doesn't trigger calc.
 *
 * `blockCol` is the col index relative to the block's master cell
 * (the same form callers pass elsewhere); schema entries store `idx`
 * with the same convention for RowSchemas.
 */
async function lookupFieldEditabilityFormula(
    client: WorkbookClient,
    sheetIdx: number,
    blockId: number,
    blockCol: number
): Promise<boolean> {
    try {
        const sheetId = await client.getSheetId({sheetIdx})
        if (isErrorMessage(sheetId)) return false
        const info = await client.getBlockInfo({sheetId, blockId})
        if (isErrorMessage(info)) return false
        const schema = info.schema
        if (!schema) return false
        const entry = schema.fields.find((f) => f.idx === blockCol)
        const t = entry?.editabilityFormula
        return typeof t === 'string' && t.trim() !== ''
    } catch {
        return false
    }
}

/** A cell some payload writes, as the text it would be typed as. */
interface CellWrite {
    sheetIdx: number
    row: number
    col: number
    content: string
}

/** The cells a `reproduceCells` or `cellClear` writes; none for the others. */
function writesOf(payload: Payload): CellWrite[] {
    if (payload.type === 'cellClear') {
        const {sheetIdx, row, col} = payload.value
        return [{sheetIdx, row, col, content: ''}]
    }
    if (payload.type !== 'reproduceCells') return []
    const {sheetIdx, startRow, startCol, cells} = payload.value
    const first = cells[0]?.coordinate
    return cells.map(({coordinate, value}) => ({
        sheetIdx,
        row: startRow + coordinate.row - first.row,
        col: startCol + coordinate.col - first.col,
        content:
            value === 'empty'
                ? ''
                : value.type === 'bool'
                  ? String(value.value).toUpperCase()
                  : String(value.value),
    }))
}

/**
 * Judge pasted and cleared cells as if each had been typed, but affordably: a
 * paste is thousands of cells, so only those inside a block are looked at, and
 * a field is asked about once unless its answer differs by record.
 *
 * Cells of a computed field are passed over: the engine leaves them alone, so
 * a paste across one is not an attempt to write it.
 */
class BulkWriteCheck {
    private _blocks = new Map<number, readonly BlockInfo[]>()
    private _verdicts = new Map<string, boolean>()

    constructor(
        private readonly _client: WorkbookClient,
        private readonly _callerUuid: string,
        private readonly _modifyInfo: Map<string, BlockModifyInfo | undefined>,
        private readonly _policies: Map<
            string,
            readonly BlockOpPolicy[] | undefined
        >
    ) {}

    private async _blocksOf(sheetIdx: number): Promise<readonly BlockInfo[]> {
        const known = this._blocks.get(sheetIdx)
        if (known) return known
        const got = await this._client.getAllBlocks({sheetIdx})
        const blocks = isErrorMessage(got) ? [] : got
        this._blocks.set(sheetIdx, blocks)
        return blocks
    }

    async allows(payload: Payload, earlier: EarlierCellWrite[]) {
        for (const w of writesOf(payload)) {
            const block = (await this._blocksOf(w.sheetIdx)).find(
                (b) =>
                    w.row >= b.rowStart &&
                    w.row < b.rowStart + b.rowCnt &&
                    w.col >= b.colStart &&
                    w.col < b.colStart + b.colCnt
            )
            if (!block) {
                if (payload.type === 'cellClear') earlier.push(w)
                continue
            }
            const field = fieldAt(block, w.row, w.col)
            if (field?.valueFormula) continue
            const typed = {type: 'cellInput', value: w} as Payload
            const key = `${w.sheetIdx}-${block.blockId}-${field?.idx}`
            let ok = field?.editabilityFormula
                ? undefined
                : this._verdicts.get(key)
            if (ok === undefined) {
                ok = await mayWriteHere(
                    this._client,
                    typed,
                    this._callerUuid,
                    this._modifyInfo,
                    this._policies,
                    block
                )
                this._verdicts.set(key, ok)
            }
            if (!ok) {
                // A paste says so itself, in the plural.
                if (payload.type === 'cellClear')
                    toast.error(i18n.t('ui.cell.readOnly'), {
                        toastId: WRITE_REFUSED_TOAST,
                    })
                return false
            }
            if (
                payload.type === 'reproduceCells' &&
                field?.validationFormula &&
                !(await mayWriteAViolatingValue(
                    this._client,
                    typed,
                    this._callerUuid,
                    earlier
                ))
            )
                return false
            earlier.push(w)
        }
        return true
    }
}

function applyPatch() {
    const proto = WorkbookClient.prototype as unknown as Record<string, unknown>
    if (proto[PATCHED_FLAG]) return
    proto[PATCHED_FLAG] = true

    if (typeof proto.validate !== 'function') {
        proto.validate = async function (
            this: WorkbookClient,
            transaction: unknown,
            callerUuid: string
        ): Promise<boolean> {
            const tx = transaction as Transaction
            // The payload -> operation table, from the engine. Loaded before
            // anything is judged: without it every payload reads as
            // ungoverned, which would quietly stop enforcing the blocks'
            // declared policies. Static, so this is one RPC per session.
            await loadOpTable(this)
            // One metadata read per distinct block, not per payload: a
            // transaction touching a block usually touches it several times.
            const policyCache = new Map<
                string,
                readonly BlockOpPolicy[] | undefined
            >()
            const modifyInfoCache = new Map<
                string,
                BlockModifyInfo | undefined
            >()
            const bulk = new BulkWriteCheck(
                this,
                callerUuid,
                modifyInfoCache,
                policyCache
            )
            const typed = tx.payloads.length === 1 ? tx.payloads[0] : null
            if (
                typed?.type === 'cellInput' &&
                !(await passesDataValidation(this, typed, callerUuid))
            ) {
                return false
            }
            // The plain values this transaction has written so far, for the
            // validation verdict on each later write. See `EarlierCellWrite`
            // for what the engine does and does not simulate.
            const earlier: EarlierCellWrite[] = []
            for (const payload of tx.payloads) {
                if (payload.type === 'cellInput') {
                    const ok = await validateCellInput(
                        this,
                        payload,
                        callerUuid,
                        modifyInfoCache,
                        policyCache,
                        earlier
                    )
                    if (!ok) {
                        return false
                    }
                    const v = payload.value
                    earlier.push({
                        sheetIdx: v.sheetIdx,
                        row: v.row,
                        col: v.col,
                        content: v.content ?? '',
                    })
                    continue
                }
                if (
                    payload.type === 'cellClear' ||
                    payload.type === 'reproduceCells'
                ) {
                    if (!(await bulk.allows(payload, earlier))) return false
                    continue
                }
                if (
                    !isBlockPayload(payload) ||
                    payload.type === 'createBlock'
                ) {
                    continue
                }
                // Field-level override for blockInput: a per-cell
                // `userEditable: true` flag (set by the craft when it
                // binds the schema) lets host UI commit into a craft-
                // owned cell. Mirrors what `validateCellInput` already
                // does for `cellInput`. Used by widgets like the
                // PercentAllocator overlay, which writes into supplier-%
                // cells the factory-simulator marked editable.
                if (payload.type === 'blockInput') {
                    const v = payload.value as {
                        sheetIdx: number
                        blockId: number
                        row: number
                        col: number
                    }
                    const fieldEditable = lookupFieldUserEditable(
                        v.sheetIdx,
                        v.blockId,
                        v.row,
                        v.col
                    )
                    if (fieldEditable === true) continue
                    // fieldEditable === false or undefined → fall through
                    // to block-owner check below.
                }
                const ref = getBlockRefFromPayload(payload)
                if (!ref) continue

                // What the block itself declares, which is saved in the file —
                // unlike the in-memory owner map below, this survives a
                // reload, so a craft's table is still protected the next time
                // the workbook is opened.
                const op = blockOpForPayload(payload.type)
                if (op) {
                    const allowed = await mayCallerModify(
                        this,
                        ref.sheetIdx,
                        ref.blockId,
                        op,
                        callerUuid
                    )
                    if (allowed === false) {
                        toast.error(
                            `Operation blocked: block ${ref.blockId} on sheet ${ref.sheetIdx} does not allow ${op} by this caller.`
                        )
                        return false
                    }
                    // Allowed — but only take that as the final word when the
                    // block actually stated something. Otherwise fall through:
                    // see `declaresPolicy`.
                    if (
                        allowed === true &&
                        (await declaresPolicy(this, policyCache, ref, op))
                    ) {
                        continue
                    }
                }

                const owner = callerRegistry.getBlockOwner(
                    ref.sheetIdx,
                    ref.blockId
                )
                if (owner !== undefined && owner !== callerUuid) {
                    toast.error(
                        `Operation blocked: block ${ref.blockId} on sheet ${ref.sheetIdx} is owned by another caller.`
                    )
                    return false
                }
            }
            return true
        }
    }

    for (const name of [
        'handleTransaction',
        'handleTransactionWithoutEvents',
    ] as const) {
        const original = proto[name] as
            ((params: ParamsWithCaller) => Promise<unknown>) | undefined
        if (typeof original !== 'function') continue

        proto[name] = async function (
            this: WorkbookClient,
            params: ParamsWithCaller
        ) {
            const callerUuid =
                params?.[CALLER_UUID_KEY] ?? callerRegistry.getUserUuid()

            // An earlier version is on show, read-only. Editing it means
            // carrying on from it, which drops every later step: ask first,
            // and only then let the write through. The engine refuses the
            // write until then, so a declined edit changes nothing.
            const tx0 = params?.transaction as Transaction | undefined
            // A followed session's workbook is the agent's: the engine's
            // write lock refuses this anyway; say why, before anything below
            // offers to carry on from an earlier version.
            if (isFollowing() && tx0?.payloads.length) {
                toast.warning(i18n.t('ui.follow.toast.readOnly'))
                return Promise.resolve({
                    msg: 'the workbook follows a session running elsewhere, read-only',
                    ty: 10,
                })
            }
            const viewing = globalStore.historyViewing
            if (viewing !== null && tx0?.payloads.length) {
                const refused = {
                    msg: 'an earlier version is on show, read-only',
                    ty: 409,
                }
                const h = globalStore.history
                if (h && insideGroup(h, viewing)) {
                    toast.warning(i18n.t('ui.history.insideGroup'))
                    return Promise.resolve(refused)
                }
                if (!(await globalStore.requestResume(viewing))) {
                    return Promise.resolve(refused)
                }
                const resumed = await this.resumeFrom({step: viewing})
                globalStore.refreshHistory()
                if (isErrorMessage(resumed)) return resumed
                // Carrying on from before the temp branch dropped it: the
                // write, routed onto it while it was open, goes to the
                // workbook instead.
                if ((await this.isInTempMode()) !== true) {
                    if (globalStore.isTempMode) globalStore.setTempMode(false)
                    params = {
                        ...params,
                        temp: false,
                        transaction: {...tx0, temp: false},
                    }
                }
            }
            if (params?.transaction) {
                params = {
                    ...params,
                    transaction: attest(params.transaction, callerUuid),
                }
            }
            // When it was made, for the history; the engine reads no clock.
            const txAt = params?.transaction as Transaction | undefined
            if (txAt && txAt.meta?.at === undefined) {
                params = {
                    ...params,
                    transaction: {
                        ...txAt,
                        meta: {...txAt.meta, at: Date.now()},
                    },
                }
            }

            const validate = (
                this as unknown as {
                    validate: (
                        tx: Transaction,
                        uuid: string
                    ) => Promise<boolean>
                }
            ).validate
            const ok = await validate.call(
                this,
                params?.transaction,
                callerUuid
            )
            if (!ok) {
                return Promise.resolve(permissionDeniedError())
            }

            const tx = params?.transaction as Transaction | undefined
            if (tx) {
                for (const payload of tx.payloads) {
                    if (payload.type === 'createBlock') {
                        const v = payload.value as {
                            sheetIdx: number
                            id: number
                        }
                        callerRegistry.registerBlockOwner(
                            v.sheetIdx,
                            v.id,
                            callerUuid
                        )
                        continue
                    }
                    if (payload.type === 'bindFormSchema') {
                        const v = payload.value as {
                            sheetIdx: number
                            blockId: number
                            fieldFrom: number
                            row: boolean
                            fields: readonly {renderId: string}[]
                        }
                        // `row: true` → fields are arranged across columns
                        // (one field per column starting at fieldFrom);
                        // `row: false` → fields are across rows.
                        // Remember the mapping so cellInput validation can
                        // look up the FieldInfo and consult userEditable.
                        const axis: 'col' | 'row' = v.row ? 'col' : 'row'
                        v.fields.forEach((f, i) => {
                            callerRegistry.registerFieldPosition(
                                v.sheetIdx,
                                v.blockId,
                                axis,
                                v.fieldFrom + i,
                                f.renderId
                            )
                        })
                    }
                }
            }

            const forwarded: {transaction: Transaction} = {
                transaction: params.transaction,
            }
            return original.call(this, forwarded as ParamsWithCaller)
        } as typeof original
    }
}

applyPatch()

export const CALLER_UUID_PARAM_KEY = CALLER_UUID_KEY
