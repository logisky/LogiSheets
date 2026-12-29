/**
 * Builder tools — let the LLM construct block-shaped models in a workbook
 * from a natural-language description. All live in the `build` namespace and
 * ship as `BUILDER_TOOLS`.
 *
 * Surface (block-only — no raw (sheet,row,col) writes; those are cells.ts):
 *   Structure  : create_sheet, create_block, convert_to_block, add_block_rows,
 *                delete_block_rows, move_block_row, rename_block, rename_field
 *   Rules      : set_field_rule, define_enum_set, set_block_description,
 *                set_block_permissions
 *   Analysis   : create_analysis_block / edit_analysis_block, create_pivot /
 *                edit_pivot / refresh_pivot
 *   Reflection : list_blocks, describe_block, eval_formula
 *   Safety     : checkpoint (save / restore / delete / list)
 *
 * The tool descriptions are the model-facing documentation and carry most of
 * the engine gotchas (e.g. BLOCKREF at the cell's own block is refused; use
 * the two-argument #FIELD).
 *
 * Every write joins the temp branch while one is open (see temp-branch.ts):
 * most go through `commitTransaction`; edit_analysis_block, create_pivot,
 * edit_pivot and refresh_pivot commit via logisheets-core's `WorkbookOps`,
 * built by `agentOps` so its transactions follow the branch too.
 */

import {
    BindFormSchemaBuilder,
    ConvertBlockBuilder,
    BlockInputBuilder,
    CreateBlockBuilder,
    CreateSheetBuilder,
    DeleteRowsBuilder,
    DeleteRowsInBlockBuilder,
    InsertRowsBuilder,
    InsertRowsInBlockBuilder,
    MoveBlockLineBuilder,
    UpsertFieldFormulasBuilder,
    acquireCraftCalc,
    isErrorMessage,
} from 'logisheets-web/pure'
import type {CraftCalc, Value} from 'logisheets-web/pure'
// The single home for the pivot payload sequences, shared with the browser
// app — the order they send is load-bearing and must not exist twice.
import {aggregateKeepsFormat} from 'logisheets-core'
import type {AggFunc, DimOrder} from 'logisheets-core'
import type {
    ActionEffect,
    BlockActor,
    BlockInfo,
    BlockOp,
    BlockFilterInfo,
    BlockOrigin,
    BlockSchemaFieldEntry,
    CellInfo,
    Client,
    EditPayload,
    Transaction,
    UniqueTogetherGroup,
} from 'logisheets-web/pure'
import type {JSONSchema, Tool, ToolContext, ToolResult} from '../tool.js'
import {transactionFailure} from './effect.js'
import {agentOps, commitPayloads} from './temp-branch.js'

/**
 * Watson editing a sheet is a craft as far as a block's write policy is
 * concerned, and this is the id it is known by. A block Watson created owns
 * itself under this name, so its own blocks stay editable while another
 * craft's stay off limits.
 */
export const WATSON_CRAFT_ID = 'watson'
const WATSON_ACTOR: BlockActor = {type: 'craft', value: WATSON_CRAFT_ID}

/** Every operation a block can single out; mirrors the core's `BlockOp`. */
const BLOCK_OPS: readonly BlockOp[] = [
    'insertDeleteLines',
    'removeBlock',
    'modifySchema',
    'cellInput',
    'sortByField',
    'modifyDescription',
    'overrideValidation',
]

/** Narrow the workbook client to the concrete `Client` from logisheets-web.
 *  `ctx.workbook: WorkbookClient` is already a type alias for `Client` —
 *  this helper just removes the unsafe cast at every call site. */
function asClient(ctx: ToolContext): Client {
    return ctx.workbook as Client
}

/** Throw a typed error if a transaction's status came back as 'err'. */
function ensureOk(effect: ActionEffect, label: string): void {
    if (effect.status.type === 'err') {
        throw transactionFailure(label, effect)
    }
}

/** A cell's value as a string — number, boolean or text alike. What a row key
 *  is compared on, since a key column of years or ids is perfectly ordinary. */
function cellDisplay(c: CellInfo | undefined): string {
    const v = c?.value
    if (v === undefined || v === 'empty') return ''
    if (typeof v === 'object' && 'value' in v) {
        return String((v as {value: unknown}).value)
    }
    return ''
}

/** A cell's value only when it is TEXT, else ''. Distinct from
 *  {@link cellDisplay} because deciding whether a row is a header turns on
 *  exactly that difference: titles are words, the data under them usually is
 *  not. Treating a number as text made every numeric first row look like a
 *  second header, and the header above it went unread. */
function cellTextOnly(c: CellInfo | undefined): string {
    const v = c?.value
    if (v === undefined || v === 'empty') return ''
    if (
        typeof v === 'object' &&
        'type' in v &&
        (v as {type: string}).type === 'str'
    ) {
        return String((v as {value: unknown}).value)
    }
    return ''
}

/** Coerce arbitrary JSON values into the string form BlockInput expects.
 *  Numbers / booleans / null are stringified; strings pass through. */
function stringifyForBlockInput(v: unknown): string {
    if (v === null || v === undefined) return ''
    if (typeof v === 'string') return v
    if (typeof v === 'number' || typeof v === 'boolean') return String(v)
    return JSON.stringify(v)
}

/** Submit a single transaction; throw on 'err' or RPC failure. Wraps the
 *  `handleTransaction` RPC so callers focus on building payloads. */
async function commitTransaction(
    client: Client,
    payloads: EditPayload[],
    label: string,
    undoable = true
): Promise<void> {
    await commitPayloads(client, payloads, label, undoable)
}

// ---------------------------------------------------------------------------
// Shared schema fragments
// ---------------------------------------------------------------------------

const FIELD_TYPE_ENUM = [
    'string',
    'number',
    'boolean',
    'enum',
    'date',
    'datetime',
] as const

const FIELD_SCHEMA: JSONSchema = {
    type: 'object',
    properties: {
        name: {type: 'string', description: 'Field (column) name.'},
        field_type: {
            type: 'string',
            enum: [...FIELD_TYPE_ENUM],
            description:
                "Optional. Set it explicitly when the field's MEANING implies a type — e.g. a column called deadline / due date / birthday / created_at is 'date' (or 'datetime' if it carries a time). 'date'/'datetime' render with a calendar-style format (override via num_fmt). If omitted, the type is inferred from initial_rows values: booleans → boolean, numerics → number, date-like strings → date, low-cardinality categorical strings → an auto-created enum set, otherwise string.",
        },
        num_fmt: {
            type: 'string',
            description:
                'Excel number format, e.g. "0", "0.00", "0.00%", "#,##0". Only meaningful when field_type=number.',
        },
        enum_id: {
            type: 'string',
            description:
                'Enum set id. Required when field_type=enum. Must match an id passed to define_enum_set.',
        },
        user_editable: {
            type: 'boolean',
            description:
                'Whether the user can edit this cell directly. Use editability formula via set_field_rule for conditional editing.',
            default: false,
        },
        description: {
            type: 'string',
            description:
                'What this field means, in a sentence, where the name alone does not say it — the unit it is in ("in units of 10k"), the convention it follows, or something a later reader must not do to it. Saved on the schema and returned by describe_block, so write it for whoever opens the file next rather than for this conversation.',
        },
        required: {
            type: 'boolean',
            description:
                'Every record must carry a value here. Declared on the schema, so every host and every later reader sees it.',
            default: false,
        },
        unique: {
            type: 'boolean',
            description:
                'No two records may carry the same value here. Declared on the schema.',
            default: false,
        },
    },
    required: ['name'],
}

const ROW_SCHEMA: JSONSchema = {
    type: 'object',
    properties: {
        key: {
            type: 'string',
            description:
                'Row key (first column). Used as the row selector elsewhere. Must be unique within the block.',
        },
        values: {
            type: 'object',
            description:
                'Optional initial values keyed by field name. Fields with a value_formula should be omitted. For date/datetime fields, supply ISO strings ("YYYY-MM-DD" or "YYYY-MM-DDTHH:MM") — Watson converts them to the numeric form cells store.',
        },
    },
    required: ['key'],
}

// ---------------------------------------------------------------------------
// Field-type inference
//
// When create_block declares a field without an explicit `field_type`, we
// infer it from the field's initial-row values. This keeps blocks honest
// about their data shape (number formatting, boolean checkboxes, enum
// dropdowns, date formats) without the LLM having to classify every column
// by hand. Explicitly-typed fields are always respected as-is.
// ---------------------------------------------------------------------------

function isBoolLike(v: unknown): boolean {
    if (typeof v === 'boolean') return true
    if (typeof v !== 'string') return false
    const s = v.trim().toLowerCase()
    return s === 'true' || s === 'false'
}

function isNumberLike(v: unknown): boolean {
    if (typeof v === 'number') return Number.isFinite(v)
    if (typeof v !== 'string') return false
    const s = v.trim()
    if (s === '') return false
    // Tolerate thousands separators / a single percent or currency sign.
    const cleaned = s.replace(/[,$%]/g, '')
    return cleaned !== '' && Number.isFinite(Number(cleaned))
}

/** Detect a uniform date format across the column. Returns the matching
 *  Excel number-format string, or null when the values aren't all dates.
 *  Dates are stored as `number` fields (the engine has no distinct date
 *  type) carrying a date formatter. */
function detectDateFormat(values: readonly unknown[]): string | null {
    const patterns: Array<{re: RegExp; fmt: string}> = [
        {re: /^\d{4}-\d{1,2}-\d{1,2}$/, fmt: 'yyyy-mm-dd'},
        {re: /^\d{4}\/\d{1,2}\/\d{1,2}$/, fmt: 'yyyy/mm/dd'},
        {re: /^\d{1,2}\/\d{1,2}\/\d{4}$/, fmt: 'mm/dd/yyyy'},
        {
            re: /^\d{4}-\d{1,2}-\d{1,2}[ T]\d{1,2}:\d{2}/,
            fmt: 'yyyy-mm-dd hh:mm',
        },
    ]
    for (const {re, fmt} of patterns) {
        if (values.every((v) => typeof v === 'string' && re.test(v.trim()))) {
            return fmt
        }
    }
    return null
}

/** Heuristic: a low-cardinality categorical string column reads as an enum.
 *  Needs enough rows to be confident, few distinct values, and meaningful
 *  repetition (distinct ≤ half the rows). */
function looksLikeEnum(distinct: readonly string[], total: number): boolean {
    return (
        total >= 4 &&
        distinct.length >= 2 &&
        distinct.length <= 8 &&
        distinct.length <= total / 2
    )
}

/** Convert an ISO-ish date/datetime string to an Excel serial number (the
 *  numeric form block cells store for dates). Returns null when the value
 *  can't be parsed, so the caller can fall back to writing it verbatim.
 *
 *  Excel's 1900 date system: serial 1 = 1900-01-01; 25569 is the day count
 *  from the serial epoch (1899-12-30) to the Unix epoch (1970-01-01).
 *  Components are read as UTC so the serial is timezone-independent. */
function toExcelSerial(value: unknown, withTime: boolean): number | null {
    if (typeof value === 'number') return value // already numeric
    if (typeof value !== 'string') return null
    const s = value.trim()
    const m = s.match(
        /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/
    )
    let y: number,
        mo: number,
        d: number,
        hh = 0,
        mm = 0,
        ss = 0
    if (m) {
        y = +m[1]
        mo = +m[2]
        d = +m[3]
        hh = m[4] ? +m[4] : 0
        mm = m[5] ? +m[5] : 0
        ss = m[6] ? +m[6] : 0
    } else {
        // US-style M/D/Y as a fallback.
        const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/)
        if (!us) return null
        mo = +us[1]
        d = +us[2]
        y = +us[3]
    }
    const ms = Date.UTC(y, mo - 1, d, hh, mm, ss)
    if (Number.isNaN(ms)) return null
    const serial = ms / 86400000 + 25569
    return withTime ? serial : Math.floor(serial)
}

function autoEnumId(blockName: string, fieldName: string): string {
    const slug = (s: string) =>
        s
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_+|_+$/g, '')
    return `${slug(blockName)}_${slug(fieldName)}_auto`
}

// ---------------------------------------------------------------------------
// 1. create_sheet
// ---------------------------------------------------------------------------

export const createSheet: Tool<{name: string}, {sheet_idx: number}> = {
    namespace: 'build',
    name: 'create_sheet',
    description:
        'Create a new sheet in the workbook. Returns the new sheet index. Idempotent: if a sheet with the same name exists, returns its index without creating a duplicate. Typically the agent does NOT call this directly — `create_block` will call it implicitly when the target sheet is missing. Use it only when you want an empty named sheet up front.',
    mutates: true,
    confirmation: 'never',
    inputSchema: {
        properties: {
            name: {type: 'string', description: 'Sheet name.'},
        },
        required: ['name'],
    },
    handler: async ({name}, ctx): Promise<ToolResult<{sheet_idx: number}>> => {
        const client = asClient(ctx)

        // Idempotent: if a sheet with this name already exists, return
        // its index instead of creating a duplicate.
        const beforeRes = await client.getAllSheetInfo()
        if (isErrorMessage(beforeRes)) {
            throw new Error(`getAllSheetInfo failed: ${beforeRes.msg}`)
        }
        const before = beforeRes
        const existing = before.findIndex((s) => s.name === name)
        if (existing >= 0) {
            return {
                data: {sheet_idx: existing},
                display: `Sheet "${name}" already exists at idx ${existing}.`,
            }
        }

        // Append the new sheet at the end (idx = current count).
        const newIdx = before.length
        await commitTransaction(
            client,
            [
                {
                    type: 'createSheet',
                    value: new CreateSheetBuilder()
                        .idx(newIdx)
                        .newName(name)
                        .build(),
                },
            ],
            `createSheet("${name}")`
        )
        return {
            data: {sheet_idx: newIdx},
            display: `Created sheet "${name}" at idx ${newIdx}.`,
        }
    },
}

// ---------------------------------------------------------------------------
// 2. create_block
// ---------------------------------------------------------------------------

interface CreateBlockInput {
    sheet: string
    name: string
    /**
     * What the block is for, in prose. Saved with the block, so the next agent
     * to open the file learns what it means without inferring it from the
     * column names.
     */
    description?: string
    position: {row: number; col: number}
    fields: ReadonlyArray<{
        name: string
        field_type?: (typeof FIELD_TYPE_ENUM)[number]
        num_fmt?: string
        enum_id?: string
        user_editable?: boolean
        description?: string
        required?: boolean
        unique?: boolean
    }>
    /**
     * Field groups whose values must not repeat in COMBINATION — the block's
     * own rule, as opposed to the per-field `unique`.
     */
    unique_together?: ReadonlyArray<ReadonlyArray<string>>
    initial_rows?: ReadonlyArray<{
        key: string
        values?: Record<string, unknown>
    }>
}

/** A field with its `field_type` resolved (either explicit or inferred). */
interface ResolvedField {
    name: string
    field_type: (typeof FIELD_TYPE_ENUM)[number]
    num_fmt?: string
    enum_id?: string
    user_editable?: boolean
    description?: string
    required?: boolean
    unique?: boolean
}

/**
 * A resolved field's declaration in the engine's flat form.
 *
 * `date` and `datetime` both land on the engine's `datetime`: the difference
 * between them is a number format, which lives on the field's render info, not
 * in what the field IS.
 */
function engineFieldType(
    f: ResolvedField
): BlockSchemaFieldEntry['fieldType'] | undefined {
    switch (f.field_type) {
        case 'string':
            return {kind: 'string'}
        case 'number':
            return {kind: 'number'}
        case 'boolean':
            return {kind: 'boolean'}
        case 'date':
        case 'datetime':
            return {kind: 'datetime'}
        case 'enum':
            return f.enum_id ? {kind: 'enum', enumSetId: f.enum_id} : undefined
        default:
            return undefined
    }
}

/**
 * Throw unless the rectangle a new block would occupy is empty.
 *
 * Cheap path first: the sheet's own dimension says where content ends, so a
 * block placed below it needs no cell reads at all. Only a rectangle that
 * overlaps the used range is actually scanned.
 */
async function assertAreaIsFree(
    client: Client,
    sheetIdx: number,
    row: number,
    col: number,
    rowCnt: number,
    colCnt: number,
    blockName: string
): Promise<void> {
    const endRow = row + rowCnt - 1
    const endCol = col + colCnt - 1

    const sheetId = await client.getSheetId({sheetIdx})
    if (!isErrorMessage(sheetId)) {
        const dim = await client.getSheetDimension({sheetId})
        // Wholly past the last used row or column: nothing to collide with.
        if (!isErrorMessage(dim) && (row > dim.maxRow || col > dim.maxCol)) {
            return
        }
    }

    const cells = await client.getCells({
        sheetIdx,
        startRow: row,
        startCol: col,
        endRow,
        endCol,
    })
    // A read failure is not evidence of a collision; let the create proceed and
    // fail on its own terms rather than blocking on a diagnostic.
    if (isErrorMessage(cells)) return

    const width = endCol - col + 1
    const occupied: string[] = []
    cells.forEach((info, i) => {
        const empty =
            (info.value === 'empty' || info.value === undefined) &&
            !info.formula
        if (empty) return
        occupied.push(
            columnName(col + (i % width)) +
                String(row + Math.floor(i / width) + 1)
        )
    })
    if (occupied.length === 0) return

    const shown = occupied.slice(0, 5).join(', ')
    const more = occupied.length > 5 ? ` and ${occupied.length - 5} more` : ''
    throw new Error(
        `cannot create block "${blockName}" at row ${row}, col ${col}: ` +
            `${occupied.length} cell(s) there already hold data (${shown}${more}). ` +
            `Creating a block over them would overwrite them. Call list_blocks and ` +
            `use its next_block_start, or pick an empty area.`
    )
}

/** Zero-based column index to its spreadsheet letters (0 -> A, 27 -> AB). */
function columnName(col: number): string {
    let n = col
    let name = ''
    do {
        name = String.fromCharCode(65 + (n % 26)) + name
        n = Math.floor(n / 26) - 1
    } while (n >= 0)
    return name
}

export const createBlock: Tool<CreateBlockInput, {block_id: number}> = {
    namespace: 'build',
    name: 'create_block',
    description: [
        'Create a structured block (table) on a sheet. fields[0] is the row-key column — the value BLOCKREF matches on, so it has to be unique per record; it is ordinary data you can write. Block ref name (`name`) is used as the first arg to BLOCKREF/BLOCKREFS in formulas.',
        '',
        'Field types supported:',
        "  - 'string' / 'number'   — plain text/numeric cells.",
        "  - 'boolean'             — cell stores 0/1 or TRUE/FALSE; UI renders ✅/❌ if host has the widget set.",
        "  - 'enum' (+ enum_id)    — cell stores variant id; UI renders dropdown if host has the widget set. Watson auto-injects a variant-whitelist validation formula on the field so out-of-set writes light up as warnings even without widget rendering. Requires a prior define_enum_set call with matching id.",
        '',
        'Rules (value_formula / validation / editability) are set separately via set_field_rule — this call only declares structure + initial rows. Auto-creates the target sheet if missing.',
    ].join('\n'),
    mutates: true,
    confirmation: 'never',
    inputSchema: {
        properties: {
            sheet: {type: 'string', description: 'Target sheet name.'},
            name: {
                type: 'string',
                description:
                    'Block ref name. Used as the first arg to BLOCKREF/BLOCKREFS in formulas. Must be unique within the workbook.',
            },
            description: {
                type: 'string',
                description:
                    'What this table is for, in a sentence or two: what a row represents, what the fields mean where the names are not obvious, and anything a later reader must not do to it (e.g. a field the craft maintains). Saved with the block and returned by describe_block, so write it for whoever opens the file next rather than for this conversation.',
            },
            position: {
                type: 'object',
                properties: {
                    row: {type: 'integer', minimum: 0},
                    col: {type: 'integer', minimum: 0},
                },
                required: ['row', 'col'],
                description: 'Top-left cell of the block (0-indexed).',
            },
            fields: {
                type: 'array',
                minItems: 1,
                items: FIELD_SCHEMA,
                description:
                    'Column definitions in order. fields[0] is the row-key column.',
            },
            unique_together: {
                type: 'array',
                description:
                    'Field groups whose values must not repeat in COMBINATION — a rule about the TABLE, not about one cell. `unique` on a field covers one column; this covers several together, which nothing else can say. Reach for it on a fact table: a repeated (region, quarter) is an error nowhere, it just makes every total over that table quietly count twice. Violations show up in inspect__list_violations like any other rule.',
                items: {type: 'array', items: {type: 'string'}},
            },
            initial_rows: {
                type: 'array',
                items: ROW_SCHEMA,
                description: 'Optional initial rows.',
            },
        },
        required: ['sheet', 'name', 'position', 'fields'],
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)

        // Resolve each field's type: explicit wins; otherwise infer from the
        // column's initial-row values. Inferred enums auto-create a backing
        // set (registered with the host blockManager when present, always
        // cached locally) so the existing enum gate below picks them up.
        const colValues = (fieldName: string): unknown[] =>
            (input.initial_rows ?? [])
                .map((r) => r.values?.[fieldName])
                .filter((v) => v !== undefined && v !== null && v !== '')

        const resolvedFields: ResolvedField[] = input.fields.map((f, i) => {
            if (f.field_type) return {...f, field_type: f.field_type}
            // The key column (fields[0]) is a row identifier, not data.
            if (i === 0) return {...f, field_type: 'string'}
            const vals = colValues(f.name)
            if (vals.length === 0) return {...f, field_type: 'string'}
            if (vals.every(isBoolLike)) return {...f, field_type: 'boolean'}
            if (vals.every(isNumberLike))
                return {...f, field_type: 'number', num_fmt: f.num_fmt}
            const dateFmt = detectDateFormat(vals)
            if (dateFmt) return {...f, field_type: 'date', num_fmt: dateFmt}
            const distinct = [...new Set(vals.map((v) => String(v)))]
            if (looksLikeEnum(distinct, vals.length)) {
                const enumId = autoEnumId(input.name, f.name)
                const variants = distinct.map((v, vi) => ({
                    id: v,
                    value: v,
                    color: _ENUM_PALETTE[vi % _ENUM_PALETTE.length],
                }))
                const bm = tryGetBlockManager()
                if (bm) bm.enumSetManager.set(enumId, enumId, variants)
                _enumSetCache.set(enumId, {id: enumId, name: enumId, variants})
                return {...f, field_type: 'enum', enum_id: enumId}
            }
            return {...f, field_type: 'string'}
        })

        // Resolve enum_id → variant ids per enum field. Pull from
        // _enumSetCache (filled by define_enum_set, or by inference above).
        // Out-of-cache enum_ids fail fast — the LLM should have defined the
        // set first.
        const enumVariantsByField: Map<number, readonly string[]> = new Map()
        for (let i = 0; i < resolvedFields.length; i++) {
            const f = resolvedFields[i]
            if (f.field_type !== 'enum') continue
            if (!f.enum_id) {
                throw new Error(
                    `field "${f.name}" has field_type='enum' but no enum_id — call define_enum_set first and pass its id`
                )
            }
            const set = _enumSetCache.get(f.enum_id)
            if (!set) {
                throw new Error(
                    `enum_id "${f.enum_id}" not defined — call define_enum_set("${f.enum_id}", ...) first`
                )
            }
            enumVariantsByField.set(
                i,
                set.variants.map((v) => v.id)
            )
        }

        // 1. Resolve target sheet (auto-create if missing).
        const sheetInfosRes = await client.getAllSheetInfo()
        if (isErrorMessage(sheetInfosRes)) {
            throw new Error(`getAllSheetInfo failed: ${sheetInfosRes.msg}`)
        }
        const sheetInfos = sheetInfosRes
        let sheetIdx = sheetInfos.findIndex((s) => s.name === input.sheet)
        if (sheetIdx < 0) {
            sheetIdx = sheetInfos.length
            await commitTransaction(
                client,
                [
                    {
                        type: 'createSheet',
                        value: new CreateSheetBuilder()
                            .idx(sheetIdx)
                            .newName(input.sheet)
                            .build(),
                    },
                ],
                `auto-create sheet "${input.sheet}"`
            )
        }

        // 1a. Uniqueness. `(block, row_key, field)` IS the addressing scheme, so
        //     a duplicate at any of the three levels makes some cell
        //     unreachable and, worse, makes aggregates wrong: with two rows
        //     keyed "a", BLOCKREFS resolved the first one twice and skipped the
        //     other, so a block holding 1, 2 and 99 summed to 4. Silence is the
        //     problem — reject it at the door instead.
        const duplicates = (names: readonly string[]): string[] => {
            const seen = new Set<string>()
            const dup = new Set<string>()
            for (const n of names) {
                if (seen.has(n)) dup.add(n)
                seen.add(n)
            }
            return [...dup]
        }

        const dupFields = duplicates(resolvedFields.map((f) => f.name))
        if (dupFields.length > 0) {
            throw new Error(
                `block "${input.name}" declares the field name(s) ${dupFields
                    .map((f) => `"${f}"`)
                    .join(
                        ', '
                    )} more than once; fields address cells, so they must be unique`
            )
        }

        const initialKeys = (input.initial_rows ?? []).map((r) => r.key)
        const dupKeys = duplicates(initialKeys)
        if (dupKeys.length > 0) {
            throw new Error(
                `block "${input.name}" repeats the row key(s) ${dupKeys
                    .map((k) => `"${k}"`)
                    .join(
                        ', '
                    )}; row keys address cells, so they must be unique`
            )
        }

        const existingBlocks = await client.getAllBlocks({})
        if (!isErrorMessage(existingBlocks)) {
            const clash = existingBlocks.find(
                (b) => b.schema?.name === input.name
            )
            if (clash !== undefined) {
                throw new Error(
                    `a block named "${input.name}" already exists on sheet index ` +
                        `${clash.sheetIdx}. Ref names are how formulas reach a block, so a ` +
                        `duplicate makes BLOCKREF ambiguous — every reference to this name ` +
                        `would return #VALUE!. Pick another name, or edit the existing block.`
                )
            }
        }

        // 1b. Refuse to plant a block on top of existing content.
        //
        //     Creating a block over occupied cells overwrote them silently —
        //     no error, no warning — so an agent working on a file the user
        //     brought could destroy its first rows on its very first call.
        //     Data loss should be a refusal the agent can act on.
        await assertAreaIsFree(
            client,
            sheetIdx,
            input.position.row,
            input.position.col,
            Math.max(1, (input.initial_rows ?? []).length),
            resolvedFields.length,
            input.name
        )

        // 2. Mint a fresh block id.
        const idRes = await client.getAvailableBlockId({sheetIdx})
        if (isErrorMessage(idRes)) {
            throw new Error(`getAvailableBlockId failed: ${idRes.msg}`)
        }
        const blockId = idRes

        // 2b. Register each field with the host's FieldManager when
        //     available. This lets block-interface widgets (✅/❌ for
        //     boolean, dropdown for enum) resolve renderId → FieldInfo
        //     and render the right control. The returned `info.id` is
        //     the canonical renderId we then pass to BindFormSchema.
        //
        //     Headless hosts (no globalThis.blockManager) skip this and
        //     fall back to Watson-minted opaque renderIds — cells then
        //     render as raw values (still functionally correct, just
        //     no widget chrome).
        //
        //     fields[0] is the key column; we always declare it static-
        //     uneditable (matches factory-simulator / engine's "keys are
        //     row identifiers, never user data" convention).
        const bm = tryGetBlockManager()
        const sheetIdRes = await client.getSheetId({sheetIdx})
        if (isErrorMessage(sheetIdRes)) {
            throw new Error(`getSheetId failed: ${sheetIdRes.msg}`)
        }
        const sheetId = sheetIdRes

        // A render id per field. Nothing is stored against it: everything the
        // field means goes on the schema below, which is where every host
        // reads it from. The host mints ids when it is present only so they
        // match the form its own widgets expect; headless, a name derived from
        // the block is just as stable.
        const renderIds: string[] = resolvedFields.map((_, i) =>
            bm ? bm.fieldManager.nextRenderId() : `${input.name}__f${i}`
        )

        // 3. Compose the payload sequence:
        //      CreateBlock
        //      BlockInput(keys)             ← keys before BindFormSchema so
        //                                     #KEY substitutions resolve to
        //                                     real values at template install
        //      BindFormSchema               ← declares schema; engine auto-
        //                                     installs shadows from declared
        //                                     templates (none yet — empty
        //                                     vecs preserve nothing here)
        //      BlockInput(non-key values)   ← AFTER BindFormSchema; templated
        //                                     cells reject these by design,
        //                                     non-templated commit normally
        const fieldNames = resolvedFields.map((f) => f.name)
        const initialRows = input.initial_rows ?? []
        const rowCnt = Math.max(1, initialRows.length) // engine requires ≥1 row
        const colCnt = resolvedFields.length

        const payloads: EditPayload[] = []

        payloads.push({
            type: 'createBlock',
            value: (() => {
                const b = new CreateBlockBuilder()
                    .sheetIdx(sheetIdx)
                    .id(blockId)
                    .masterRow(input.position.row)
                    .masterCol(input.position.col)
                    .rowCnt(rowCnt)
                    .colCnt(colCnt)
                    // Owned by Watson, so a later session can tell a block it
                    // built from one the user made, and so the block's own
                    // policies can privilege it.
                    .owner(WATSON_CRAFT_ID)
                if (input.description?.trim())
                    b.description(input.description.trim())
                return b.build()
            })(),
        })

        for (let i = 0; i < initialRows.length; i++) {
            payloads.push({
                type: 'blockInput',
                value: new BlockInputBuilder()
                    .sheetIdx(sheetIdx)
                    .blockId(blockId)
                    .row(i)
                    .col(0)
                    .input(initialRows[i].key)
                    .build(),
            })
        }

        // No whitelist formula is written here any more. A field declaring
        // `enum{setId}` gets its membership rule generated by the engine from
        // the set's own options
        // (crates/controller/src/block_manager/derived_rules.rs) — so it means
        // the same thing in a headless host, and editing the set updates the
        // rule instead of leaving a stale copy of the old options behind.

        payloads.push({
            type: 'bindFormSchema',
            value: new BindFormSchemaBuilder()
                .refName(input.name)
                .sheetIdx(sheetIdx)
                .blockId(blockId)
                .fieldFrom(0)
                .keyIdx(0)
                // No value templates at create time; rules are layered via
                // set_field_rule. The DECLARATION, though, goes in now: it is
                // what the agent said the field is, and it is the only record
                // of that — describe_block reads it back off the schema.
                .fields(
                    resolvedFields.map((f, i) => ({
                        name: fieldNames[i],
                        renderId: renderIds[i],

                        fieldType: engineFieldType(f),
                        description: f.description || undefined,
                        required: f.required,
                        unique: f.unique,
                        // Every field inherits the block's rules unless the
                        // caller says otherwise, the key column included.
                        //
                        // The key used to be closed here on the reasoning that
                        // it is a row identifier rather than user data. True
                        // of a key the ENGINE writes; false of every table
                        // someone builds, where the key column is the order
                        // number or the code — exactly the data they came to
                        // enter. It left a new block with a column its author
                        // could not fill in.
                        writePolicy:
                            f.user_editable === false
                                ? 'ownerOnly'
                                : f.user_editable === true
                                  ? 'anyone'
                                  : 'inherit',
                    }))
                )
                .row(true)
                .uniqueTogether(
                    (input.unique_together ?? []).map((g) => ({fields: [...g]}))
                )
                .build(),
        })

        for (let i = 0; i < initialRows.length; i++) {
            const values = initialRows[i].values ?? {}
            for (const [fieldName, value] of Object.entries(values)) {
                const colIdx = fieldNames.indexOf(fieldName)
                if (colIdx < 0) {
                    throw new Error(
                        `initial_rows[${i}].values references unknown field '${fieldName}'`
                    )
                }
                if (colIdx === 0) continue // key already written above
                // Date/datetime fields store an Excel serial number, not the
                // raw string — convert here so the formatter renders a real
                // date instead of leaving an unparsed string in the cell.
                const ft = resolvedFields[colIdx]?.field_type
                let inputStr: string
                if (ft === 'date' || ft === 'datetime') {
                    const serial = toExcelSerial(value, ft === 'datetime')
                    inputStr =
                        serial !== null
                            ? String(serial)
                            : stringifyForBlockInput(value)
                } else {
                    inputStr = stringifyForBlockInput(value)
                }
                payloads.push({
                    type: 'blockInput',
                    value: new BlockInputBuilder()
                        .sheetIdx(sheetIdx)
                        .blockId(blockId)
                        .row(i)
                        .col(colIdx)
                        .input(inputStr)
                        .build(),
                })
            }
        }

        await commitTransaction(
            client,
            payloads,
            `create_block("${input.name}")`
        )

        const widgetNote = bm ? 'widget rendering on' : 'no widget host'
        return {
            data: {block_id: blockId},
            display: `Created block "${input.name}" (id=${blockId}) at sheet "${input.sheet}" pos (${input.position.row},${input.position.col}) — ${input.fields.length} field(s) × ${rowCnt} row(s) (${widgetNote}).`,
        }
    },
}

// ---------------------------------------------------------------------------
// 3. add_block_rows
// ---------------------------------------------------------------------------

interface AddBlockRowsInput {
    block: string
    rows: ReadonlyArray<{key: string; values?: Record<string, unknown>}>
    after_key?: string
    before_key?: string
}

export const addBlockRows: Tool<AddBlockRowsInput, {added: number}> = {
    namespace: 'build',
    name: 'add_block_rows',
    description:
        "Add rows to an existing block. Appends at the end by default; pass after_key or before_key to insert at a position instead. Each row needs a key; values is an object keyed by field name. Fields with a value_formula are auto-materialized by the engine — don't pass them in values. Validation/editability shadows for the new rows are auto-installed by the engine at InsertRowsInBlock time, so no follow-up is needed. Also inserts the matching sheet rows (one block per sheet-row assumption — extends the sheet so downstream rows shift down).",
    mutates: true,
    confirmation: 'never',
    inputSchema: {
        properties: {
            block: {type: 'string', description: 'Block ref name.'},
            rows: {type: 'array', items: ROW_SCHEMA, minItems: 1},
            after_key: {
                type: 'string',
                description:
                    'Insert directly after the row with this key, instead of appending at the end. Mutually exclusive with before_key.',
            },
            before_key: {
                type: 'string',
                description:
                    'Insert directly before the row with this key. Use the first key to insert at the top. Mutually exclusive with after_key.',
            },
        },
        required: ['block', 'rows'],
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)

        // 1. Resolve block ref name → (sheetIdx, blockId, current rowCnt,
        //    field name order in schema-declared order).
        const all = await client.getAllBlocks({})
        if (isErrorMessage(all)) {
            throw new Error(`getAllBlocks failed: ${all.msg}`)
        }
        const block = all.find((b) => b.schema?.name === input.block)
        if (!block) {
            throw new Error(`No block with ref name "${input.block}"`)
        }
        const schema = block.schema
        if (!schema) {
            throw new Error(
                `Block "${input.block}" has no schema — can't determine field order`
            )
        }
        const sheetIdx = block.sheetIdx
        const blockId = block.blockId
        // Row keys address cells, so a repeat makes some row unreachable and
        // silently skews aggregates — BLOCKREFS resolves the duplicate to the
        // first match twice. Reject before anything is written.
        const newKeys = input.rows.map((r) => r.key)
        const seenNew = new Set<string>()
        const repeated = new Set<string>()
        for (const k of newKeys) {
            if (seenNew.has(k)) repeated.add(k)
            seenNew.add(k)
        }
        if (repeated.size > 0) {
            throw new Error(
                `rows repeat the key(s) ${[...repeated]
                    .map((k) => `"${k}"`)
                    .join(', ')}; row keys must be unique within a block`
            )
        }
        const existingKeys = new Set(schema.keys.map((k) => k.key))
        const collide = newKeys.filter((k) => existingKeys.has(k))
        if (collide.length > 0) {
            throw new Error(
                `block "${input.block}" already has the row key(s) ${collide
                    .map((k) => `"${k}"`)
                    .join(
                        ', '
                    )}. Row keys must be unique — use set_block_cells to ` +
                    `update the existing row, or pick another key.`
            )
        }

        // Where the new rows land, as a block-relative row index. Default
        // is "after the last existing row"; after_key / before_key aim at a
        // named row instead. Positioning by key rather than by index is
        // deliberate: an index would go stale the moment anything else
        // inserts or deletes, whereas a key names the same row for good.
        if (input.after_key !== undefined && input.before_key !== undefined) {
            throw new Error('pass either after_key or before_key, not both')
        }
        const anchorKey = input.after_key ?? input.before_key
        let blockStart = block.rowCnt
        if (anchorKey !== undefined) {
            const anchor = schema.keys.find((k) => k.key === anchorKey)
            if (!anchor) {
                const which =
                    input.after_key !== undefined ? 'after_key' : 'before_key'
                throw new Error(
                    `${which} "${anchorKey}" is not a row key of block ` +
                        `"${input.block}". Existing keys: ${schema.keys
                            .map((k) => `"${k.key}"`)
                            .join(', ')}`
                )
            }
            blockStart =
                input.after_key !== undefined ? anchor.idx + 1 : anchor.idx
        }
        // Sheet-absolute row where new rows physically land. Under our
        // "one block per row" assumption the rows immediately after the
        // block are free to shift down without colliding with another
        // block; if a future relaxation allows side-by-side blocks the
        // caller would need to pick a different insert site.
        const sheetStart = block.rowStart + blockStart
        const fieldNames = [...schema.fields]
            .sort((a, b) => a.idx - b.idx)
            .map((f) => f.field)

        // 2. Compose payloads:
        //      InsertRows(sheetStart, cnt)     ← physical sheet rows so
        //                                         downstream content shifts
        //                                         down and doesn't overlap
        //                                         the grown block range
        //      InsertRowsInBlock(start, cnt)   ← engine extends block rows
        //                                         + auto-materializes
        //                                         value_formula + auto-
        //                                         installs validation /
        //                                         editability shadows
        //      BlockInput(key, ...values)      ← one per (row × field with
        //                                         non-null value), key always
        //                                         goes in col 0
        const cnt = input.rows.length
        const payloads: EditPayload[] = []
        payloads.push({
            type: 'insertRows',
            value: new InsertRowsBuilder()
                .sheetIdx(sheetIdx)
                .start(sheetStart)
                .count(cnt)
                .build(),
        })
        payloads.push({
            type: 'insertRowsInBlock',
            value: new InsertRowsInBlockBuilder()
                .sheetIdx(sheetIdx)
                .blockId(blockId)
                .start(blockStart)
                .cnt(cnt)
                .build(),
        })

        for (let i = 0; i < input.rows.length; i++) {
            const r = input.rows[i]
            const row = blockStart + i
            // Key always goes to col 0.
            payloads.push({
                type: 'blockInput',
                value: new BlockInputBuilder()
                    .sheetIdx(sheetIdx)
                    .blockId(blockId)
                    .row(row)
                    .col(0)
                    .input(r.key)
                    .build(),
            })
            const values = r.values ?? {}
            for (const [fieldName, value] of Object.entries(values)) {
                const colIdx = fieldNames.indexOf(fieldName)
                if (colIdx < 0) {
                    throw new Error(
                        `rows[${i}].values references unknown field '${fieldName}' for block "${input.block}"`
                    )
                }
                if (colIdx === 0) continue // key already written
                payloads.push({
                    type: 'blockInput',
                    value: new BlockInputBuilder()
                        .sheetIdx(sheetIdx)
                        .blockId(blockId)
                        .row(row)
                        .col(colIdx)
                        .input(stringifyForBlockInput(value))
                        .build(),
                })
            }
        }

        await commitTransaction(
            client,
            payloads,
            `add_block_rows("${input.block}")`
        )

        const where =
            anchorKey === undefined
                ? 'Appended'
                : input.after_key !== undefined
                  ? `Inserted after "${anchorKey}":`
                  : `Inserted before "${anchorKey}":`
        return {
            data: {added: cnt},
            display: `${where} ${cnt} row(s) in "${input.block}" (block row ${blockStart}, sheet row ${sheetStart}).`,
        }
    },
}

// ---------------------------------------------------------------------------
// 4. delete_block_rows
// ---------------------------------------------------------------------------

interface DeleteBlockRowsInput {
    block: string
    keys: ReadonlyArray<string>
}

export const deleteBlockRows: Tool<DeleteBlockRowsInput, {removed: number}> = {
    namespace: 'build',
    name: 'delete_block_rows',
    description:
        "Delete rows from a block by their key. Missing keys are silently ignored. Also deletes the matching sheet rows (one block per sheet-row assumption). If you try to delete every row, the last one is kept and its cells are cleared instead — the engine doesn't allow rowCnt=0 blocks.",
    mutates: true,
    // Removes records outright, same as clear_block — hosts should show this
    // with a destructive affordance, not a plain write confirmation.
    confirmation: 'destructive',
    inputSchema: {
        properties: {
            block: {type: 'string'},
            keys: {type: 'array', items: {type: 'string'}, minItems: 1},
        },
        required: ['block', 'keys'],
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)

        // 1. Resolve block + schema (need keys → block-row index map +
        //    field count for the "clear all cells" sentinel branch).
        const all = await client.getAllBlocks({})
        if (isErrorMessage(all)) {
            throw new Error(`getAllBlocks failed: ${all.msg}`)
        }
        const block = all.find((b) => b.schema?.name === input.block)
        if (!block) {
            throw new Error(`No block with ref name "${input.block}"`)
        }
        const schema = block.schema
        if (!schema) {
            throw new Error(
                `Block "${input.block}" has no schema — can't locate rows by key`
            )
        }
        const sheetIdx = block.sheetIdx
        const blockId = block.blockId
        const blockRowStart = block.rowStart
        const totalRows = block.rowCnt
        const colCnt = schema.fields.length

        // Map row-key → block-relative row index.
        const keyToRow = new Map<string, number>()
        for (const k of schema.keys) keyToRow.set(k.key, k.idx)

        // Resolve requested keys to block-row indices. Drop unknowns
        // silently (per description: "missing keys are ignored").
        const targetRows = input.keys
            .map((k) => keyToRow.get(k))
            .filter((r): r is number => r !== undefined)

        if (targetRows.length === 0) {
            return {
                data: {removed: 0},
                display: `No matching rows in "${input.block}".`,
            }
        }

        // Engine rejects rowCnt=0 blocks: if the caller asked to delete
        // EVERY row, keep one row as a sentinel and clear its cells
        // instead. Pick the lowest target index to clear; remove the
        // rest normally.
        const willEmpty = targetRows.length >= totalRows
        const uniqueSortedDesc = Array.from(new Set(targetRows)).sort(
            (a, b) => b - a
        )

        const payloads: EditPayload[] = []

        if (willEmpty) {
            // Delete all but the first remaining row, then blank that one.
            const keepBlockRow = Math.min(...targetRows)
            const toRemove = uniqueSortedDesc.filter((r) => r !== keepBlockRow)
            // Delete from highest row downward so each delete's start
            // index stays valid relative to the still-existing rows.
            for (const r of toRemove) {
                payloads.push({
                    type: 'deleteRowsInBlock',
                    value: new DeleteRowsInBlockBuilder()
                        .sheetIdx(sheetIdx)
                        .blockId(blockId)
                        .start(r)
                        .cnt(1)
                        .build(),
                })
                payloads.push({
                    type: 'deleteRows',
                    value: new DeleteRowsBuilder()
                        .sheetIdx(sheetIdx)
                        .start(blockRowStart + r)
                        .count(1)
                        .build(),
                })
            }
            // Clear remaining sentinel row (incl. key column — caller
            // asked to remove it after all, so leave nothing behind).
            for (let c = 0; c < colCnt; c++) {
                payloads.push({
                    type: 'blockInput',
                    value: new BlockInputBuilder()
                        .sheetIdx(sheetIdx)
                        .blockId(blockId)
                        .row(keepBlockRow)
                        .col(c)
                        .input('')
                        .build(),
                })
            }
        } else {
            // Normal path: delete each requested row. Walk descending
            // so the row numbers we already chose stay valid.
            for (const r of uniqueSortedDesc) {
                payloads.push({
                    type: 'deleteRowsInBlock',
                    value: new DeleteRowsInBlockBuilder()
                        .sheetIdx(sheetIdx)
                        .blockId(blockId)
                        .start(r)
                        .cnt(1)
                        .build(),
                })
                payloads.push({
                    type: 'deleteRows',
                    value: new DeleteRowsBuilder()
                        .sheetIdx(sheetIdx)
                        .start(blockRowStart + r)
                        .count(1)
                        .build(),
                })
            }
        }

        await commitTransaction(
            client,
            payloads,
            `delete_block_rows("${input.block}")`
        )

        return {
            data: {removed: targetRows.length},
            display: willEmpty
                ? `Cleared "${input.block}" — removed ${
                      targetRows.length - 1
                  } row(s) and blanked the remaining sentinel row.`
                : `Deleted ${uniqueSortedDesc.length} row(s) from "${input.block}".`,
        }
    },
}

// ---------------------------------------------------------------------------
// 5. move_block_row
// ---------------------------------------------------------------------------

interface MoveBlockRowInput {
    block: string
    key: string
    after_key?: string
    before_key?: string
}

export const moveBlockRow: Tool<MoveBlockRowInput, {order: string[]}> = {
    namespace: 'build',
    name: 'move_block_row',
    description:
        'Reorder a block by moving one row to a new position, addressing both the row and its destination by key. Moves to the end when neither after_key nor before_key is given (same default as add_block_rows). Row order inside a block is presentation only — formulas address rows by key, so reordering never changes a single computed value. Use it to match a reading order someone expects, not to change the model.',
    mutates: true,
    confirmation: 'never',
    inputSchema: {
        properties: {
            block: {type: 'string', description: 'Block ref name.'},
            key: {type: 'string', description: 'Row key of the row to move.'},
            after_key: {
                type: 'string',
                description:
                    'Land the row directly after the row with this key. Mutually exclusive with before_key.',
            },
            before_key: {
                type: 'string',
                description:
                    'Land the row directly before the row with this key. Pass the first key to move it to the top. Mutually exclusive with after_key.',
            },
        },
        required: ['block', 'key'],
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)
        if (input.after_key !== undefined && input.before_key !== undefined) {
            throw new Error('pass either after_key or before_key, not both')
        }

        const all = await client.getAllBlocks({})
        if (isErrorMessage(all)) {
            throw new Error(`getAllBlocks failed: ${all.msg}`)
        }
        const block = all.find((b) => b.schema?.name === input.block)
        if (!block) {
            throw new Error(`No block with ref name "${input.block}"`)
        }
        const schema = block.schema
        if (!schema) {
            throw new Error(`Block "${input.block}" has no schema`)
        }
        const order = [...schema.keys].sort((a, b) => a.idx - b.idx)
        const keys = order.map((k) => k.key)
        const known = (label: string, k: string) => {
            const at = keys.indexOf(k)
            if (at < 0) {
                throw new Error(
                    `${label} "${k}" is not a row key of block "${input.block}". ` +
                        `Existing keys: ${keys.map((x) => `"${x}"`).join(', ')}`
                )
            }
            return at
        }
        const from = known('key', input.key)
        const anchorKey = input.after_key ?? input.before_key
        if (anchorKey === input.key) {
            throw new Error(`cannot move "${input.key}" relative to itself`)
        }

        // MoveBlockLine's `to` is the index the line lands on AFTER it has
        // been lifted out, so every anchor sitting below the moved row has
        // already shifted up by one by the time `to` is read. Getting this
        // wrong silently puts the row one place off, so the arithmetic lives
        // here rather than in the caller's head.
        let to: number
        if (anchorKey === undefined) {
            to = keys.length - 1
        } else {
            const at = known(
                input.after_key !== undefined ? 'after_key' : 'before_key',
                anchorKey
            )
            const lifted = at > from ? at - 1 : at
            to = input.after_key !== undefined ? lifted + 1 : lifted
            // `before` the row that directly follows us, or `after` the row
            // that directly precedes us, both mean "stay put".
            if (to > keys.length - 1) to = keys.length - 1
        }

        if (to !== from) {
            await commitTransaction(
                client,
                [
                    {
                        type: 'moveBlockLine',
                        value: new MoveBlockLineBuilder()
                            .sheetIdx(block.sheetIdx)
                            .blockId(block.blockId)
                            .isRow(true)
                            .from(from)
                            .to(to)
                            .build(),
                    },
                ],
                `move_block_row("${input.block}", "${input.key}")`
            )
        }

        // Report the order the block actually ended up in, read back from the
        // engine rather than predicted.
        const after = await client.getAllBlocks({})
        const settled = isErrorMessage(after)
            ? keys
            : ([
                  ...(after.find((b) => b.schema?.name === input.block)?.schema
                      ?.keys ?? []),
              ]
                  .sort((a, b) => a.idx - b.idx)
                  .map((k) => k.key) as string[])

        return {
            data: {order: settled},
            display:
                to === from
                    ? `"${
                          input.key
                      }" was already in that position; order unchanged: ${settled.join(
                          ', '
                      )}`
                    : `Moved "${input.key}". Order is now: ${settled.join(
                          ', '
                      )}`,
        }
    },
}

// ---------------------------------------------------------------------------
// 6. set_field_rule
// ---------------------------------------------------------------------------

interface SetFieldRuleInput {
    block: string
    field: string
    value_formula?: string | null
    validation?: string | null
    editability?: string | null
}

export const setFieldRule: Tool<SetFieldRuleInput, {applied: string[]}> = {
    namespace: 'build',
    name: 'set_field_rule',
    description: [
        'Attach declarative rules to a field. All three rule kinds (value_formula, validation, editability) are optional — pass only the ones you want to change. Omit a kind entirely to leave it untouched on this field; pass `null` to explicitly clear an existing rule.',
        '',
        'Placeholders supported in formulas:',
        '  #FIELD("name")        — the same row\'s cell in field "name"',
        '  #FIELD("name", "key") — field "name" on the row carrying that key, in THIS SAME block',
        "  #KEY                  — the row's key value (quoted as a string literal)",
        '  #PLACEHOLDER          — the cell itself (validation/editability only)',
        '',
        'The two-argument #FIELD is the only way to reach another row of the cell\'s own block: BLOCKREF is refused there (it depends on the whole-block vertex, so it would close a cycle). Use it for share-of-total or index-to-a-base-row columns, e.g. "=#FIELD("amt")/#FIELD("amt","TOTAL")".',
        'The other row is named by KEY, never by position — there is no "previous row" form, because rows can be reordered and inserted into, so a positional address would silently come to mean a different row. A running total (each row reading the row above) therefore has no rule form; write that column as ordinary cells outside the block.',
        'A rule that resolves onto the cell it is defining is rejected, as is a plain coordinate (A1/C3) landing inside the block — in a template a coordinate does not shift per row, so on the first row it would point at the cell being defined.',
        '',
        'Engine behaviour after this call:',
        "  - value_formula  → cells in the field become engine-computed (no direct writes). Every row's formula is re-materialized.",
        '  - validation     → a `ShadowKind::Validation` shadow is auto-installed on every row; warning markers refresh.',
        '  - editability    → a `ShadowKind::UserEditable` shadow is auto-installed on every row; the host permission patch reads it to gate writes.',
        '',
        'Leading "=" on the formula body is optional; omit or include either way.',
    ].join('\n'),
    mutates: true,
    confirmation: 'never',
    inputSchema: {
        properties: {
            block: {type: 'string'},
            field: {type: 'string'},
            value_formula: {
                type: ['string', 'null'],
                description:
                    'Formula template, e.g. "=#FIELD(\\"qty\\")*#FIELD(\\"price\\")", or "=#FIELD(\\"amt\\")/#FIELD(\\"amt\\",\\"TOTAL\\")" to divide by a named row of the same block. Pass null to clear; omit to leave existing untouched.',
            },
            validation: {
                type: ['string', 'null'],
                description:
                    'Boolean formula, e.g. "#PLACEHOLDER>=0". Pass null to clear; omit to leave existing untouched.',
            },
            editability: {
                type: ['string', 'null'],
                description:
                    'Boolean formula, e.g. "=#FIELD(\\"status\\")<>\\"locked\\"". Pass null to clear; omit to leave existing untouched.',
            },
        },
        required: ['block', 'field'],
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)

        // Reject the no-op case so callers don't accidentally hit an
        // empty transaction; surfacing "you didn't actually pass any
        // rule" is friendlier than a silent OK.
        const touched: string[] = []
        if (input.value_formula !== undefined) touched.push('value_formula')
        if (input.validation !== undefined) touched.push('validation')
        if (input.editability !== undefined) touched.push('editability')
        if (touched.length === 0) {
            throw new Error(
                'set_field_rule: pass at least one of value_formula, validation, editability'
            )
        }

        // 1. Resolve block + schema, and remember the schema's field
        //    ORDER (positional — same order as the original
        //    BindFormSchema call; UpsertFieldFormulas indexes by this).
        const all = await client.getAllBlocks({})
        if (isErrorMessage(all)) {
            throw new Error(`getAllBlocks failed: ${all.msg}`)
        }
        const block = all.find((b) => b.schema?.name === input.block)
        if (!block) {
            throw new Error(`No block with ref name "${input.block}"`)
        }
        const schema = block.schema
        if (!schema) {
            throw new Error(
                `Block "${input.block}" has no schema — bind it first via create_block`
            )
        }
        const fieldPos = schema.fields.findIndex((f) => f.field === input.field)
        if (fieldPos < 0) {
            throw new Error(
                `No field named "${input.field}" in block "${input.block}"`
            )
        }

        // 2. For each rule kind the caller touched, build a full-length
        //    array (one entry per field) keeping every OTHER field's
        //    existing template and updating just this one position.
        //    UpsertFieldFormulas semantics: empty vec = "leave that rule
        //    kind alone for ALL fields"; non-empty vec = "replace all
        //    per-field values for that kind".
        type FieldEntry = (typeof schema.fields)[number]
        const fieldEntries: readonly FieldEntry[] = schema.fields
        const buildVec = (
            updated: string | null,
            existing: (f: FieldEntry) => string | undefined
        ): readonly string[] =>
            fieldEntries.map((f, i) =>
                i === fieldPos
                    ? updated === null
                        ? ''
                        : normalizeFormula(updated)
                    : (existing(f) ?? '')
            )

        const fieldFormulas =
            input.value_formula === undefined
                ? []
                : buildVec(input.value_formula, (f) => f.valueFormula)
        const validationFormulas =
            input.validation === undefined
                ? []
                : buildVec(input.validation, (f) => f.validationFormula)
        const editabilityFormulas =
            input.editability === undefined
                ? []
                : buildVec(input.editability, (f) => f.editabilityFormula)

        const payloads: EditPayload[] = [
            {
                type: 'upsertFieldFormulas',
                value: new UpsertFieldFormulasBuilder()
                    .sheetIdx(block.sheetIdx)
                    .blockId(block.blockId)
                    .fieldFormulas(fieldFormulas)
                    .validationFormulas(validationFormulas)
                    .editabilityFormulas(editabilityFormulas)
                    .build(),
            },
        ]

        await commitTransaction(
            client,
            payloads,
            `set_field_rule("${input.block}", "${input.field}")`
        )

        return {
            data: {applied: touched},
            display: `Updated ${touched.join(' + ')} on ${input.block}.${
                input.field
            }.`,
        }
    },
}

/** Guard for the checkpoint ops that need a label; surface a clear
 *  error to the LLM rather than letting the RPC fail with a less
 *  contextual message. */
function requireLabel(input: {label?: string}, op: string): string {
    const label = input.label?.trim()
    if (!label) {
        throw new Error(`checkpoint: op="${op}" requires \`label\``)
    }
    return label
}

/** Strip optional leading `=` so formulas are stored without it; the
 *  engine accepts both shapes but the schema-internal representation
 *  is the body. */
function normalizeFormula(s: string): string {
    const t = s.trim()
    if (!t) return ''
    return t.startsWith('=') ? t.slice(1) : t
}

// ---------------------------------------------------------------------------
// 7. define_enum_set
// ---------------------------------------------------------------------------

interface EnumVariantInput {
    id: string
    label: string
    /** Hex color (#RRGGBB). Auto-assigned from a palette if omitted. */
    color?: string
}

interface DefineEnumSetInput {
    id: string
    name?: string
    description?: string
    variants: ReadonlyArray<EnumVariantInput>
}

interface DefineEnumSetOutput {
    enum_id: string
    variant_count: number
    /** echoed variant id list so AI's next call (e.g. create_block with
     *  field_type='enum') has the canonical id strings handy. */
    variant_ids: string[]
}

/** A small palette to auto-assign visually-distinct colors when callers
 *  don't pick. Repeats after N variants — acceptable for the LLM-driven
 *  flow where variant counts are typically small. */
const _ENUM_PALETTE = [
    '#3b82f6', // blue
    '#22c55e', // green
    '#f59e0b', // amber
    '#ef4444', // red
    '#a855f7', // purple
    '#06b6d4', // cyan
    '#ec4899', // pink
    '#84cc16', // lime
]

/** Minimal interface the handler needs from the host's blockManager.
 *  We don't import EnumSetManager/FieldManager from logisheets-engine
 *  to keep the logician package free of UI-layer dependencies; host
 *  injection via `window.blockManager` is loose-typed by design. */
interface EnumSetManagerLike {
    set(
        id: string,
        name: string,
        variants: ReadonlyArray<{id: string; value: string; color: string}>,
        description?: string
    ): unknown
}

/** FieldTypeEnum mirror — kept structural so we don't depend on the
 *  engine's class but stay shape-compatible with what its widgets read.
 *  Only the variants Watson currently supports are listed. */
type FieldTypeSpec =
    | {type: 'string'; validation: string}
    | {type: 'number'; validation: string; formatter: string}
    | {type: 'boolean'}
    | {type: 'enum'; id: string}

/**
 * Mints render ids, and nothing else.
 *
 * The host used to hold a full field record per render id, and this tool wrote
 * one — name, type, description, `required`, `unique`, `userEditable` — plus a
 * follow-up call to stamp the schema's ref name onto each. All of it is on the
 * schema now, so what remains is handing out an id before the schema is bound
 * with it.
 */
interface FieldManagerLike {
    nextRenderId(): string
}

interface BlockManagerLike {
    enumSetManager: EnumSetManagerLike
    fieldManager: FieldManagerLike
}

function tryGetBlockManager(): BlockManagerLike | null {
    const g = globalThis as unknown as {blockManager?: BlockManagerLike}
    return g.blockManager ?? null
}

export const defineEnumSet: Tool<DefineEnumSetInput, DefineEnumSetOutput> = {
    namespace: 'build',
    name: 'define_enum_set',
    description: [
        "Define or overwrite an enum set — a named list of allowed values for a field. After this call, declare a field with `field_type: 'enum'` and `enum_id: '<this set's id>'` (via create_block or set_field_rule) to use the set. Cells store the variant `id` (not the label); host UI renders a dropdown of labels.",
        '',
        'Tips for the LLM:',
        '  - Pick stable variant `id`s (snake_case, ASCII). They go into cells and persist.',
        '  - `label` is what humans see in the dropdown — can be any language.',
        '  - `color` is optional; a sensible palette is auto-assigned.',
        '',
        "If the host environment doesn't expose `blockManager` (headless / SDK mode), the set is still recorded in this Watson session so subsequent create_block / set_field_rule calls can reference it for validation — they just won't get the dropdown widget.",
    ].join('\n'),
    mutates: true,
    confirmation: 'never',
    inputSchema: {
        properties: {
            id: {
                type: 'string',
                description:
                    'Set id (snake_case recommended). Stable across calls; overwrites an existing set with the same id.',
            },
            name: {
                type: 'string',
                description:
                    'Human-readable name shown in the composer / dropdown header. Defaults to the id.',
            },
            description: {
                type: 'string',
                description: 'Optional short description for the set.',
            },
            variants: {
                type: 'array',
                minItems: 1,
                items: {
                    type: 'object',
                    properties: {
                        id: {
                            type: 'string',
                            description:
                                'Variant id stored in cells. Must be unique within the set.',
                        },
                        label: {
                            type: 'string',
                            description: 'Display label.',
                        },
                        color: {
                            type: 'string',
                            description:
                                'Hex color (#RRGGBB). Auto-assigned if omitted.',
                        },
                    },
                    required: ['id', 'label'],
                },
            },
        },
        required: ['id', 'variants'],
    },
    handler: async (input, _ctx) => {
        // Validate variant uniqueness up front so the error message is
        // clear (the underlying EnumSetManager.set throws too, but with
        // less context).
        const seenIds = new Set<string>()
        const seenLabels = new Set<string>()
        for (const v of input.variants) {
            if (seenIds.has(v.id))
                throw new Error(`duplicate variant id "${v.id}"`)
            if (seenLabels.has(v.label))
                throw new Error(`duplicate variant label "${v.label}"`)
            seenIds.add(v.id)
            seenLabels.add(v.label)
        }

        // Fill in colors from the palette for any variant that omitted one.
        const variants = input.variants.map((v, i) => ({
            id: v.id,
            value: v.label,
            color: v.color ?? _ENUM_PALETTE[i % _ENUM_PALETTE.length],
        }))

        const setName = input.name ?? input.id

        // Register with the host blockManager if available. This makes
        // the dropdown widget show up on cells using this enum.
        // Headless hosts simply skip — the enum spec still helps the
        // LLM-side workflow (create_block will auto-inject a variant
        // whitelist validation_formula even without widget rendering).
        const bm = tryGetBlockManager()
        let bound = false
        if (bm) {
            bm.enumSetManager.set(
                input.id,
                setName,
                variants,
                input.description
            )
            bound = true
        }

        // The set goes into the ENGINE too — ids and labels, workbook-level,
        // persisted with the file. That is what makes it readable by a host
        // that is not this one, and it survives a save/load; the host registry
        // above only adds the colours and the dropdown widget.
        //
        // This is also what lets the whitelist stop being a formula Watson
        // writes by hand: with the options in the engine, the membership rule
        // can be derived from `enum{setId}` instead of baked in at create time.
        await commitTransaction(
            asClient(_ctx),
            [
                {
                    type: 'upsertEnumSet',
                    value: {
                        id: input.id,
                        name: setName,
                        variants: variants.map((v) => ({
                            id: v.id,
                            label: v.value,
                        })),
                    },
                },
            ],
            `define_enum_set("${input.id}")`
        )

        // Always cache locally — the create_block handler reads this map
        // to auto-inject a whitelist validation formula for enum fields,
        // regardless of whether the host registered the set or not.
        _enumSetCache.set(input.id, {
            id: input.id,
            name: setName,
            description: input.description,
            variants,
        })

        return {
            data: {
                enum_id: input.id,
                variant_count: variants.length,
                variant_ids: variants.map((v) => v.id),
            },
            display:
                `Defined enum set "${input.id}" with ${variants.length} ` +
                `variant(s) in the workbook` +
                (bound
                    ? '; host dropdown + colours registered.'
                    : '; no host blockManager here, so no dropdown widget — the options themselves are in the workbook either way.'),
        }
    },
}

/** Watson-session enum registry. Mirror of what's in the host's
 *  enumSetManager when available, plus a fallback for headless. Read by
 *  the create_block handler when a field declares `field_type: 'enum'`
 *  so it can auto-inject a variant whitelist validation.
 *
 *  Module-level: shared by every workbook and agent in the process and never
 *  cleared, so an id defined against one workbook is visible to the next.
 */
export const _enumSetCache = new Map<
    string,
    {
        id: string
        name: string
        description?: string
        variants: ReadonlyArray<{id: string; value: string; color: string}>
    }
>()

// ---------------------------------------------------------------------------
// 8. list_blocks
// ---------------------------------------------------------------------------

interface ListBlocksInput {
    sheet?: string
}

interface BlockSummary {
    name: string
    /** Numeric block id — pass to move_block / resize_block / remove_block. */
    block_id: number
    position: {row: number; col: number}
    row_count: number
    col_count: number
    /**
     * Field names in column order — what you pass as the third argument to
     * BLOCKREF / BLOCKREFS.
     *
     * Included here because knowing a block exists is useless without them:
     * finding out what to reference otherwise meant one `describe_block` per
     * block before a single formula could be written. The data was already in
     * hand — `getAllBlocks` returns the schema — and was being discarded.
     */
    fields: string[]
    /**
     * The row-key column. BLOCKREF's second argument matches values in it, so
     * this is the field you do NOT address by name. Null for a block with no
     * bound schema.
     */
    key_field: string | null
    /**
     * Fields computed by a rule. `set_block_cells` refuses to write these — the
     * rule is the constraint — so listing them here saves a rejected call.
     */
    derived_fields: string[]
    /** How many rows the block holds, i.e. how many keys there are to address. */
    key_count: number
}

interface SheetBlockGroup {
    sheet_name: string
    sheet_idx: number
    blocks: BlockSummary[]
    /**
     * Suggested (row, col) for the next new block on this sheet, assuming
     * blocks don't share rows (one block per row range). A one-row gap
     * is reserved after the bottom-most block for readability. Use this
     * as the `position` argument to `create_block`. For an empty sheet
     * this is (0, 0).
     */
    next_block_start: {row: number; col: number}
}

export const listBlocks: Tool<ListBlocksInput, SheetBlockGroup[]> = {
    namespace: 'build',
    name: 'list_blocks',
    description: [
        'Orient yourself in a workbook: every sheet, every block, and for each block the fields you can reference. One call is enough to start writing formulas.',
        '',
        "Per block you get its ref name (BLOCKREF's first argument), its `fields` in column order (the third argument), `key_field` — the column whose values BLOCKREF matches as its second argument — and `derived_fields`, which are computed by a rule and reject writes.",
        '',
        "Use `describe_block` when you need a field's actual rule, or the row keys and values. `next_block_start` clears everything already on the sheet, blocks and loose cell content alike, so passing it as `create_block`'s `position` will not land on top of data.",
        '',
        'Omit `sheet` to scan the whole workbook; passing it restricts to one sheet.',
    ].join('\n'),
    mutates: false,
    confirmation: 'never',
    cost: 'cheap',
    inputSchema: {
        properties: {
            sheet: {type: 'string'},
        },
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)
        const sheetInfosRes = await client.getAllSheetInfo()
        if (isErrorMessage(sheetInfosRes)) {
            throw new Error(`getAllSheetInfo failed: ${sheetInfosRes.msg}`)
        }
        const sheetInfos = sheetInfosRes

        // Resolve scope: a specific sheet, or every sheet in the workbook.
        let scope: number[]
        if (input.sheet !== undefined) {
            const matched = sheetInfos.findIndex((s) => s.name === input.sheet)
            if (matched < 0) {
                throw new Error(`No sheet named "${input.sheet}"`)
            }
            scope = [matched]
        } else {
            scope = sheetInfos.map((_, i) => i)
        }

        // Pull blocks once (filtered or not), then group locally.
        const result = await client.getAllBlocks(
            input.sheet !== undefined ? {sheetIdx: scope[0]} : {}
        )
        if (isErrorMessage(result)) {
            throw new Error(`getAllBlocks failed: ${result.msg}`)
        }

        const blocksByIdx = new Map<number, BlockSummary[]>()
        for (const b of result) {
            const arr = blocksByIdx.get(b.sheetIdx) ?? []
            const schema = b.schema
            const ordered = [...(schema?.fields ?? [])].sort(
                (x, y) => x.idx - y.idx
            )
            arr.push({
                // BlockSchema.name is the block's refName (the first arg
                // to BLOCKREF / BLOCKREFS in formulas). Schema absent →
                // legacy / ad-hoc block, fall back to "block#<id>".
                name: schema?.name ?? `block#${b.blockId}`,
                block_id: b.blockId,
                position: {row: b.rowStart, col: b.colStart},
                row_count: b.rowCnt,
                col_count: b.colCnt,
                fields: ordered.map((f) => f.field),
                // fields[0] is the row-key column by construction.
                key_field: ordered[0]?.field ?? null,
                derived_fields: ordered
                    .filter(
                        (f) =>
                            typeof f.valueFormula === 'string' &&
                            f.valueFormula.trim() !== ''
                    )
                    .map((f) => f.field),
                key_count: schema?.keys.length ?? 0,
            })
            blocksByIdx.set(b.sheetIdx, arr)
        }

        // One-row gap between adjacent blocks — pure aesthetic / debug
        // affordance so the canvas isn't a wall of touching rectangles.
        const BLOCK_GAP_ROWS = 1

        // Existing cell content counts too. A file the user brings has data and
        // no blocks at all, so a hint derived only from blocks pointed at row 0
        // — straight onto their first row, which `create_block` then overwrote.
        const usedRowsByIdx = new Map<number, number>()
        await Promise.all(
            scope.map(async (idx) => {
                const sheetId = await client.getSheetId({sheetIdx: idx})
                if (isErrorMessage(sheetId)) return
                const dim = await client.getSheetDimension({sheetId})
                if (isErrorMessage(dim)) return
                usedRowsByIdx.set(idx, dim.maxRow + 1)
            })
        )

        const groups: SheetBlockGroup[] = scope.map((idx) => {
            const blocks = blocksByIdx.get(idx) ?? []
            // "Next" row clears both the bottom-most block and any loose cell
            // content. col=0 by the "one block per row range" assumption.
            let nextRow = usedRowsByIdx.get(idx) ?? 0
            if (nextRow > 0) nextRow += BLOCK_GAP_ROWS
            for (const b of blocks) {
                const endPlusGap = b.position.row + b.row_count + BLOCK_GAP_ROWS
                if (endPlusGap > nextRow) nextRow = endPlusGap
            }
            blocks.sort((a, b) => a.position.row - b.position.row)
            return {
                sheet_name: sheetInfos[idx]?.name ?? `sheet#${idx}`,
                sheet_idx: idx,
                blocks,
                next_block_start: {row: nextRow, col: 0},
            }
        })

        return {data: groups}
    },
}

// ---------------------------------------------------------------------------
// 9. describe_block
// ---------------------------------------------------------------------------

interface DescribeBlockInput {
    name: string
    include_rows?: boolean
}

interface FieldDescription {
    name: string
    /** 0-based column index within the block. */
    position: number
    /** Engine-computed cell value (raw template, no placeholder
     *  expansion). `null` for free-form fields. */
    value_formula: string | null
    /** Per-row boolean rule — host UI renders a warning marker when
     *  it evaluates false. `null` if not declared. */
    validation: string | null
    /** Per-row boolean rule — host permission patch gates writes
     *  when it evaluates false. `null` if not declared. */
    editability: string | null

    // ---- Declaration -----------------------------------------------------
    // What the field IS, as opposed to the rules above, which are what
    // currently guards it. Until the engine schema carried this, an agent
    // declared a type at create_block and could never read it back — in any
    // host. See design/block-field-semantics.md.

    /**
     * Declared type: `string` | `number` | `boolean` | `datetime` | `image` |
     * `enum` | `multiSelect` | `fieldRef` | `multiSelectRef`. `null` when
     * nobody has claimed one — a block from before the declaration existed, or
     * one converted from plain cells. Read it before writing a value.
     */
    type: string | null
    /** Enum set the options come from, for `enum` / `multiSelect`. */
    enum_set_id?: string
    /** Which block field a `fieldRef` / `multiSelectRef` draws from. */
    references?: {sheet_id: number; block_id: number; field: string}
    /**
     * What the field means, in prose, as whoever built it wrote it — the unit,
     * the convention, the thing not to do. `null` when nobody said.
     */
    description: string | null
    /** Every record must carry a value here. */
    required: boolean
    /** No two records may carry the same value here. */
    unique: boolean
    /** What a newly-added record starts with, if anything. */
    default_value?: string
    /**
     * Who may write here: `inherit` (the block's own owner rules) |
     * `ownerOnly` | `anyone`. A declaration — hosts decide with it, the engine
     * does not enforce it, because the engine does not know who is writing.
     */
    write_policy: string
    /**
     * When this block ANALYSES another one: what this column is.
     * `"SUM of amt"`, `"AVERAGE of price"`. Absent on an ordinary field.
     *
     * A field with this is engine-computed from the source block — do not
     * write to it (the write is dropped), and do not treat its value as a
     * record of anything. Change what it shows by changing the declaration.
     */
    aggregates?: string
}

interface DescribeBlockOutput {
    block: string
    /**
     * The block this one ANALYSES, when it is an analysis block — a total row,
     * a set of statistics, a pivot. Absent for an ordinary table.
     *
     * Its rows are its own records, NOT the source's. Never sum an analysis
     * block alongside the block it analyses: you would count the same numbers
     * twice. Read the source for records, read this for the conclusions drawn
     * from them.
     */
    analyzes?: string
    /**
     * The blocks that analyse THIS one, if any — where to find its totals.
     * Their values are addressable like any other block's, e.g.
     * `BLOCKREF("orders_analysis", "TOTAL", "amt")`.
     */
    analyzed_by?: string[]
    /**
     * When this block is a PIVOT, the recipe every one of its cells is
     * generated from, in words — e.g.
     * `rows = region, columns = quarter, SUM of amt (of "sales")`.
     *
     * Its cells are engine-computed; do not write to them.
     */
    pivot?: string
    /**
     * Present ONLY when this pivot's shape is out of date, and then it is the
     * most important thing on this block.
     *
     * A stale pivot is the one way a block can mislead without being wrong:
     * every number in it is correct, and whole groups are simply absent, so a
     * total taken from it is short and nothing on the sheet says so. Call
     * `build__refresh_pivot` before reading or reporting its numbers.
     */
    pivot_is_stale?: string
    /**
     * Present when this pivot's recipe cannot be evaluated at all — normally
     * because it names a source field that no longer exists.
     *
     * Louder than staleness and for a worse reason: its cells do not error,
     * they read **0**, so the block looks like a table of real zeroes. Do not
     * report any number from it.
     */
    pivot_is_broken?: string
    /**
     * Source records that belong to no cell of this pivot, because their
     * grouping value is blank. A refresh cannot fix it — the data has to be
     * filled in — so say so rather than quietly totalling without them.
     */
    pivot_unassigned_records?: number
    /**
     * Why this pivot would NOT survive a save to .xlsx as a real Excel pivot
     * table, when it would not.
     *
     * Absent means it maps exactly. Present means the file still opens and
     * still shows the right numbers — but as a grid Excel cannot recompute or
     * re-pivot, because the recipe uses something Excel's pivots have no way
     * to say. Worth knowing BEFORE building, whenever the workbook is headed
     * for Excel: the reason names the part that does not map and what to use
     * instead.
     */
    pivot_excel_note?: string
    /**
     * Field groups whose values must not repeat in COMBINATION.
     *
     * The one rule a block states about ITSELF rather than about one of its
     * cells — every other rule here judges a single value, or one record's
     * values against each other. Absent when the block declares none.
     * Violations reach `inspect__list_violations` like any other rule.
     */
    unique_together?: string[][]
    /**
     * What the block is for, in prose, as whoever built it wrote it. The
     * schema says what shape the records are; this is the only thing that says
     * what they mean or how they are meant to be used. `null` when nobody said.
     */
    description: string | null
    /** The craft that owns the block, `null` for one a person made. */
    owner: string | null
    /**
     * Who made the block and what its data was read from, `null` when nobody
     * recorded it. A source with `observed` was run by the host itself; one
     * without is only what the writer said.
     */
    origin: BlockOrigin | null
    /**
     * Set when the user sees only some of the records. `keys` and `rows`
     * still list every one.
     */
    filter?: BlockFilterInfo
    /**
     * Which operations are closed to you. Absent keys are open. You are not
     * the owner of a block some other craft built, so an entry here for
     * anything you were about to do means: do not, and say why.
     */
    denied_operations?: Record<string, string>
    /**
     * Numeric block id — what `move_block` / `resize_block` / `remove_block`
     * take. Reported here because it was only available from `list_blocks`,
     * so moving a block you had just described cost a second, pointless call.
     */
    block_id: number
    sheet: string
    sheet_idx: number
    position: {row: number; col: number}
    row_count: number
    col_count: number
    fields: FieldDescription[]
    /** Row keys in block-row order. Always present (cheap). */
    keys: string[]
    /** Only when `include_rows=true`. Each entry maps every field name
     *  to that cell's current value (string / number / boolean) or
     *  null when empty. Formula errors surface as `"#ERR:..."` strings. */
    rows?: Array<{
        key: string
        values: Record<string, string | number | boolean | null>
    }>
}

export const describeBlock: Tool<DescribeBlockInput, DescribeBlockOutput> = {
    namespace: 'build',
    name: 'describe_block',
    description: [
        "Return a block's full structure for the LLM: identity (name, sheet, position), per-field schema, and row keys in order. Every field reports both what it IS — `type`, `description`, `required`, `unique`, `default_value`, and `references` for a field pointing at another block — and what currently guards it: the `value_formula`, `validation` and `editability` templates. All of it comes from the Rust schema, the engine's authoritative source, so the answer is the same in every host and survives a save/load.",
        '',
        "Read a field's `type` and `description` BEFORE writing a value to it: the description is where the unit, the convention, or the thing-not-to-do is written down, and it is the only record of it. A `type` of null means nobody has claimed one yet.",
        '',
        '`analyzes` and `analyzed_by` say whether this block is a table or a ' +
            'conclusion drawn from one. A block with `analyzes` set is an ANALYSIS ' +
            'block — a total row, a set of statistics, a pivot — and its rows are ' +
            "its own, not the source's. Never sum an analysis block alongside the " +
            'block it analyses: that counts the same numbers twice. A field with ' +
            '`aggregates` set is engine-computed from the source; writes to it are ' +
            'dropped, and you change it by changing the declaration.',
        '',
        '`filter` is set when the sheet shows only some of the records: `shown` of `total`. Everything reported here covers ALL of them, so say which you mean when quoting a count or a total; `stale` means the data changed since it was applied.',
        '',
        "`origin` says who made the block, when, and what its data was read from (a query's exact SQL, for one). Quote it when asked where numbers came from; when it is null, say that nobody recorded it rather than guessing.",
        '',
        'Pass `include_rows: true` to additionally include current cell values as `rows[].values[fieldName]`. Off by default to save tokens — use it when the agent actually needs to inspect data, not when it only needs the shape.',
    ].join('\n'),
    mutates: false,
    confirmation: 'never',
    cost: 'cheap',
    inputSchema: {
        properties: {
            name: {
                type: 'string',
                description: 'Block ref name (the `name` of create_block).',
            },
            include_rows: {
                type: 'boolean',
                default: false,
                description:
                    'When true, include current cell values. Off by default to save tokens.',
            },
        },
        required: ['name'],
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)

        // One getAllBlocks + one getAllSheetInfo. We use the workbook-
        // wide variants so a single roundtrip pair fetches everything
        // (vs. resolve sheet idx first, then getBlockInfo per-sheet).
        const [allBlocks, sheetInfosRes] = await Promise.all([
            client.getAllBlocks({}),
            client.getAllSheetInfo(),
        ])
        if (isErrorMessage(allBlocks)) {
            throw new Error(`getAllBlocks failed: ${allBlocks.msg}`)
        }
        if (isErrorMessage(sheetInfosRes)) {
            throw new Error(`getAllSheetInfo failed: ${sheetInfosRes.msg}`)
        }
        const sheetInfos = sheetInfosRes

        const block = allBlocks.find((b) => b.schema?.name === input.name)
        if (!block) {
            throw new Error(`No block with ref name "${input.name}"`)
        }
        const schema = block.schema
        if (!schema) {
            throw new Error(
                `Block "${input.name}" has no schema — was BindFormSchema called?`
            )
        }

        const sheetName =
            sheetInfos[block.sheetIdx]?.name ?? `sheet#${block.sheetIdx}`

        const fields: FieldDescription[] = schema.fields.map((f) => {
            const ty = f.fieldType
            const target =
                ty?.refSheetId !== undefined &&
                ty?.refBlockId !== undefined &&
                ty?.refFieldName !== undefined
                    ? {
                          sheet_id: ty.refSheetId,
                          block_id: ty.refBlockId,
                          field: ty.refFieldName,
                      }
                    : undefined
            return {
                name: f.field,
                position: f.idx,
                value_formula: nonEmpty(f.valueFormula),
                validation: nonEmpty(f.validationFormula),
                editability: nonEmpty(f.editabilityFormula),
                type: nonEmpty(ty?.kind),
                enum_set_id: nonEmpty(ty?.enumSetId) ?? undefined,
                references: target,
                description: nonEmpty(f.description),
                required: !!f.required,
                unique: !!f.unique,
                default_value: nonEmpty(f.defaultValue) ?? undefined,
                write_policy: f.writePolicy,
                aggregates:
                    f.aggFunc && f.aggField
                        ? `${f.aggFunc} of ${f.aggField}`
                        : undefined,
            }
        })

        // Row keys in block-row order (the `idx` on KeyEntry is the
        // row index; sorting by it gives natural top-to-bottom order).
        const keys = [...schema.keys]
            .sort((a, b) => a.idx - b.idx)
            .map((k) => k.key)

        // What the block declares about itself. `mayModifyBlock` is asked per
        // operation rather than the policies being read apart here, so this
        // agent cannot drift from what the app and the craft runtime enforce.
        const denied: Record<string, string> = {}
        const verdicts = await Promise.all(
            BLOCK_OPS.map((op) =>
                client.mayModifyBlock({
                    sheetIdx: block.sheetIdx,
                    blockId: block.blockId,
                    op,
                    actor: WATSON_ACTOR,
                })
            )
        )
        BLOCK_OPS.forEach((op, i) => {
            const allowed = verdicts[i]
            if (!isErrorMessage(allowed) && allowed === false) {
                denied[op] = block.owner
                    ? `reserved to "${block.owner}"`
                    : 'not permitted on this block'
            }
        })

        // Ids are the engine's currency; a reader wants names. Resolved from
        // the same `getAllBlocks` result, so this costs no extra call.
        const nameOfBlock = (id: number): string | undefined =>
            allBlocks.find(
                (b) => b.blockId === id && b.sheetIdx === block.sheetIdx
            )?.schema?.name

        // A pivot's SHAPE is data, so it can fall behind its source while every
        // number in it stays correct. That is worth a round trip: an agent
        // that reads a stale pivot under-reports and has no way to tell.
        const pivotReport: {
            pivot?: string
            pivot_is_stale?: string
            pivot_is_broken?: string
            pivot_unassigned_records?: number
            pivot_excel_note?: string
        } = {}
        if (block.pivot) {
            const p = block.pivot
            const src = block.analyzes
                ? (nameOfBlock(block.analyzes) ?? `block#${block.analyzes}`)
                : '?'
            // Everything the recipe says. A reader who cannot see the filters
            // cannot tell that records are being excluded — the same "correct
            // numbers, incomplete picture" failure staleness is.
            const declared = (block.schema?.fields ?? []).filter(
                (f) => f.pivotColValue !== undefined
            )
            const says = (f: {
                field: string
                pivotColValue?: string
                pivotFunc?: string
                pivotMeasure?: string
            }) =>
                `"${f.field}" is ` +
                (f.pivotColValue === '*'
                    ? 'a total across every column'
                    : `for ${p.colDim} = ${f.pivotColValue}`) +
                (f.pivotFunc ? ` (${f.pivotFunc} of ${f.pivotMeasure})` : '')
            pivotReport.pivot =
                `rows = ${p.rowDim}` +
                (p.colDim ? `, columns = ${p.colDim}` : '') +
                `, ${p.func} of ${p.measure} (of "${src}")` +
                (p.filters?.length
                    ? `; counting ONLY records where ${p.filters
                          .map((f) => `${f.field} ${f.criteria}`)
                          .join(' and ')} — every number here excludes the rest`
                    : '') +
                (p.order === 'custom'
                    ? `; rows in a fixed order (${(p.orderValues ?? []).join(
                          ', '
                      )}), any others after`
                    : p.order === 'firstSeen'
                      ? "; rows in the source's own order"
                      : '') +
                (declared.length ? `; ${declared.map(says).join('; ')}` : '')

            // Whether it survives a save to .xlsx as a real pivot. The saver
            // already decides this on every write; reporting it here is what
            // lets a recipe be chosen knowing the answer, rather than the file
            // degrading quietly.
            // Optional: a host that predates this RPC simply says nothing
            // about Excel. `describe_block` is a read-only report, and losing
            // one line of it is not worth failing the whole description over.
            const excel = await client.pivotExcelNote?.({
                sheetIdx: block.sheetIdx,
                blockId: block.blockId,
            })
            if (excel && !isErrorMessage(excel) && excel.reason) {
                pivotReport.pivot_excel_note =
                    `Saved to .xlsx this will NOT be a real Excel pivot table, ` +
                    `because ${excel.reason} The numbers are still written and ` +
                    `still right; Excel just cannot recompute or re-pivot them.`
            }

            const plan = await client.pivotPlan({
                sheetIdx: block.sheetIdx,
                blockId: block.blockId,
            })
            if (isErrorMessage(plan)) {
                // Never swallowed. This is the ONE signal that a pivot's
                // recipe has come unstuck from its source, and the cells give
                // no hint: they read 0, not an error.
                pivotReport.pivot_is_broken =
                    `${plan.msg}. Every cell of this pivot is therefore reading 0 ` +
                    'rather than failing — do NOT report any number from it. Fix ' +
                    'the recipe (a field it names may have been renamed or removed) ' +
                    'or rebuild the pivot.'
            } else {
                if (plan.isStale) {
                    const parts: string[] = []
                    if (plan.missingKeys.length)
                        parts.push(
                            `${plan.missingKeys.length} group(s) of ${
                                p.rowDim
                            } are NOT shown here (${plan.missingKeys.join(
                                ', '
                            )})`
                        )
                    if (plan.missingFields.length)
                        parts.push(
                            `${plan.missingFields.length} value(s) of ${
                                p.colDim
                            } have no column (${plan.missingFields.join(', ')})`
                        )
                    if (plan.extraKeys.length)
                        parts.push(
                            `${
                                plan.extraKeys.length
                            } row(s) no longer exist in the source (${plan.extraKeys.join(
                                ', '
                            )})`
                        )
                    if (plan.extraFields.length)
                        parts.push(
                            `${
                                plan.extraFields.length
                            } column(s) no longer exist in the source (${plan.extraFields.join(
                                ', '
                            )})`
                        )
                    pivotReport.pivot_is_stale =
                        parts.join('; ') +
                        '. The numbers shown are each correct but INCOMPLETE — ' +
                        'call build__refresh_pivot before reading or reporting them.'
                }
                if (plan.unassignedRecords > 0)
                    pivotReport.pivot_unassigned_records =
                        plan.unassignedRecords
            }
        }

        const out: DescribeBlockOutput = {
            block: input.name,
            analyzes:
                block.analyzes !== undefined
                    ? (nameOfBlock(block.analyzes) ?? `block#${block.analyzes}`)
                    : undefined,
            // Defaulted, not asserted: an app can ship a wasm older than this
            // tool, and describe_block failing outright would be a much worse
            // answer than reporting no analyses.
            analyzed_by: (block.analyzedBy ?? []).length
                ? block.analyzedBy.map((id) => nameOfBlock(id) ?? `block#${id}`)
                : undefined,
            ...pivotReport,
            // Only when there is one: an empty list would read as a fact
            // about the block rather than the absence of a rule.
            unique_together: schema?.uniqueTogether?.length
                ? schema.uniqueTogether.map((g) => [...g.fields])
                : undefined,
            description: nonEmpty(block.description),
            owner: nonEmpty(block.owner),
            origin: block.origin ?? null,
            filter: block.filter,
            block_id: block.blockId,
            sheet: sheetName,
            sheet_idx: block.sheetIdx,
            position: {row: block.rowStart, col: block.colStart},
            row_count: block.rowCnt,
            col_count: block.colCnt,
            fields,
            keys,
        }
        if (Object.keys(denied).length) out.denied_operations = denied

        if (input.include_rows) {
            // `cells` is row-major: index = row * colCnt + col.
            const fieldByCol = new Map<number, string>()
            for (const f of schema.fields) fieldByCol.set(f.idx, f.field)

            // Build a key lookup by row index so we can label each row
            // even when the key column isn't 0 (it always is today, but
            // the schema doesn't force that).
            const keyByRow = new Map<number, string>()
            for (const k of schema.keys) keyByRow.set(k.idx, k.key)

            const rows: NonNullable<DescribeBlockOutput['rows']> = []
            for (let r = 0; r < block.rowCnt; r++) {
                const values: Record<string, string | number | boolean | null> =
                    {}
                for (let c = 0; c < block.colCnt; c++) {
                    const fieldName = fieldByCol.get(c)
                    if (!fieldName) continue
                    const cell = block.cells[r * block.colCnt + c]
                    values[fieldName] = cell
                        ? flattenCellValue(cell.value)
                        : null
                }
                rows.push({
                    key: keyByRow.get(r) ?? '',
                    values,
                })
            }
            out.rows = rows
        }

        return {data: out}
    },
}

/**
 * Which COLUMN of a block holds its keys — the one a `bindFormSchema` means by
 * `keyIdx`, and the one a row label or a pivot's group key is written into.
 *
 * Read from `schema.keyIdx`, which the engine reports on the same axis as
 * `field.idx`, so `fields.find((f) => f.idx === keyColumnOf(schema))` is the
 * field sitting in it.
 *
 * It exists because the obvious-looking alternative is wrong in a way nothing
 * catches. `schema.keys[i].idx` is also an index, and also about keys, but it
 * counts along the RECORD axis — WHICH ROW a key cell is on. The two agree at
 * 0 for a plain table and diverge for any block with a header line, where the
 * first record is row 1. Reaching for `keys[0].idx` there returns the field in
 * COLUMN 1 — the first measure column of a pivot — which is how a refresh came
 * to write "Q1" over a pivot's key column and make `BLOCKREF` answer with the
 * group label instead of the number.
 *
 * The fallback is for a client older than the `keyIdx` projection; every block
 * this toolkit creates keys on its first column.
 */
function keyColumnOf(schema: {keyIdx?: number}): number {
    return schema.keyIdx ?? 0
}

/** Treat empty / whitespace-only templates as "no rule declared".
 *  The engine normalizes empty → None on its side too. */
function nonEmpty(s: string | undefined | null): string | null {
    if (typeof s !== 'string') return null
    const t = s.trim()
    return t === '' ? null : t
}

/** Flatten an engine `Value` to the JSON-friendly shape used by
 *  describe_block's row values. Errors get a `"#ERR:..."` prefix so
 *  the LLM can tell them from legitimate strings. */
function flattenCellValue(
    v: import('logisheets-web').Value
): string | number | boolean | null {
    if (v === 'empty') return null
    switch (v.type) {
        case 'str':
            return v.value
        case 'number':
            return v.value
        case 'bool':
            return v.value
        case 'error':
            return `#ERR:${v.value}`
    }
}

// ---------------------------------------------------------------------------
// 10. eval_formula
// ---------------------------------------------------------------------------

interface EvalFormulaInput {
    expr: string
}

interface EvalFormulaOutput {
    /** Discriminated tag — `'empty'` when the formula returned an empty cell. */
    type: 'str' | 'number' | 'bool' | 'error' | 'empty'
    /** Coerced JSON value. Empty cells get `null`. Errors get the
     *  engine's error code as a string. */
    value: string | number | boolean | null
}

/** One CraftCalc per Client — keep the handle alive for the session so
 *  repeated eval_formula calls reuse the same ephemeral-id range. */
const _craftCalcByClient = new WeakMap<object, CraftCalc>()

function getCraftCalc(client: Client): CraftCalc {
    const key = client as unknown as object
    let calc = _craftCalcByClient.get(key)
    if (!calc) {
        calc = acquireCraftCalc(client)
        _craftCalcByClient.set(key, calc)
    }
    return calc
}

/** Flatten an engine `Value` into a JSON-friendly `{type, value}` pair
 *  the LLM can read directly without understanding the discriminated
 *  union. */
function flattenValue(v: Value): EvalFormulaOutput {
    if (v === 'empty') return {type: 'empty', value: null}
    switch (v.type) {
        case 'str':
            return {type: 'str', value: v.value}
        case 'number':
            return {type: 'number', value: v.value}
        case 'bool':
            return {type: 'bool', value: v.value}
        case 'error':
            return {type: 'error', value: v.value}
    }
}

export const evalFormula: Tool<EvalFormulaInput, EvalFormulaOutput> = {
    namespace: 'build',
    name: 'eval_formula',
    description: [
        'Evaluate an Excel-style formula in a private scratch cell and return the computed value. Nothing is written to user-visible cells. Returns `{type, value}` where type is one of:',
        '  - "number"  — value is a JS number',
        '  - "str"     — value is a string',
        '  - "bool"    — value is a JS boolean',
        '  - "error"   — value is the Excel error code (e.g. "#REF!", "#NAME?")',
        '  - "empty"   — value is null (formula returned an empty cell)',
        '',
        'Use for:',
        '  - Quick checks: "=SUMIFS(OrderStatus, \\"amount\\", \\"*\\")" → total',
        '  - Sanity-test a candidate template before set_field_rule',
        '  - BLOCKREF / BLOCKREFS lookups against any block in the workbook',
        '',
        'Leading "=" is optional — it is added automatically if missing.',
    ].join('\n'),
    mutates: false,
    confirmation: 'never',
    cost: 'cheap',
    inputSchema: {
        properties: {
            expr: {
                type: 'string',
                description:
                    'Formula, with or without leading "=". E.g. "SUM(A1:A10)" or "=BLOCKREF(\\"orders\\", \\"O001\\", \\"amount\\")".',
            },
        },
        required: ['expr'],
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)
        const calc = getCraftCalc(client)
        const v = await calc.calcOnce(input.expr)
        return {
            data: flattenValue(v),
        }
    },
}

// ---------------------------------------------------------------------------
// 11. checkpoint  (save / restore / delete / list by label)
// ---------------------------------------------------------------------------

interface CheckpointInput {
    op: 'save' | 'restore' | 'delete' | 'list'
    /** Required for save / restore / delete. Ignored for list. */
    label?: string
    /** Human-readable note; only meaningful for save, echoed back by list. */
    description?: string
}

interface CheckpointOutput {
    op: 'save' | 'restore' | 'delete' | 'list'
    /** For save: total checkpoint count after the save.
     *  For delete: true if the label existed. */
    result?: number | boolean
    /** For list: enumerated checkpoints (newest first). */
    checkpoints?: ReadonlyArray<{label: string; description?: string}>
}

export const checkpoint: Tool<CheckpointInput, CheckpointOutput> = {
    namespace: 'build',
    name: 'checkpoint',
    description: [
        'Snapshot the workbook so a multi-step build can roll back without chaining N undos. Engine-managed (Rust CheckpointManager) — each label points at a full Status snapshot. Cheap to create thanks to imbl persistent data structures.',
        '',
        'Operations:',
        '  save    — Take a snapshot under `label`. Overwrites if label exists. Does not touch the undo stack (the snapshot is a sidecar; the AI/user can keep working).',
        '  restore — Replace the live workbook with the snapshot stored at `label`. **This itself is undoable**: the user can Ctrl-Z to reverse the restore. Fails loud (`label not found`) if `label` was never saved. Side effect: clears the redo stack (standard new-tx semantics).',
        '  delete  — Remove a saved snapshot by label.',
        '  list    — Enumerate saved checkpoints, newest first.',
        '',
        'Limits:',
        '  - Session-only: snapshots are dropped on file save/load and on page reload.',
        '  - Up to 20 checkpoints; saving when at capacity evicts the oldest. Save the same label again to refresh it back to the front of the FIFO.',
        '  - Independent of user Ctrl-Z/Y history — checkpoints persist across user undo / redo.',
    ].join('\n'),
    mutates: true,
    confirmation: 'never',
    inputSchema: {
        properties: {
            op: {
                type: 'string',
                enum: ['save', 'restore', 'delete', 'list'],
            },
            label: {
                type: 'string',
                description:
                    'Required for save / restore / delete. Ignored for list.',
            },
            description: {
                type: 'string',
                description:
                    'Optional note. Only meaningful for save (echoed back by list).',
            },
        },
        required: ['op'],
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)
        switch (input.op) {
            case 'save': {
                const label = requireLabel(input, 'save')
                const res = await client.saveCheckpoint({
                    label,
                    description: input.description,
                } as unknown as Parameters<typeof client.saveCheckpoint>[0])
                if (isErrorMessage(res)) {
                    throw new Error(`save checkpoint failed: ${res.msg}`)
                }
                return {
                    data: {op: 'save', result: res},
                    display: `Saved checkpoint "${label}" (${res} total).`,
                }
            }
            case 'restore': {
                const label = requireLabel(input, 'restore')
                // Restore goes through the standard transaction pipeline
                // — it's a `restoreCheckpoint` payload, so it lands on
                // the undo stack. User can Ctrl-Z to reverse.
                await commitTransaction(
                    client,
                    [
                        {
                            type: 'restoreCheckpoint',
                            value: {label} as unknown as never,
                        } as EditPayload,
                    ],
                    `checkpoint restore "${label}"`
                )
                return {
                    data: {op: 'restore'},
                    display: `Restored workbook to checkpoint "${label}". One Ctrl-Z reverses this.`,
                }
            }
            case 'delete': {
                const label = requireLabel(input, 'delete')
                const existed = await client.deleteCheckpoint({
                    label,
                } as unknown as Parameters<typeof client.deleteCheckpoint>[0])
                if (isErrorMessage(existed)) {
                    throw new Error(`delete checkpoint failed: ${existed.msg}`)
                }
                return {
                    data: {op: 'delete', result: existed},
                    display: existed
                        ? `Deleted checkpoint "${label}".`
                        : `Checkpoint "${label}" did not exist; no-op.`,
                }
            }
            case 'list': {
                const list = await client.listCheckpoints()
                if (isErrorMessage(list)) {
                    throw new Error(`list checkpoints failed: ${list.msg}`)
                }
                return {
                    data: {op: 'list', checkpoints: list},
                    display:
                        list.length === 0
                            ? 'No checkpoints saved.'
                            : `${list.length} checkpoint(s): ${list
                                  .map((c) => c.label)
                                  .join(', ')}.`,
                }
            }
        }
    },
}

// ---------------------------------------------------------------------------
// Bundle
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// rename_block / rename_field
// ---------------------------------------------------------------------------
//
// Renaming is possible but nobody should do it by hand. The only route is to
// re-send the whole `BindFormSchema`, and every part you leave out is silently
// dropped: omit `fieldFormulas` and the block keeps its new names while quietly
// ceasing to be derived — existing values stay, so it looks fine until a row is
// added and comes back blank.
//
// Worse, a rename does not reach the templates that reference it. Cell formulas
// survive, because BLOCKREF resolves to stable ids at parse time. Rule templates
// are stored as TEXT and re-parsed per row, so renaming block `src` leaves
// another block's `=#FIELD("n")*BLOCKREF("src","rate","v")` pointing at a name
// that no longer exists. Existing rows keep their values; the next row added
// evaluates to #NAME?.
//
// So these tools read the current schemas, rewrite every reference they can
// resolve precisely, re-send everything else verbatim, and do it in ONE
// transaction. Where a reference cannot be rewritten safely they refuse and say
// what stands in the way, rather than leaving a model that looks intact.

/**
 * One field of a snapshot. Mirrors the payload's own `SchemaFieldSpec` — which
 * matters because a snapshot is round-tripped through `bindPayload` to rebuild
 * the schema: anything this shape drops, a rename silently wipes. That is
 * exactly how the declaration would be lost if it were left out here.
 */
interface SnapField {
    name: string
    renderId: string
    valueFormula: string
    validationFormula: string
    editabilityFormula: string
    /** The declaration, carried through untouched. */
    fieldType?: BlockSchemaFieldEntry['fieldType']
    description?: string
    required?: boolean
    unique?: boolean
    defaultValue?: string
    writePolicy?: string
}

/**
 * All of a block's schema, as the payload that would recreate it verbatim.
 *
 * "Verbatim" is the whole contract, and it is not a nicety: `BindFormSchema`
 * states a block's ENTIRE interpretation, and the engine builds a fresh
 * `RowSchema` from the payload alone rather than merging with what was there
 * (`schema_manager::executor`). So a field this shape omits is not left alone
 * — it is erased, by a tool whose only job was to change a name.
 *
 * That is what happened to the two below. Both were added to the schema after
 * this snapshot was last shaped, and neither reached it, so until it was fixed
 * every `rename_block` / `rename_field` silently dropped them.
 */
interface SchemaSnapshot {
    sheetIdx: number
    blockId: number
    refName: string
    fieldFrom: number
    keyIdx: number
    row: boolean
    fields: SnapField[]
    /**
     * The line holding field NAMES rather than a record, when the block has
     * one. Losing it does not merely forget a label: the header line becomes
     * a RECORD, keyed by whatever the key column's title happens to be — so a
     * pivot renamed by an agent grew a phantom group called "region", and its
     * next refresh tried to drop it and failed the transaction.
     */
    headerIdx?: number
    /** The block's own rule, as opposed to the per-field ones on each entry.
     *  `build__create_block` sets these; a rename used to take them away. */
    uniqueTogether: readonly UniqueTogetherGroup[]
}

function snapshot(b: BlockInfo): SchemaSnapshot | undefined {
    const schema = b.schema
    if (!schema) return undefined
    const ordered = [...schema.fields].sort((x, y) => x.idx - y.idx)
    return {
        sheetIdx: b.sheetIdx,
        blockId: b.blockId,
        refName: schema.name,
        // The key column is READ, not assumed: a rename that re-binds it as 0
        // would MOVE the key column of any block that keys on another one —
        // silently, since the cells do not move with it.
        keyIdx: keyColumnOf(schema),
        // These two are still assumed, because the engine does not report
        // them. Both hold for every block this toolkit creates (fields start
        // at the first column; records run along rows). A block laid out
        // differently by another host is re-bound wrongly — there is no
        // `schemaType` guard here despite what this comment used to claim, and
        // that is a known gap rather than a handled case.
        fieldFrom: 0,
        row: true,
        // Carried through untouched — see the note on SchemaSnapshot. Neither
        // is derivable from the fields, so neither can be reconstructed if it
        // is dropped here.
        headerIdx: schema.headerIdx,
        uniqueTogether: schema.uniqueTogether ?? [],
        fields: ordered.map((f) => ({
            name: f.field,
            renderId: f.renderId,
            valueFormula: f.valueFormula ?? '',
            validationFormula: f.validationFormula ?? '',
            editabilityFormula: f.editabilityFormula ?? '',
            fieldType: f.fieldType,
            description: f.description,
            required: f.required,
            unique: f.unique,
            defaultValue: f.defaultValue,
            writePolicy: f.writePolicy,
        })),
    }
}

function bindPayload(s: SchemaSnapshot): EditPayload {
    const b = new BindFormSchemaBuilder()
    // Only when there is one: the builder takes a number, and a block with no
    // header line must not be told it has one at row 0.
    if (s.headerIdx !== undefined) b.headerIdx(s.headerIdx)
    return {
        type: 'bindFormSchema',
        value: b
            .refName(s.refName)
            .sheetIdx(s.sheetIdx)
            .blockId(s.blockId)
            .fieldFrom(s.fieldFrom)
            .keyIdx(s.keyIdx)
            .uniqueTogether(s.uniqueTogether)
            .fields(
                s.fields.map((f) => ({
                    name: f.name,
                    renderId: f.renderId,
                    valueFormula: f.valueFormula || undefined,
                    validationFormula: f.validationFormula || undefined,
                    editabilityFormula: f.editabilityFormula || undefined,
                    fieldType: f.fieldType,
                    description: f.description,
                    required: f.required,
                    unique: f.unique,
                    defaultValue: f.defaultValue,
                    writePolicy: f.writePolicy,
                }))
            )
            .row(s.row)
            .build(),
    }
}

/** Every template a snapshot holds, for scanning or rewriting. */
function templates(s: SchemaSnapshot): string[] {
    return s.fields.flatMap((f) => [
        f.valueFormula,
        f.validationFormula,
        f.editabilityFormula,
    ])
}

function rewriteTemplates(s: SchemaSnapshot, f: (t: string) => string): void {
    for (const field of s.fields) {
        field.valueFormula = f(field.valueFormula)
        field.validationFormula = f(field.validationFormula)
        field.editabilityFormula = f(field.editabilityFormula)
    }
}

/** A quoted literal is a stable token, so this substitution is exact. */
function escapeForRegex(v: string): string {
    return v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export const renameBlock: Tool<
    {from: string; to: string},
    {renamed: string; rules_rewritten: number}
> = {
    namespace: 'build',
    name: 'rename_block',
    description: [
        'Rename a block, updating everything that refers to it by the old name.',
        '',
        'Cell formulas follow a rename on their own — BLOCKREF resolves to stable ids — but field RULES are stored as text and re-parsed for every row, so a rename they do not know about leaves them dangling: existing rows keep their values and the next row added evaluates to #NAME?. This rewrites those rules and re-binds the affected blocks in one transaction.',
        '',
        'Refused if the new name is already taken.',
    ].join('\n'),
    mutates: true,
    confirmation: 'always',
    inputSchema: {
        properties: {
            from: {type: 'string', description: 'Current ref name.'},
            to: {type: 'string', description: 'New ref name.'},
        },
        required: ['from', 'to'],
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)
        if (input.to.trim() === '') {
            throw new Error('the new name cannot be empty')
        }
        const all = await client.getAllBlocks({})
        if (isErrorMessage(all)) {
            throw new Error(`getAllBlocks failed: ${all.msg}`)
        }
        if (input.from === input.to) {
            return {
                data: {renamed: input.to, rules_rewritten: 0},
                display: `"${input.to}" already has that name.`,
            }
        }
        if (all.some((b) => b.schema?.name === input.to)) {
            throw new Error(
                `a block named "${input.to}" already exists — ref names must be unique`
            )
        }
        const target = all.find((b) => b.schema?.name === input.from)
        if (!target) {
            throw new Error(`no block with ref name "${input.from}"`)
        }

        const payloads: EditPayload[] = []
        let rewritten = 0

        // The renamed block itself.
        const own = snapshot(target)
        if (!own) throw new Error(`block "${input.from}" has no schema`)
        own.refName = input.to
        payloads.push(bindPayload(own))

        // Every other block whose templates name it. Matching the quoted literal
        // straight after BLOCKREF( / BLOCKREFS( keeps this exact — the block name
        // is always the first argument.
        const ref = new RegExp(
            `(\\bBLOCKREFS?\\s*\\(\\s*)"${escapeForRegex(input.from)}"`,
            'g'
        )
        for (const b of all) {
            if (b.blockId === target.blockId && b.sheetIdx === target.sheetIdx)
                continue
            const snap = snapshot(b)
            if (!snap) continue
            const before = templates(snap).join('\u0000')
            rewriteTemplates(snap, (t) => t.replace(ref, `$1"${input.to}"`))
            const after = templates(snap).join('\u0000')
            if (before !== after) {
                rewritten += 1
                payloads.push(bindPayload(snap))
            }
        }

        // One transaction: a rename half-applied is a broken model.
        await commitTransaction(
            client,
            payloads,
            `rename_block("${input.from}" -> "${input.to}")`
        )
        return {
            data: {renamed: input.to, rules_rewritten: rewritten},
            display:
                `Renamed "${input.from}" to "${input.to}"` +
                (rewritten > 0
                    ? `, rewriting rules in ${rewritten} other block(s).`
                    : '.'),
        }
    },
}

export const renameField: Tool<
    {block: string; from: string; to: string},
    {renamed: string}
> = {
    namespace: 'build',
    name: 'rename_field',
    description: [
        "Rename one field of a block, updating the block's own rules that read it.",
        '',
        'Rules refer to sibling fields as `#FIELD("name")`, and the engine rejects a schema whose rule names a field that does not exist — so the rename and the rules have to move together. This does that in one transaction.',
        '',
        "Refused when another block's rule mentions the old name: rewriting a field reference inside someone else's BLOCKREF cannot be done by matching text alone, and a half-rewritten rule is worse than a refusal. The message says where to look.",
    ].join('\n'),
    mutates: true,
    confirmation: 'always',
    inputSchema: {
        properties: {
            block: {type: 'string'},
            from: {type: 'string', description: 'Current field name.'},
            to: {type: 'string', description: 'New field name.'},
        },
        required: ['block', 'from', 'to'],
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)
        if (input.to.trim() === '') {
            throw new Error('the new name cannot be empty')
        }
        const all = await client.getAllBlocks({})
        if (isErrorMessage(all)) {
            throw new Error(`getAllBlocks failed: ${all.msg}`)
        }
        const target = all.find((b) => b.schema?.name === input.block)
        if (!target) {
            throw new Error(`no block with ref name "${input.block}"`)
        }
        const snap = snapshot(target)
        if (!snap) throw new Error(`block "${input.block}" has no schema`)
        const fieldNames = () => snap.fields.map((f) => f.name)
        if (!fieldNames().includes(input.from)) {
            throw new Error(
                `block "${input.block}" has no field named "${
                    input.from
                }" — it has ${fieldNames()
                    .map((f) => `"${f}"`)
                    .join(', ')}`
            )
        }
        if (input.from === input.to) {
            return {
                data: {renamed: input.to},
                display: `"${input.to}" already has that name.`,
            }
        }
        if (fieldNames().includes(input.to)) {
            throw new Error(
                `block "${input.block}" already has a field named "${input.to}" — field names address cells, so they must be unique`
            )
        }

        // Another block reading this field by name would need its BLOCKREF's
        // third argument rewritten, which text matching cannot do safely.
        const mentions = new RegExp(`"${escapeForRegex(input.from)}"`)
        const blockedBy: string[] = []
        for (const b of all) {
            if (b.blockId === target.blockId && b.sheetIdx === target.sheetIdx)
                continue
            const other = snapshot(b)
            if (!other) continue
            if (templates(other).some((t) => mentions.test(t))) {
                blockedBy.push(other.refName)
            }
        }
        if (blockedBy.length > 0) {
            throw new Error(
                `cannot rename "${input.from}": the rules of ${blockedBy
                    .map((n) => `"${n}"`)
                    .join(
                        ', '
                    )} mention that name, and rewriting a field reference ` +
                    "inside another block's BLOCKREF by text alone is not safe. " +
                    'Rename the field there first, or restate those rules yourself.'
            )
        }

        for (const f of snap.fields) {
            if (f.name === input.from) f.name = input.to
        }
        const own = new RegExp(
            `(#FIELD\\s*\\(\\s*)"${escapeForRegex(input.from)}"`,
            'g'
        )
        rewriteTemplates(snap, (t) => t.replace(own, `$1"${input.to}"`))

        // A header line holds the field names IN THE GRID, so a rename that
        // only re-binds the schema leaves the two disagreeing: describe_block
        // reports "territory" while the cell still shows "region". Nobody can
        // put that right by hand either — the engine makes a header cell
        // read-only, so the rename is the only thing that can write it.
        //
        // Block-relative, and before the bind, for the same reasons the pivot
        // payload sequence is (see WorkbookOps.refreshPivot). Only for a row
        // schema: on a column schema the header runs the other way, and this
        // tool re-binds every block as `row: true` regardless, which is a
        // separate problem — better to leave the cell alone than add a second
        // wrong write on top of it.
        const payloads: EditPayload[] = []
        const renamedField = target.schema?.fields.find(
            (f) => f.field === input.from
        )
        if (
            target.schema?.headerIdx !== undefined &&
            target.schema.schemaType === 'row' &&
            renamedField
        ) {
            payloads.push({
                type: 'blockInput',
                value: new BlockInputBuilder()
                    .sheetIdx(target.sheetIdx)
                    .blockId(target.blockId)
                    .row(target.schema.headerIdx)
                    .col(renamedField.idx)
                    .input(input.to)
                    .build(),
            })
        }
        payloads.push(bindPayload(snap))

        await commitTransaction(
            client,
            payloads,
            `rename_field("${input.block}"."${input.from}" -> "${input.to}")`
        )
        return {
            data: {renamed: input.to},
            display: `Renamed ${input.block}.${input.from} to ${input.to}.`,
        }
    },
}

// ---------------------------------------------------------------------------
// convert_to_block — adopt a table that is already there
// ---------------------------------------------------------------------------
//
// The counterpart to `create_block`, and the one a file someone brings you
// actually needs. `create_block` lays a new block over an area and is refused
// when that area holds data; this takes data that is already sitting in ordinary
// cells and makes it a block in place, keeping every value.
//
// It only has to be done once. The block and its schema persist through save and
// reload, and afterwards the region behaves like one that was born a block —
// rules apply to it, rows can be added, BLOCKREF reads it by name. So a workbook
// someone returns to week after week is converted on the first visit and is
// structured from then on.

interface ConvertToBlockInput {
    sheet: string
    name: string
    /** Top-left of the DATA, excluding any header row. */
    position: {row: number; col: number}
    row_count: number
    col_count: number
    /**
     * Row holding the column titles, if the table has one. Field names are read
     * from it, which is what makes the resulting block readable. Usually the row
     * directly above `position`.
     */
    header_row?: number
    /** Field names, when there is no header row to read them from. */
    fields?: string[]
    /**
     * Which field identifies a row. Omit and it is inferred: the first column
     * whose values are all present and all different. The key is how every
     * formula and every later edit names a row, so getting it from the data
     * beats defaulting to whatever column happens to be first.
     */
    key_field?: string
}

export const convertToBlock: Tool<
    ConvertToBlockInput,
    {
        block_id: number
        fields: string[]
        key_field: string
        header_row: number | null
    }
> = {
    namespace: 'build',
    name: 'convert_to_block',
    description: [
        'Turn a table that already exists in ordinary cells into a block, in place, without touching its values.',
        '',
        'This is how you adopt a workbook someone hands you. `create_block` is for new tables and refuses to write over existing data; this one takes the data as it stands and gives it a name, fields and row keys, so you can address it as (block, row_key, field) and reference it from formulas by name instead of by coordinate.',
        '',
        'Give `position` and the counts for the DATA only, leaving out any header row. Field names come from the header row — pass `header_row`, or leave it out and the row directly above the data is used when it looks like titles. `fields` states them outright instead.',
        '',
        'The row key is inferred: the first column whose values are all present and all different. Pass `key_field` to choose. Whatever is inferred is reported back, so check it — the key is how formulas and later edits name a row.',
        '',
        'Converting is a one-time cost: the block and its schema survive saving and reloading, and afterwards the region behaves exactly like one created as a block.',
    ].join('\n'),
    mutates: true,
    confirmation: 'always',
    inputSchema: {
        properties: {
            sheet: {type: 'string', description: 'Sheet the table is on.'},
            name: {
                type: 'string',
                description:
                    "Ref name for the new block — BLOCKREF's first argument. Must be unique.",
            },
            position: {
                type: 'object',
                properties: {
                    row: {type: 'integer', minimum: 0},
                    col: {type: 'integer', minimum: 0},
                },
                required: ['row', 'col'],
                description:
                    'Top-left cell of the data, excluding the header row.',
            },
            row_count: {
                type: 'integer',
                minimum: 1,
                description: 'Number of data rows.',
            },
            col_count: {
                type: 'integer',
                minimum: 1,
                description: 'Number of columns.',
            },
            header_row: {
                type: 'integer',
                minimum: 0,
                description:
                    'Row holding the column titles; field names are read from it. Omit it and the row directly above `position` is used when it looks like a header — all text, over data that is not.',
            },
            key_field: {
                type: 'string',
                description:
                    'Which field identifies a row. Omit and the first column whose values are all present and all different is used.',
            },
            fields: {
                type: 'array',
                items: {type: 'string'},
                description:
                    'Field names, when there is no header row. Length must equal col_count.',
            },
        },
        required: ['sheet', 'name', 'position', 'row_count', 'col_count'],
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)

        const sheetInfos = await client.getAllSheetInfo()
        if (isErrorMessage(sheetInfos)) {
            throw new Error(`getAllSheetInfo failed: ${sheetInfos.msg}`)
        }
        const sheetIdx = sheetInfos.findIndex((s) => s.name === input.sheet)
        if (sheetIdx < 0) {
            throw new Error(
                `no sheet named "${input.sheet}" — this converts a table that is already there, so the sheet must exist`
            )
        }

        const all = await client.getAllBlocks({})
        if (isErrorMessage(all)) {
            throw new Error(`getAllBlocks failed: ${all.msg}`)
        }
        if (all.some((b) => b.schema?.name === input.name)) {
            throw new Error(
                `a block named "${input.name}" already exists — ref names are how formulas reach a block, so they must be unique`
            )
        }

        const {row, col} = input.position
        const endRow = row + input.row_count - 1
        const endCol = col + input.col_count - 1

        // Converting a region that already belongs to a block would give the
        // same cells two owners.
        for (const b of all) {
            if (b.sheetIdx !== sheetIdx) continue
            const overlaps =
                row <= b.rowStart + b.rowCnt - 1 &&
                endRow >= b.rowStart &&
                col <= b.colStart + b.colCnt - 1 &&
                endCol >= b.colStart
            if (overlaps) {
                throw new Error(
                    `that region overlaps the existing block "${
                        b.schema?.name ?? `block#${b.blockId}`
                    }" at row ${b.rowStart}, col ${b.colStart}`
                )
            }
        }

        // The data itself, read once: the key has to be inferred from it, and
        // the header check wants to know whether the first data row is text.
        // `getCells` returns the rectangle row-major.
        const width = input.col_count
        const dataRes = await client.getCells({
            sheetIdx,
            startRow: row,
            startCol: col,
            endRow,
            endCol,
        })
        if (isErrorMessage(dataRes)) {
            throw new Error(`reading the table failed: ${dataRes.msg}`)
        }
        const data = dataRes as readonly CellInfo[]
        const at = (r: number, c: number): CellInfo | undefined =>
            data[r * width + c]

        // Adopting a region with nothing in it is a mistake worth refusing.
        // This tool exists to take data that is already there and name it; an
        // empty rectangle would become a block of `field_1..n` with no rows,
        // which is what `create_block` is for.
        const anyData = data.some((c) => cellDisplay(c) !== '' || c.formula)
        if (!anyData) {
            throw new Error(
                `there is nothing in the region at row ${row}, col ${col} ` +
                    `(${input.row_count}x${input.col_count}) — this adopts a table that ` +
                    'already exists; use create_block for a new one'
            )
        }

        // Which row holds the titles. Stated, or the row directly above the
        // data when it looks like titles: text all the way across, over a first
        // data row that is not all text. Guessing wrong here is cheap to spot —
        // the field names come back in the result — and the fallback is
        // `field_1..n`, which is obviously not a header.
        let headerRow: number | undefined = input.header_row
        let headerSource = 'stated'
        // Why the guess was declined, when it was, so the caller knows what to
        // pass instead.
        let headerDeclined = 'there is no row above the data'
        if (headerRow === undefined && input.fields === undefined && row > 0) {
            const above = await client.getCells({
                sheetIdx,
                startRow: row - 1,
                startCol: col,
                endRow: row - 1,
                endCol,
            })
            if (!isErrorMessage(above)) {
                const titles = above as readonly CellInfo[]
                const allText =
                    titles.length === width &&
                    titles.every((c) => cellTextOnly(c).trim() !== '')
                const dataAllText = Array.from({length: width}, (_, i) =>
                    cellTextOnly(at(0, i))
                ).every((t) => t.trim() !== '')
                if (allText && !dataAllText) {
                    headerRow = row - 1
                    headerSource = 'inferred from the row above the data'
                } else if (allText && dataAllText) {
                    // Both are words, so there is nothing to tell them apart.
                    // Guessing here is the one guess that could name the fields
                    // after a row of data.
                    headerDeclined =
                        `the row above is all text but so is the first data row, ` +
                        `so which one is titles cannot be told apart — pass ` +
                        `\`header_row\` (probably ${row - 1}) or \`fields\``
                } else {
                    headerDeclined = 'the row above the data is not all text'
                }
            }
        }

        // Field names: stated, read from the header row, or generated.
        let fields: string[]
        let fieldSource: string
        if (input.fields !== undefined) {
            fields = [...input.fields]
            fieldSource = 'stated'
        } else if (headerRow !== undefined) {
            const cells = await client.getCells({
                sheetIdx,
                startRow: headerRow,
                startCol: col,
                endRow: headerRow,
                endCol,
            })
            if (isErrorMessage(cells)) {
                throw new Error(`reading the header row failed: ${cells.msg}`)
            }
            fields = (cells as readonly CellInfo[]).map((c, i) => {
                const text = cellDisplay(c).trim()
                return text === '' ? `field_${i + 1}` : text
            })
            fieldSource = `read from row ${headerRow} (${headerSource})`
        } else {
            fields = Array.from({length: width}, (_, i) => `field_${i + 1}`)
            fieldSource = `generated, because ${headerDeclined}`
        }

        if (fields.length !== input.col_count) {
            throw new Error(
                `got ${fields.length} field name(s) for ${input.col_count} column(s)`
            )
        }
        const dup = fields.filter((f, i) => fields.indexOf(f) !== i)
        if (dup.length > 0) {
            throw new Error(
                `duplicate field name(s) ${[...new Set(dup)]
                    .map((d) => `"${d}"`)
                    .join(
                        ', '
                    )} — fields address cells, so they must be unique. ` +
                    'Pass `fields` explicitly to disambiguate.'
            )
        }

        // Which column identifies a row. The key is how BLOCKREF names a row and
        // how every later edit addresses one, so it is worth deriving from the
        // data rather than assuming the leftmost column: the first column whose
        // values are all present and all different. A column with a gap cannot
        // address every row, and a repeat is worse than a gap — BLOCKREF would
        // resolve both rows to the first match.
        const columnCanKey = (c: number): boolean => {
            const seen = new Set<string>()
            for (let r = 0; r < input.row_count; r++) {
                const text = cellDisplay(at(r, c)).trim()
                if (text === '' || seen.has(text)) return false
                seen.add(text)
            }
            return true
        }
        let keyIdx: number
        let keySource: string
        if (input.key_field !== undefined) {
            keyIdx = fields.indexOf(input.key_field)
            if (keyIdx < 0) {
                throw new Error(
                    `key_field "${input.key_field}" is not one of the fields ` +
                        `${fields.map((f) => `"${f}"`).join(', ')}`
                )
            }
            keySource = 'stated'
        } else {
            const found = Array.from({length: width}, (_, i) => i).find(
                columnCanKey
            )
            keyIdx = found ?? 0
            keySource =
                found === undefined
                    ? 'fell back to the first column — no column has a value in every row that is also unique'
                    : 'inferred: its values are all present and all different'
        }

        const idRes = await client.getAvailableBlockId({sheetIdx})
        if (isErrorMessage(idRes)) {
            throw new Error(`getAvailableBlockId failed: ${idRes.msg}`)
        }
        const blockId = idRes

        // Convert then bind, in one transaction: a converted region with no
        // schema is a block nothing can address.
        await commitTransaction(
            client,
            [
                {
                    type: 'convertBlock',
                    value: new ConvertBlockBuilder()
                        .sheetIdx(sheetIdx)
                        .id(blockId)
                        .masterRow(row)
                        .masterCol(col)
                        .rowCnt(input.row_count)
                        .colCnt(input.col_count)
                        .build(),
                },
                {
                    type: 'bindFormSchema',
                    value: new BindFormSchemaBuilder()
                        .refName(input.name)
                        .sheetIdx(sheetIdx)
                        .blockId(blockId)
                        .fieldFrom(0)
                        .keyIdx(keyIdx)
                        // A table adopted from ordinary cells declares nothing
                        // about its fields — the header row gives names and
                        // that is all anyone said. They come in unspecified,
                        // which is the honest reading; `set_field_rule` and a
                        // later edit can claim types.
                        .fields(
                            fields.map((name, i) => ({
                                name,
                                renderId: `${input.name}__f${i}`,
                            }))
                        )
                        .row(true)
                        .build(),
                },
            ],
            `convert_to_block("${input.name}")`
        )

        return {
            data: {
                block_id: blockId,
                fields,
                key_field: fields[keyIdx] as string,
                header_row: headerRow ?? null,
            },
            display:
                `Converted the table at row ${row}, col ${col} into block "${input.name}" ` +
                `(${input.row_count} row(s)). Values untouched.\n` +
                `Fields: ${fields
                    .map((f) => `"${f}"`)
                    .join(', ')} — ${fieldSource}.\n` +
                `Row key: "${fields[keyIdx]}" — ${keySource}.`,
        }
    },
}

// ---------------------------------------------------------------------------
// Block self-description and write policy
// ---------------------------------------------------------------------------

/** Resolve a block by its ref name, or throw naming what exists. */
async function blockByName(client: Client, name: string): Promise<BlockInfo> {
    const all = await client.getAllBlocks({})
    if (isErrorMessage(all)) throw new Error(`getAllBlocks failed: ${all.msg}`)
    const found = all.find((b) => b.schema?.name === name)
    if (!found) {
        const known = all
            .map((b) => b.schema?.name)
            .filter(Boolean)
            .join(', ')
        throw new Error(
            `No block named "${name}". Blocks in this workbook: ${
                known || '(none)'
            }.`
        )
    }
    return found
}

export const setBlockDescription: Tool<
    {name: string; description: string},
    {ok: true}
> = {
    namespace: 'build',
    name: 'set_block_description',
    description: [
        'Write what a block is for, in prose, onto the block itself. Saved in the file and returned by describe_block, so it is how the next agent — or the next you, in a later session — learns what the table means.',
        'Say what one row represents, what any non-obvious field holds, and anything that must not be done to it. Do not restate the field names; they are already visible.',
        'Refused when the block reserves `modifyDescription` to its owner. Pass an empty string to clear it.',
    ].join('\n'),
    mutates: true,
    confirmation: 'once',
    inputSchema: {
        properties: {
            name: {type: 'string', description: 'Block ref name.'},
            description: {type: 'string'},
        },
        required: ['name', 'description'],
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)
        const block = await blockByName(client, input.name)
        await assertMayModify(client, block, 'modifyDescription')
        await commitTransaction(
            client,
            [
                {
                    type: 'setBlockDescription',
                    value: {
                        sheetIdx: block.sheetIdx,
                        blockId: block.blockId,
                        description: input.description,
                    },
                },
            ],
            'set_block_description'
        )
        return {
            data: {ok: true},
            display: `Described block ${input.name}`,
        }
    },
}

export const setBlockPermissions: Tool<
    {
        name: string
        operations: Partial<
            Record<BlockOp, 'all' | 'ownerOnly' | 'ownerAndUser'>
        >
        default_policy?: 'all' | 'ownerOnly' | 'ownerAndUser'
    },
    {ok: true}
> = {
    namespace: 'build',
    name: 'set_block_permissions',
    description: [
        'Set who may do what to a block, one operation at a time.',
        '',
        "Use it on a block you built that must stay under your control: leave `cellInput` open so the user keeps entering data, and reserve `insertDeleteLines`, `removeBlock` and `modifySchema` to the owner so a stray edit cannot take the table out of your hands. `removeBlock` is worth reserving even when the rest is open — deleting the block takes its records, its schema and this policy with it. `overrideValidation` is narrower than `cellInput`: reserving it lets the user keep typing but holds them to the fields' validation rules, while you can still seed a row you know is incomplete. `ownerOnly` means only the owning craft; `ownerAndUser` adds the person at the keyboard but no other craft; `all` means anyone.",
        '',
        "REPLACES the whole set: an operation you leave out goes back to following `default_policy`. State the block's full stance each time.",
        '',
        'The engine cannot enforce this by itself — it cannot tell who prompted an edit — so it is the host that refuses the operation. Setting it is a declaration, not a lock.',
    ].join('\n'),
    mutates: true,
    confirmation: 'always',
    inputSchema: {
        properties: {
            name: {type: 'string', description: 'Block ref name.'},
            operations: {
                type: 'object',
                description:
                    'Policy per operation. Omitted operations follow default_policy.',
                properties: Object.fromEntries(
                    BLOCK_OPS.map((op) => [
                        op,
                        {
                            type: 'string',
                            enum: ['all', 'ownerOnly', 'ownerAndUser'],
                        },
                    ])
                ),
            },
            default_policy: {
                type: 'string',
                enum: ['all', 'ownerOnly', 'ownerAndUser'],
                description:
                    "The block's fallback for operations left unstated. Omit to keep the current one.",
            },
        },
        required: ['name', 'operations'],
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)
        const block = await blockByName(client, input.name)
        // Changing the policy is itself governed: a block another craft
        // reserved must not be unlocked by asking nicely.
        await assertMayModify(client, block, 'modifySchema')
        const policy = (op: BlockOp) => input.operations[op] ?? undefined
        await commitTransaction(
            client,
            [
                {
                    type: 'setBlockPermissions',
                    value: {
                        sheetIdx: block.sheetIdx,
                        blockId: block.blockId,
                        permissions: {
                            insertDeleteLines: policy('insertDeleteLines'),
                            removeBlock: policy('removeBlock'),
                            modifySchema: policy('modifySchema'),
                            cellInput: policy('cellInput'),
                            sortByField: policy('sortByField'),
                            modifyDescription: policy('modifyDescription'),
                            overrideValidation: policy('overrideValidation'),
                        },
                        modifyPolicy: input.default_policy,
                    },
                },
            ],
            'set_block_permissions'
        )
        return {
            data: {ok: true},
            display: `Set permissions on block ${input.name}`,
        }
    },
}

/** Throw with the reason when this agent may not perform `op` on `block`. */
async function assertMayModify(
    client: Client,
    block: BlockInfo,
    op: BlockOp
): Promise<void> {
    const allowed = await client.mayModifyBlock({
        sheetIdx: block.sheetIdx,
        blockId: block.blockId,
        op,
        actor: WATSON_ACTOR,
    })
    if (isErrorMessage(allowed)) {
        throw new Error(`mayModifyBlock failed: ${allowed.msg}`)
    }
    if (!allowed) {
        const owner = block.owner ? `"${block.owner}"` : 'its creator'
        throw new Error(
            `Block "${
                block.schema?.name ?? block.blockId
            }" reserves ${op} to ${owner}, so this is not yours to change. Tell the user what you wanted to do and why it is refused.`
        )
    }
}

// ---------------------------------------------------------------------------
// create_analysis_block — a table's totals, as their own block
// ---------------------------------------------------------------------------

const AGG_FUNCS = ['SUM', 'COUNT', 'COUNTA', 'AVERAGE', 'MIN', 'MAX'] as const

interface CreateAnalysisBlockInput {
    source: string
    name?: string
    label?: string
    aggregates?: ReadonlyArray<{
        field: string
        func: (typeof AGG_FUNCS)[number]
    }>
}

/**
 * A block's number format per FIELD name, read off its render entries.
 *
 * This is what an analysis block or a pivot of it inherits: both aggregate a
 * source column, so both are measured in that column's units.
 */
function numFmtsOf(block: BlockInfo): Record<string, string | undefined> {
    const entries = (block.schema?.fields ?? []).map((f) => [
        f.field,
        block.fieldRenders?.find((r) => r.renderId === f.renderId)?.style
            ?.formatter || undefined,
    ])
    return Object.fromEntries(entries)
}

export const createAnalysisBlock: Tool<
    CreateAnalysisBlockInput,
    {block: string; block_id: number; aggregated: string[]}
> = {
    namespace: 'build',
    name: 'create_analysis_block',
    description: [
        'Add a block that analyses another one — a totals row, sitting directly below the table it summarises.',
        '',
        'It is an ordinary block that declares which block it analyses, so its result is addressable like any other: `BLOCKREF("<name>", "<label>", "<field>")`. That is the point of it being separate — a total you can only look at is much less useful than one you can reference.',
        '',
        "What the engine does with the declaration: it GENERATES each field's formula from it, so renaming a field of the source rebuilds the total instead of breaking it, and the total tracks the source as rows are added. Do not write the formulas yourself.",
        '',
        'By default every `number` field of the source gets a SUM and everything else is left blank; pass `aggregates` to choose. Removing the source removes this block with it.',
        '',
        'Read it back with describe_block: the analysis reports `analyzes`, the source reports `analyzed_by`. Never sum an analysis block alongside its source — that counts the same numbers twice.',
    ].join('\n'),
    mutates: true,
    confirmation: 'never',
    inputSchema: {
        properties: {
            source: {
                type: 'string',
                description: 'Ref name of the block to analyse.',
            },
            name: {
                type: 'string',
                description:
                    'Ref name for the new block. Defaults to "<source>_analysis".',
            },
            label: {
                type: 'string',
                description:
                    'What goes in the key column, and therefore the key the result is addressed by. Defaults to "TOTAL".',
            },
            aggregates: {
                type: 'array',
                description:
                    'Which source fields to aggregate and how. Omit to SUM every field the source declares as `number`.',
                items: {
                    type: 'object',
                    properties: {
                        field: {
                            type: 'string',
                            description: 'Field name of the SOURCE block.',
                        },
                        func: {type: 'string', enum: [...AGG_FUNCS]},
                    },
                    required: ['field', 'func'],
                },
            },
        },
        required: ['source'],
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)
        const all = await client.getAllBlocks({})
        if (isErrorMessage(all)) {
            throw new Error(`getAllBlocks failed: ${all.msg}`)
        }
        const source = all.find((b) => b.schema?.name === input.source)
        if (!source) {
            throw new Error(`no block with ref name "${input.source}"`)
        }
        const schema = source.schema
        if (!schema) {
            throw new Error(
                `block "${input.source}" has no schema, so it has no fields to aggregate`
            )
        }
        const name = input.name ?? `${input.source}_analysis`
        if (all.some((b) => b.schema?.name === name)) {
            throw new Error(
                `a block named "${name}" already exists — ref names are how formulas reach a block, so pick another`
            )
        }
        const label = input.label ?? 'TOTAL'
        // An analysis block mirrors its source's columns one for one, so its
        // key column is the source's. Read off the schema: see `keyColumnOf`.
        const keyCol = keyColumnOf(schema)

        const ordered = [...schema.fields].sort((a, b) => a.idx - b.idx)
        // Default: SUM every field the source DECLARES as a number. The
        // declaration is why this can be a default at all — guessing from the
        // data would sum an id column.
        const chosen = new Map<string, (typeof AGG_FUNCS)[number]>()
        if (input.aggregates?.length) {
            for (const a of input.aggregates) {
                if (!ordered.some((f) => f.field === a.field)) {
                    throw new Error(
                        `block "${input.source}" has no field named "${a.field}"`
                    )
                }
                chosen.set(a.field, a.func)
            }
        } else {
            for (const f of ordered) {
                if (f.fieldType?.kind === 'number') chosen.set(f.field, 'SUM')
            }
        }
        if (chosen.size === 0) {
            throw new Error(
                `nothing to aggregate: block "${input.source}" declares no number fields. ` +
                    'Pass `aggregates` explicitly, or declare a field type first.'
            )
        }

        const idRes = await client.getAvailableBlockId({
            sheetIdx: source.sheetIdx,
        })
        if (isErrorMessage(idRes)) {
            throw new Error(`getAvailableBlockId failed: ${idRes.msg}`)
        }
        const blockId = idRes
        const row = source.rowStart + source.rowCnt

        await commitTransaction(
            client,
            [
                // Room first, or the new block would land on whatever sits
                // below the table. This is also what keeps the pair adjacent
                // as the source grows later.
                {
                    type: 'insertRows',
                    value: {sheetIdx: source.sheetIdx, start: row, count: 1},
                },
                {
                    type: 'createBlock',
                    value: {
                        sheetIdx: source.sheetIdx,
                        id: blockId,
                        masterRow: row,
                        masterCol: source.colStart,
                        rowCnt: 1,
                        colCnt: source.colCnt,
                        // Declared as it is created, so it is never briefly a
                        // stray table a reader would take for records.
                        analyzes: source.blockId,
                        description: `Analysis of "${input.source}".`,
                    },
                },
                {
                    type: 'bindFormSchema',
                    value: {
                        refName: name,
                        sheetIdx: source.sheetIdx,
                        blockId,
                        fieldFrom: 0,
                        keyIdx: keyCol,
                        row: true,
                        fields: ordered.map((f, i) => {
                            const func = chosen.get(f.field)
                            return {
                                name: f.field,
                                renderId: `${name}__f${i}`,
                                // No value formula: the engine generates it
                                // from the aggregate declaration.
                                aggFunc: func,
                                aggField: func ? f.field : undefined,
                            }
                        }),
                    },
                },
                // The label is the key the result is addressed by, so it goes
                // in the key column — the SAME one the bind just declared.
                // These two used to disagree: the bind said 0 and the label
                // was written at `schema.keys[0].idx`, a RECORD-axis index.
                {
                    type: 'blockInput',
                    value: {
                        sheetIdx: source.sheetIdx,
                        blockId,
                        row: 0,
                        col: keyCol,
                        input: label,
                    },
                },
                // Carry each source column's number format across, so a total
                // of a currency column reads as currency. The counts are the
                // exception: they count records, not money.
                ...ordered.map((f, i) => {
                    const func = chosen.get(f.field)
                    const keep =
                        func === undefined || aggregateKeepsFormat(func)
                    const numFmt = source.fieldRenders?.find(
                        (r) => r.renderId === f.renderId
                    )?.style?.formatter
                    return {
                        type: 'upsertFieldRenderInfo' as const,
                        value: {
                            renderId: `${name}__f${i}`,
                            diyRender: false,
                            styleUpdate: {
                                setNumFmt: (keep ? numFmt : undefined) ?? '',
                            },
                        },
                    }
                }),
            ],
            `create_analysis_block("${input.source}")`
        )

        const aggregated = [...chosen.entries()].map(
            ([field, func]) => `${func} of ${field}`
        )
        return {
            data: {block: name, block_id: blockId, aggregated},
            display:
                `Created "${name}" below "${input.source}": ` +
                `${aggregated.join(', ')}. ` +
                `Reference a result with BLOCKREF("${name}", "${label}", "<field>").`,
        }
    },
}

// ---------------------------------------------------------------------------
// create_pivot / refresh_pivot — a cross-tab as an analysis block
// ---------------------------------------------------------------------------

interface CreatePivotInput {
    source: string
    rows: string
    columns?: string
    measure: string
    func?: (typeof AGG_FUNCS)[number]
    name?: string
    order?: 'ascending' | 'firstSeen' | 'custom'
    order_values?: string[]
    filters?: Array<{field: string; criteria: string}>
    row_total?: string
    extra_measures?: Array<{
        name: string
        func: (typeof AGG_FUNCS)[number]
        measure: string
        column?: string
    }>
}

export const editAnalysisBlock: Tool<
    {
        name: string
        aggregates?: Array<{field: string; func: AggFunc}>
        label?: string
    },
    {block: string; aggregated: string[]}
> = {
    namespace: 'build',
    name: 'edit_analysis_block',
    description: [
        "Change what an existing analysis block computes: which of the source's fields it aggregates, with which function, and the label its row is addressed by.",
        '',
        'Use this to arrive at an analysis in STEPS. Summing every number is often nearly right and wrong in one column — a rate wants AVERAGE, a text column wants COUNTA, an id column wants nothing at all. Adjust rather than rebuild: the block keeps its ref name, so formulas pointing at it keep working, and it is one undo.',
        '',
        '`aggregates` REPLACES the set outright — a field you leave out stops being computed and its cell goes blank. Read the current set from describe_block first if you mean to add to it.',
        '',
        'This is the simple kind of analysis: one row, one number per column. For one number per GROUP, use build__create_pivot / build__edit_pivot instead.',
    ].join('\n'),
    mutates: true,
    confirmation: 'never',
    inputSchema: {
        properties: {
            name: {
                type: 'string',
                description: 'Ref name of the analysis block.',
            },
            aggregates: {
                type: 'array',
                description:
                    'Replaces the whole set. Omit to leave the functions alone and change only `label`.',
                items: {
                    type: 'object',
                    properties: {
                        field: {
                            type: 'string',
                            description: 'Field name of the SOURCE block.',
                        },
                        func: {type: 'string', enum: [...AGG_FUNCS]},
                    },
                    required: ['field', 'func'],
                },
            },
            label: {
                type: 'string',
                description:
                    'New row label, which is also the key the result is addressed by. Omit to keep it.',
            },
        },
        required: ['name'],
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)
        const block = await blockByName(client, input.name)
        if (block.analyzes === undefined) {
            throw new Error(
                `block "${input.name}" does not analyse anything, so there is nothing to edit. Create one with build__create_analysis_block.`
            )
        }
        if (block.pivot) {
            throw new Error(
                `block "${input.name}" is a pivot — use build__edit_pivot, which changes rows and columns as well as the number.`
            )
        }
        const all = await client.getAllBlocks({})
        if (isErrorMessage(all)) {
            throw new Error(`getAllBlocks failed: ${all.msg}`)
        }
        const source = all.find((b) => b.blockId === block.analyzes)
        if (!source?.schema) {
            throw new Error(
                `analysis block "${input.name}" no longer has a source block`
            )
        }

        // Omitted means unchanged, so the current declarations are the
        // starting point — read off this block's own schema, where they live.
        const current: Array<{field: string; func: AggFunc}> = (
            block.schema?.fields ?? []
        )
            .filter((f) => f.aggFunc !== undefined && f.aggField !== undefined)
            .map((f) => ({
                field: f.aggField as string,
                func: f.aggFunc as AggFunc,
            }))
        const aggregates = input.aggregates ?? current
        if (aggregates.length === 0) {
            throw new Error(
                `nothing to aggregate: pass \`aggregates\` with at least one field`
            )
        }

        const numFmtOf = (renderId: string) =>
            source.fieldRenders?.find((r) => r.renderId === renderId)?.style
                ?.formatter || undefined
        const ops = await agentOps(client, 'edit_analysis_block')
        const applied = await ops.editAnalysisBlock({
            sheetIdx: block.sheetIdx,
            blockId: block.blockId,
            refName: input.name,
            source: {
                sheetIdx: source.sheetIdx,
                blockId: source.blockId,
                refName: source.schema.name,
                rowStart: source.rowStart,
                rowCnt: source.rowCnt,
                colStart: source.colStart,
                fields: [...source.schema.fields]
                    .sort((a, b) => a.idx - b.idx)
                    .map((f) => ({
                        name: f.field,
                        isNumber: f.fieldType?.kind === 'number',
                        numFmt: numFmtOf(f.renderId),
                    })),
                keyIdx: keyColumnOf(source.schema),
            },
            aggregates,
            label: input.label,
        })

        const aggregated = applied.map((a) => `${a.func} of ${a.field}`)
        return {
            data: {block: input.name, aggregated},
            display:
                `"${input.name}" now computes ${aggregated.join(', ')}.` +
                (input.label ? ` Row labelled "${input.label}".` : ''),
        }
    },
}

export const createPivot: Tool<
    CreatePivotInput,
    {
        block: string
        block_id: number
        rows: string[]
        columns: string[]
        unassigned_records: number
    }
> = {
    namespace: 'build',
    name: 'create_pivot',
    description: [
        'Cross-tabulate a table: one row per distinct value of `rows`, one column per distinct value of `columns`, each cell aggregating `measure`.',
        '',
        'The result is an ordinary block, so every cell is addressable: `BLOCKREF("<name>", "<a rows value>", "<a columns value>")`. That is what lets you put one number from it in a sentence or feed it to another calculation.',
        '',
        'You declare the recipe; the engine generates every cell from it. Do not write formulas, and do not write into the block — renaming a field of the source rebuilds the pivot rather than breaking it, which is only true because nothing is hand-written.',
        '',
        '`rows` and `columns` must be fields whose values REPEAT (a region, a quarter, a status). Pointing either at an id gives one row per record, which is the source table again, not a pivot.',
        '',
        "IMPORTANT: a pivot's numbers are live but its SHAPE is not. When new values appear in the source, its rows and columns fall behind while every number in it stays correct — call build__refresh_pivot. describe_block reports when that has happened.",
    ].join('\n'),
    mutates: true,
    confirmation: 'never',
    inputSchema: {
        properties: {
            source: {
                type: 'string',
                description: 'Ref name of the table to pivot.',
            },
            rows: {
                type: 'string',
                description:
                    'Field of the source whose distinct values become the ROWS. Its values must repeat.',
            },
            columns: {
                type: 'string',
                description:
                    'Field whose distinct values become the COLUMNS. Omit for a simple group-by with one value column.',
            },
            measure: {
                type: 'string',
                description: 'Field being aggregated. Normally a number field.',
            },
            func: {
                type: 'string',
                enum: [...AGG_FUNCS],
                description:
                    'How to aggregate. Defaults to SUM. COUNT counts matching RECORDS and ignores `measure`; COUNTA counts the records whose `measure` is filled in, which is how you ask how complete a column is.',
            },
            name: {
                type: 'string',
                description:
                    'Ref name for the new block. Defaults to "<source>_pivot".',
            },
            order: {
                type: 'string',
                enum: ['ascending', 'firstSeen', 'custom'],
                description:
                    "Order of the rows. `ascending` (default) sorts; `firstSeen` keeps the source's own sequence; `custom` uses `order_values`.",
            },
            order_values: {
                type: 'array',
                items: {type: 'string'},
                description:
                    'The row sequence for `order: custom`. A value you omit is placed after the listed ones, never hidden.',
            },
            filters: {
                type: 'array',
                description:
                    'Which source records count at all. Omit to count every one. Applied to the rows AND the numbers, so a group left with no records gets no row rather than a row reading 0.',
                items: {
                    type: 'object',
                    properties: {
                        field: {
                            type: 'string',
                            description: 'Field of the SOURCE block.',
                        },
                        criteria: {
                            type: 'string',
                            description:
                                'Spreadsheet condition syntax: `>100`, `East`, `<>closed`.',
                        },
                    },
                    required: ['field', 'criteria'],
                },
            },
            row_total: {
                type: 'string',
                description:
                    'Name for a column totalling each row across EVERY value of `columns` — e.g. "Total". Omit for no total column.',
            },
            extra_measures: {
                type: 'array',
                description:
                    'Extra columns with their own function and measure, for showing more than one number per group.',
                items: {
                    type: 'object',
                    properties: {
                        name: {
                            type: 'string',
                            description: 'Column name in the pivot.',
                        },
                        func: {type: 'string', enum: [...AGG_FUNCS]},
                        measure: {
                            type: 'string',
                            description: 'Field of the SOURCE block.',
                        },
                        column: {
                            type: 'string',
                            description:
                                'Restrict it to one value of `columns`. Omit to span every value.',
                        },
                    },
                    required: ['name', 'func', 'measure'],
                },
            },
        },
        required: ['source', 'rows', 'measure'],
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)
        const all = await client.getAllBlocks({})
        if (isErrorMessage(all)) {
            throw new Error(`getAllBlocks failed: ${all.msg}`)
        }
        const source = all.find((b) => b.schema?.name === input.source)
        if (!source) {
            throw new Error(`no block with ref name "${input.source}"`)
        }
        const schema = source.schema
        if (!schema) {
            throw new Error(
                `block "${input.source}" has no schema, so it has no fields to group by`
            )
        }
        const has = (f: string) => schema.fields.some((x) => x.field === f)
        for (const [what, f] of [
            ['rows', input.rows],
            ['measure', input.measure],
            ...(input.columns ? [['columns', input.columns] as const] : []),
        ] as ReadonlyArray<readonly [string, string]>) {
            if (!has(f)) {
                throw new Error(
                    `\`${what}\`: block "${input.source}" has no field named "${f}". ` +
                        `It has: ${schema.fields
                            .map((x) => x.field)
                            .join(', ')}`
                )
            }
        }
        const name = input.name ?? `${input.source}_pivot`
        if (all.some((b) => b.schema?.name === name)) {
            throw new Error(
                `a block named "${name}" already exists — ref names are how formulas reach a block, so pick another`
            )
        }

        for (const f of input.filters ?? []) {
            if (!has(f.field)) {
                throw new Error(
                    `\`filters\`: block "${input.source}" has no field named "${f.field}". ` +
                        `It has: ${schema.fields
                            .map((x) => x.field)
                            .join(', ')}`
                )
            }
        }
        for (const m of input.extra_measures ?? []) {
            if (!has(m.measure)) {
                throw new Error(
                    `\`extra_measures\`: block "${input.source}" has no field named "${m.measure}".`
                )
            }
        }
        if (input.order === 'custom' && !input.order_values?.length) {
            throw new Error(
                '`order: custom` needs `order_values` — the sequence to put the rows in.'
            )
        }
        if (input.row_total && !input.columns) {
            throw new Error(
                'A row total spans the values of `columns`, and this pivot has none — ' +
                    'without `columns` every column already totals the whole row.'
            )
        }

        const idRes = await client.getAvailableBlockId({
            sheetIdx: source.sheetIdx,
        })
        if (isErrorMessage(idRes)) {
            throw new Error(`getAvailableBlockId failed: ${idRes.msg}`)
        }

        // A row total first, then the extra measures — the order a reader
        // expects, and the order the engine preserves across a refresh.
        const extraColumns = [
            ...(input.row_total
                ? [{name: input.row_total, colValue: null}]
                : []),
            ...(input.extra_measures ?? []).map((m) => ({
                name: m.name,
                colValue: m.column ?? null,
                func: m.func,
                measure: m.measure,
            })),
        ]
        const ops = await agentOps(client, 'create_pivot')
        const made = await ops.createPivot({
            source: {
                sheetIdx: source.sheetIdx,
                blockId: source.blockId,
                refName: input.source,
                rowStart: source.rowStart,
                rowCnt: source.rowCnt,
                colStart: source.colStart,
                // So a pivot of a currency column reads as currency.
                numFmts: numFmtsOf(source),
            },
            blockId: idRes,
            refName: name,
            rowDim: input.rows,
            colDim: input.columns,
            measure: input.measure,
            func: input.func ?? 'SUM',
            order: input.order,
            orderValues: input.order_values,
            filters: input.filters,
            extraColumns,
        })

        const func = input.func ?? 'SUM'
        const shape = input.columns
            ? `${made.keys.length} x ${made.fields.length}`
            : `${made.keys.length} row(s)`
        return {
            data: {
                block: name,
                block_id: idRes,
                rows: made.keys,
                columns: made.fields,
                unassigned_records: made.unassignedRecords,
            },
            display:
                `Created pivot "${name}" (${shape}): ${func} of ${input.measure} ` +
                `by ${input.rows}${
                    input.columns ? ` x ${input.columns}` : ''
                }. ` +
                `Reference a cell with BLOCKREF("${name}", "<${
                    input.rows
                }>", "<${input.columns ?? made.fields[0]}>").` +
                (made.unassignedRecords > 0
                    ? ` NOTE: ${made.unassignedRecords} record(s) have no ${input.rows} and are in no cell of it.`
                    : ''),
        }
    },
}

export const editPivot: Tool<
    {
        name: string
        rows?: string
        columns?: string | null
        measure?: string
        func?: AggFunc
        order?: DimOrder
        order_values?: string[]
        filters?: Array<{field: string; criteria: string}>
        row_total?: string
        extra_measures?: Array<{
            name: string
            func: AggFunc
            measure: string
            column?: string
        }>
    },
    {
        block: string
        rows: string[]
        columns: string[]
        unassigned_records: number
    }
> = {
    namespace: 'build',
    name: 'edit_pivot',
    description: [
        "Change an existing pivot's recipe — what it groups by, what it measures, how, in what order, over which records — and reshape it to match.",
        '',
        'Use this rather than deleting and recreating: the block keeps its ref name, so every formula pointing at it keeps working, and the whole change is one undo.',
        '',
        'This is also the way to REPAIR a pivot whose recipe stopped resolving (describe_block reports `pivot_is_broken`) — for instance after a source field was renamed. A broken pivot reads 0 in every cell rather than erroring, so it must be fixed, not refreshed: a refresh fails the same way.',
        '',
        'Everything you omit is UNCHANGED. What you pass replaces that part outright — `filters: []` clears the filters, `columns: null` turns a cross-tab into a simple group-by.',
    ].join('\n'),
    mutates: true,
    confirmation: 'never',
    inputSchema: {
        properties: {
            name: {type: 'string', description: 'Ref name of the pivot block.'},
            rows: {
                type: 'string',
                description:
                    'New row dimension. Its values must repeat. Omit to keep the current one.',
            },
            columns: {
                type: 'string',
                description:
                    'New column dimension. Pass null to drop the columns and make it a simple group-by. Omit to keep the current one.',
            },
            measure: {
                type: 'string',
                description:
                    'New field to aggregate. Omit to keep the current one.',
            },
            func: {
                type: 'string',
                enum: [...AGG_FUNCS],
                description: 'New aggregate. Omit to keep the current one.',
            },
            order: {
                type: 'string',
                enum: ['ascending', 'firstSeen', 'custom'],
                description: 'New row order. Omit to keep the current one.',
            },
            order_values: {
                type: 'array',
                items: {type: 'string'},
                description: 'The row sequence for `order: custom`.',
            },
            filters: {
                type: 'array',
                description:
                    'Replaces the current filters outright. Pass an empty array to count every record again.',
                items: {
                    type: 'object',
                    properties: {
                        field: {type: 'string'},
                        criteria: {
                            type: 'string',
                            description:
                                'Spreadsheet condition syntax: `>100`, `East`, `<>closed`.',
                        },
                    },
                    required: ['field', 'criteria'],
                },
            },
            row_total: {
                type: 'string',
                description:
                    'Name for a column totalling each row across every column value. Replaces the declared columns along with `extra_measures`.',
            },
            extra_measures: {
                type: 'array',
                description:
                    'Replaces the declared extra columns outright, together with `row_total`. Omit BOTH to keep the ones the pivot has.',
                items: {
                    type: 'object',
                    properties: {
                        name: {type: 'string'},
                        func: {type: 'string', enum: [...AGG_FUNCS]},
                        measure: {type: 'string'},
                        column: {type: 'string'},
                    },
                    required: ['name', 'func', 'measure'],
                },
            },
        },
        required: ['name'],
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)
        const block = await blockByName(client, input.name)
        const was = block.pivot
        if (!was) {
            throw new Error(
                `block "${input.name}" is not a pivot, so it has no recipe to edit`
            )
        }
        const all = await client.getAllBlocks({})
        if (isErrorMessage(all)) {
            throw new Error(`getAllBlocks failed: ${all.msg}`)
        }
        const source = all.find((b) => b.blockId === block.analyzes)
        if (!source) {
            throw new Error(
                `pivot "${input.name}" no longer has a source block, so there is nothing to plan against`
            )
        }

        // Omitted means unchanged. `columns` is the one that needs a third
        // state: absent keeps it, null drops it.
        const rowDim = input.rows ?? was.rowDim
        const colDim =
            input.columns === undefined
                ? (was.colDim ?? undefined)
                : (input.columns ?? undefined)
        const measure = input.measure ?? was.measure
        const func = (input.func ?? was.func) as AggFunc

        const fields = source.schema?.fields ?? []
        const has = (f: string) => fields.some((x) => x.field === f)
        for (const [what, f] of [
            ['rows', rowDim],
            ['measure', measure],
            ...(colDim ? [['columns', colDim] as const] : []),
            ...(input.filters ?? []).map((x) => ['filters', x.field] as const),
        ] as ReadonlyArray<readonly [string, string]>) {
            if (!has(f)) {
                throw new Error(
                    `\`${what}\`: block "${source.schema?.name}" has no field named "${f}". ` +
                        `It has: ${fields.map((x) => x.field).join(', ')}`
                )
            }
        }

        // The declared columns are replaced as a set, or kept as a set — a
        // half-replaced set would be a shape nobody asked for.
        const restating =
            input.row_total !== undefined || input.extra_measures !== undefined
        const extraColumns = restating
            ? [
                  ...(input.row_total
                      ? [{name: input.row_total, colValue: null}]
                      : []),
                  ...(input.extra_measures ?? []).map((m) => ({
                      name: m.name,
                      colValue: m.column ?? null,
                      func: m.func,
                      measure: m.measure,
                  })),
              ]
            : (block.schema?.fields ?? [])
                  .filter((f) => f.pivotColValue !== undefined)
                  .map((f) => ({
                      name: f.field,
                      colValue:
                          f.pivotColValue === '*'
                              ? null
                              : (f.pivotColValue ?? null),
                      func: f.pivotFunc as AggFunc | undefined,
                      measure: f.pivotMeasure,
                  }))
        const ops = await agentOps(client, 'edit_pivot')
        const made = await ops.editPivot({
            sheetIdx: block.sheetIdx,
            blockId: block.blockId,
            refName: input.name,
            source: {
                sheetIdx: source.sheetIdx,
                blockId: source.blockId,
                refName: source.schema?.name ?? '',
                rowStart: source.rowStart,
                rowCnt: source.rowCnt,
                colStart: source.colStart,
                numFmts: numFmtsOf(source),
            },
            currentRowCnt: block.rowCnt,
            currentColCnt: block.colCnt,
            rowDim,
            colDim,
            measure,
            func,
            order: (input.order ?? was.order) as DimOrder | undefined,
            orderValues: input.order_values ?? was.orderValues ?? undefined,
            filters: input.filters ?? was.filters ?? undefined,
            extraColumns,
        })

        return {
            data: {
                block: input.name,
                rows: made.keys,
                columns: made.fields,
                unassigned_records: made.unassignedRecords,
            },
            display:
                `Re-cut "${input.name}": rows = ${rowDim}` +
                (colDim ? `, columns = ${colDim}` : '') +
                `, ${func} of ${measure}. ` +
                `Now ${made.keys.length} row(s) x ${made.fields.length} column(s).` +
                (made.unassignedRecords > 0
                    ? ` ${made.unassignedRecords} record(s) have an empty ${rowDim} and are in no cell.`
                    : ''),
        }
    },
}

export const refreshPivot: Tool<
    {name: string},
    {
        changed: boolean
        added_rows: string[]
        removed_rows: string[]
        added_columns: string[]
        removed_columns: string[]
        unassigned_records: number
    }
> = {
    namespace: 'build',
    name: 'refresh_pivot',
    description: [
        "Bring a pivot's rows and columns back in line with its source.",
        '',
        'Its NUMBERS were never stale — they are live formulas. Only the set of rows and columns falls behind, because no formula can add a row. That is exactly why this matters: a stale pivot shows correct numbers with whole groups missing, and totals taken from it are short with nothing to say so.',
        '',
        'Call it before reading or reporting a pivot that describe_block flagged. Safe and cheap to call when nothing has changed — it reports that it did nothing.',
    ].join('\n'),
    mutates: true,
    confirmation: 'never',
    inputSchema: {
        properties: {
            name: {type: 'string', description: 'Ref name of the pivot block.'},
        },
        required: ['name'],
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)
        const block = await blockByName(client, input.name)
        if (!block.pivot) {
            throw new Error(
                `block "${input.name}" is not a pivot, so there is no shape to refresh`
            )
        }
        // The key column holds the row dimension, and its FIELD name is what
        // the re-bind has to restate — read off the schema rather than taken
        // from the recipe, so a pivot whose key column was RENAMED keeps the
        // name it has instead of being reset to the dimension's.
        //
        // Found BY COLUMN, via `keyColumnOf` — which is the whole point of
        // that helper, and where the trap it exists for is written down.
        const keyField =
            block.schema?.fields.find(
                (f) => f.idx === keyColumnOf(block.schema!)
            )?.field ?? block.pivot.rowDim

        // The source carries the number formats a refreshed column inherits.
        // Absent (a pivot whose source was removed) the refresh still runs and
        // simply leaves formats alone.
        const all = await client.getAllBlocks({})
        const source = isErrorMessage(all)
            ? undefined
            : all.find((b) => b.blockId === block.analyzes)
        const ops = await agentOps(client, 'refresh_pivot')
        const changed = await ops.refreshPivot({
            sheetIdx: block.sheetIdx,
            blockId: block.blockId,
            refName: input.name,
            keyField,
            // So a row total or a second measure is restated rather than
            // rewritten as an ordinary derived column.
            currentFields: block.schema?.fields,
            // So a column the refresh ADDS is formatted like the ones beside
            // it. The formats live on the SOURCE, which is the block this
            // pivot analyses.
            formats: source
                ? {
                      numFmts: numFmtsOf(source),
                      measure: block.pivot.measure,
                      func: block.pivot.func as AggFunc,
                  }
                : undefined,
        })

        if (!changed) {
            return {
                data: {
                    changed: false,
                    added_rows: [],
                    removed_rows: [],
                    added_columns: [],
                    removed_columns: [],
                    unassigned_records: 0,
                },
                display: `"${input.name}" was already current — nothing to refresh.`,
            }
        }

        const bits: string[] = []
        const say = (label: string, xs: string[]) => {
            if (xs.length) bits.push(`${label} ${xs.join(', ')}`)
        }
        say('added rows', changed.addedKeys)
        say('removed rows', changed.removedKeys)
        say('added columns', changed.addedFields)
        say('removed columns', changed.removedFields)
        return {
            data: {
                changed: true,
                added_rows: changed.addedKeys,
                removed_rows: changed.removedKeys,
                added_columns: changed.addedFields,
                removed_columns: changed.removedFields,
                unassigned_records: changed.unassignedRecords,
            },
            display:
                `Refreshed "${input.name}": ${bits.join('; ')}.` +
                (changed.unassignedRecords > 0
                    ? ` ${changed.unassignedRecords} record(s) still belong to no group (their grouping value is blank) and are in no cell — a refresh cannot fix that.`
                    : ''),
        }
    },
}

export const BUILDER_TOOLS: Tool[] = [
    convertToBlock as Tool,
    renameBlock as Tool,
    renameField as Tool,
    createSheet,
    createBlock,
    addBlockRows,
    deleteBlockRows,
    moveBlockRow,
    setFieldRule,
    defineEnumSet,
    listBlocks,
    describeBlock,
    createAnalysisBlock as Tool,
    editAnalysisBlock as Tool,
    createPivot as Tool,
    editPivot as Tool,
    refreshPivot as Tool,
    setBlockDescription as Tool,
    setBlockPermissions as Tool,
    evalFormula,
    checkpoint,
] as Tool[]
