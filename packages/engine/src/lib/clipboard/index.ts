/**
 * Copy, cut and paste for the grid.
 *
 * A copy goes out twice. The system clipboard gets HTML and text other
 * programs read ({@link toHtml}); this object keeps the cells themselves, with
 * their formulas and exact styles, for a paste back into the same workbook.
 * On paste the system clipboard decides which one counts: when it still holds
 * what this object wrote the kept cells are used, otherwise what it holds now
 * is read as a table from elsewhere.
 *
 * A paste is one transaction, so one undo step.
 */

import type {
    BlockInfo,
    EditPayload,
    ErrorMessage,
    MergeCell,
    RawStyle,
    ReproducibleCell,
    SelectedData,
    SheetCoordinate,
    Value,
} from 'logisheets-web'
import {isErrorMessage} from 'logisheets-web'
import type {DataService} from '../clients/service'
import {getSelectedCellRange, getSelectedLines} from '../components/utils'
import {OWN_TABLE_ATTR, parseHtmlTable, type PastedStyle} from './html-read'
import {toHtml, type CopiedCell} from './html-write'
import {pasteTiles} from './tiles'
import {parseTsv, toTsv} from './text'
import {readText} from './values'

export {readClipboard, writeClipboard} from './browser'

const MAX_ROWS = 1048576
const MAX_COLS = 16384

/** More cells than this in one copy or paste is refused, not attempted. */
export const MAX_CLIPBOARD_CELLS = 100_000

export interface CellRect {
    startRow: number
    startCol: number
    endRow: number
    endCol: number
}

export interface ClipboardContent {
    html: string
    text: string
}

/** Why a copy or a paste did nothing. */
export type ClipboardProblem =
    /** Over {@link MAX_CLIPBOARD_CELLS}. */
    | 'tooLarge'
    /** Nothing on the clipboard a grid can take. */
    | 'empty'
    /** The browser did not let the page at the clipboard. */
    | 'denied'
    /** It would run past the last row or column. */
    | 'offSheet'
    /** A protected cell is in the way; nothing was written. */
    | 'blocked'
    /** The engine refused it; see `message`. */
    | 'failed'

export interface PasteOutcome {
    problem?: ClipboardProblem
    message?: string
    /** Where the cells landed. */
    rect?: CellRect
    /** Cells left alone because a block computes them. */
    skippedComputed: number
    /**
     * After a cut: formulas that read the moved cells and could not follow,
     * because a block's field or a rule owns them.
     */
    leftBehind: number
    /** Numbers arrived only as displayed, so they may have been rounded. */
    rounded: boolean
}

/** The cells the grid outlines after a copy or a cut. */
export interface MarkedRange {
    sheetId: number
    rect: CellRect
    cut: boolean
}

interface Kept {
    id: string
    content: ClipboardContent
    sheetId: number
    /** The copied cells: the used part of the selection. */
    rect: CellRect
    /** Whole lines were selected, `rect` being only what they hold. */
    whole?: 'row' | 'col'
    rows: ReproducibleCell[][]
    merges: MergeCell[]
    /** The workbook as it was then; a cut only stands while it still is. */
    version: number
}

/** A cell to paste. Without `style` the destination keeps its own. */
interface SourceCell {
    value: Value
    /** Without its `=`. */
    formula?: string
    /** Where `formula` was written; relative references count from there. */
    at?: SheetCoordinate
    style?: RawStyle
    pasted?: PastedStyle
    /** `pasted` is a spreadsheet's formatting, to be taken whole. */
    fromSheet?: boolean
    numFmt?: string
    /** The text a value was read from. */
    text?: string
}

interface Source {
    rows: SourceCell[][]
    merges: MergeCell[]
    rounded: boolean
    kept?: Kept
}

export class GridClipboard {
    private _kept: Kept | null = null
    private _marked: MarkedRange | null = null
    private _listeners = new Set<() => void>()
    /** Our own paste is writing; the change it makes is not an edit. */
    private _pasting = false

    constructor(private readonly _service: DataService) {
        _service.getWorkbook().registerCellUpdatedCallback(() => {
            if (this._marked && !this._pasting) void this._unmarkIfChanged()
        })
    }

    /** The range to outline, until it is pasted (cut), cancelled or edited. */
    get marked(): MarkedRange | null {
        return this._marked
    }

    /** Called whenever {@link marked} changes. Returns the unsubscriber. */
    onMarkedChange(f: () => void): () => void {
        this._listeners.add(f)
        return () => this._listeners.delete(f)
    }

    private _mark(marked: MarkedRange | null): void {
        this._marked = marked
        this._listeners.forEach((f) => f())
    }

    /**
     * Esc: drop the outline. A cut is called off; what was copied can still be
     * pasted. Answers whether there was anything to cancel.
     */
    cancel(): boolean {
        if (!this._marked) return false
        this._mark(null)
        return true
    }

    /** Forget everything, for a workbook that is no longer open. */
    clear(): void {
        this._kept = null
        if (this._marked) this._mark(null)
    }

    /**
     * An edit ends the outline, as in Excel: rows may have moved under it, and
     * a cut carried out later would take the wrong cells.
     */
    private async _unmarkIfChanged(): Promise<void> {
        const version = await this._version()
        if (this._pasting) return
        if (this._marked && this._kept && version !== this._kept.version)
            this._mark(null)
    }

    private async _version(): Promise<number> {
        const v = await this._service.getWorkbook().getVersion()
        return isErrorMessage(v) ? -1 : v
    }

    /**
     * Keep the selected cells and answer what to put on the system clipboard.
     * Nothing changes in the workbook, for a cut either: its cells move when
     * they are pasted.
     */
    async copy(
        sheetIdx: number,
        selected: SelectedData,
        cut: boolean
    ): Promise<ClipboardContent | ClipboardProblem> {
        const area = await this._resolve(sheetIdx, selected)
        if (!area) return 'empty'
        const {rect, whole} = area
        const count =
            (rect.endRow - rect.startRow + 1) *
            (rect.endCol - rect.startCol + 1)
        if (count > MAX_CLIPBOARD_CELLS) return 'tooLarge'
        const wb = this._service.getWorkbook()
        const [read, merged, version] = await Promise.all([
            wb.readCellsForCopy({sheetIdx, ...rect}),
            this._merges(sheetIdx, rect),
            this._version(),
        ])
        if (isErrorMessage(read)) return 'failed'
        const width = rect.endCol - rect.startCol + 1
        const cells: CopiedCell[][] = []
        const rows: ReproducibleCell[][] = []
        for (let i = 0; i < read.cells.length; i += width) {
            rows.push(read.cells.slice(i, i + width))
            cells.push(
                read.infos
                    .slice(i, i + width)
                    .map((info, c) => ({info, text: read.texts[i + c]}))
            )
        }
        const merges = merged
            .filter((m) => contains(rect, m))
            .map((m) => shift(m, -rect.startRow, -rect.startCol))
        const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
        const content = {
            html: toHtml(cells, merges, id),
            text: toTsv(cells.map((row) => row.map((c) => c.text))),
        }
        const sheetId = this._service.getSheetIdByIdx(sheetIdx)
        this._kept = {
            id,
            content,
            sheetId,
            rect,
            whole,
            rows,
            merges,
            version,
        }
        this._mark({
            sheetId,
            rect: whole
                ? {
                      ...rect,
                      ...(whole === 'row'
                          ? {endCol: MAX_COLS - 1}
                          : {endRow: MAX_ROWS - 1}),
                  }
                : rect,
            cut,
        })
        return content
    }

    /**
     * Paste what the system clipboard holds onto the selection. `null` stands
     * for a clipboard the browser would not show; the kept cells are pasted
     * then, if there are any.
     */
    async paste(
        sheetIdx: number,
        selected: SelectedData,
        held: ClipboardContent | null,
        valuesOnly = false
    ): Promise<PasteOutcome> {
        this._pasting = true
        try {
            return await this._paste(sheetIdx, selected, held, valuesOnly)
        } finally {
            this._pasting = false
        }
    }

    private async _paste(
        sheetIdx: number,
        selected: SelectedData,
        held: ClipboardContent | null,
        valuesOnly: boolean
    ): Promise<PasteOutcome> {
        const nothing = {skippedComputed: 0, leftBehind: 0, rounded: false}
        const kept = this._keptFor(held)
        const source = kept
            ? fromKept(kept)
            : held
              ? await this._fromOutside(held, valuesOnly)
              : null
        if (!source || source.rows.length === 0)
            return {...nothing, problem: held ? 'empty' : 'denied'}

        const cut =
            !!kept &&
            !valuesOnly &&
            this._marked?.cut === true &&
            (await this._version()) === kept.version
        const height = source.rows.length
        const width = source.rows[0].length
        const target = await this._target(sheetIdx, selected, source, cut)
        if (!target) return {...nothing, problem: 'empty'}
        const {rect, tiles} = target
        if (rect.endRow >= MAX_ROWS || rect.endCol >= MAX_COLS)
            return {...nothing, problem: 'offSheet'}
        if (height * width * tiles.length > MAX_CLIPBOARD_CELLS)
            return {...nothing, problem: 'tooLarge'}

        const blocks = await this._blocks(sheetIdx)
        const inBlock = (row: number, col: number) =>
            blocks.some((b) => holds(blockRect(b), row, col))
        const payloads: EditPayload[] = []

        const own = await this._stylesAt(
            sheetIdx,
            rect,
            source,
            valuesOnly,
            inBlock
        )
        if (isErrorMessage(own.styles)) return fail(nothing, own.styles)

        let leftBehind = 0
        let formulas: EditPayload[] = []
        if (cut) {
            const srcIdx = this._sheetIdx(kept.sheetId)
            if (srcIdx < 0) return {...nothing, problem: 'empty'}
            if (
                srcIdx === sheetIdx &&
                kept.rect.startRow === rect.startRow &&
                kept.rect.startCol === rect.startCol
            ) {
                this._mark(null)
                return {...nothing, rect}
            }
            const plan = await this._service.getWorkbook().planMoveCells({
                srcSheetIdx: srcIdx,
                srcStartRow: kept.rect.startRow,
                srcStartCol: kept.rect.startCol,
                srcEndRow:
                    kept.whole === 'col' ? MAX_ROWS - 1 : kept.rect.endRow,
                srcEndCol:
                    kept.whole === 'row' ? MAX_COLS - 1 : kept.rect.endCol,
                dstSheetIdx: sheetIdx,
                dstRow: rect.startRow,
                dstCol: rect.startCol,
            })
            if (isErrorMessage(plan)) return fail(nothing, plan)
            leftBehind = plan.leftBehind
            formulas = [
                ...plan.moved.map(cellInput),
                ...plan.followers.map(cellInput),
                ...plan.names.map((value): EditPayload => ({
                    type: 'defineName',
                    value,
                })),
            ]
            // Emptied first, so that where the two places overlap the moved
            // cells have the last word.
            payloads.push(...(await this._emptied(srcIdx, kept, own.blank)))
        }

        if (!valuesOnly) {
            const one = height === 1 && width === 1
            for (const m of await this._merges(sheetIdx, rect)) {
                // Pasting one cell onto a merged one fills it.
                if (
                    one &&
                    m.startRow === rect.startRow &&
                    m.startCol === rect.startCol
                )
                    continue
                payloads.push({
                    type: 'splitMergedCells',
                    value: {sheetIdx, row: m.startRow, col: m.startCol},
                })
            }
        }
        for (const tile of tiles) {
            const cells = source.rows.flatMap((row, r) =>
                row.map((cell, c) =>
                    this._write(cell, r, c, tile, own, cut, valuesOnly, inBlock)
                )
            )
            payloads.push({
                type: 'reproduceCells',
                value: {
                    sheetIdx,
                    startRow: tile.row,
                    startCol: tile.col,
                    cells,
                },
            })
            if (valuesOnly) continue
            for (const m of source.merges) {
                const at = shift(m, tile.row, tile.col)
                if (!blocks.some((b) => intersects(blockRect(b), at)))
                    payloads.push({
                        type: 'mergeCells',
                        value: {sheetIdx, ...at},
                    })
            }
        }
        payloads.push(...formulas)

        const failed = await this._service.handleTransaction({
            payloads,
            undoable: true,
            temp: false,
        })
        if (isErrorMessage(failed)) return fail(nothing, failed)

        if (cut) {
            // Its cells are elsewhere now, and what they held along with them.
            this._kept = null
            this._mark(null)
        } else if (kept && this._marked) {
            // The outline stands; so must the check for later edits.
            kept.version = await this._version()
        }
        return {
            rect,
            skippedComputed: countComputed(blocks, rect),
            leftBehind,
            rounded: source.rounded,
        }
    }

    /** The kept cells, when they are what the system clipboard holds. */
    private _keptFor(held: ClipboardContent | null): Kept | null {
        const kept = this._kept
        if (!kept || !held) return kept
        if (held.html.includes(OWN_TABLE_ATTR))
            return held.html.includes(kept.id) ? kept : null
        // Pasting as plain text, or a browser that strips the mark, leaves
        // the text to go by; HTML of another program settles it the other way.
        if (/urn:schemas-microsoft-com|google-sheets/i.test(held.html))
            return null
        return sameText(held.text, kept.content.text) ? kept : null
    }

    private async _fromOutside(
        {html, text}: ClipboardContent,
        valuesOnly: boolean
    ): Promise<Source | null> {
        const table = html ? parseHtmlTable(html) : null
        if (table) {
            return {
                merges: table.merges,
                rounded: table.rounded,
                rows: table.rows.map((row) =>
                    row.map(({value, style}) => ({
                        value,
                        pasted: style,
                        numFmt: style.numFmt,
                        fromSheet: table.fromSheet,
                    }))
                ),
            }
        }
        if (text === '') return null
        const lines = parseTsv(text)
        const width = Math.max(...lines.map((l) => l.length))
        const checks: Promise<void>[] = []
        const rows = lines.map((line) =>
            Array.from({length: width}, (_, c) => {
                const text = line[c] ?? ''
                const cell: SourceCell = {...readText(text), text}
                // Typed text is what this stands for, so `=A1` is a formula
                // here as it is in Excel; one that does not parse is text.
                if (!valuesOnly && text.length > 1 && text.startsWith('='))
                    checks.push(
                        this._service.checkFormula(text).then((ok) => {
                            if (ok) cell.formula = text.slice(1)
                        })
                    )
                return cell
            })
        )
        await Promise.all(checks)
        return {rows, merges: [], rounded: false}
    }

    /** The cells the selection stands for, whole lines cut to what they hold. */
    private async _resolve(
        sheetIdx: number,
        selected: SelectedData
    ): Promise<{rect: CellRect; whole?: 'row' | 'col'} | null> {
        const range = getSelectedCellRange(selected)
        const lines = range ? undefined : getSelectedLines(selected)
        if (!range && !lines) return null
        const dim = await this._service.getSheetDimension(sheetIdx)
        const maxRow = isErrorMessage(dim) ? 0 : Math.max(0, dim.maxRow)
        const maxCol = isErrorMessage(dim) ? 0 : Math.max(0, dim.maxCol)
        if (lines) {
            const lo = Math.min(lines.start, lines.end)
            const hi = Math.max(lines.start, lines.end)
            const rect =
                lines.type === 'row'
                    ? {startRow: lo, endRow: hi, startCol: 0, endCol: maxCol}
                    : {startRow: 0, endRow: maxRow, startCol: lo, endCol: hi}
            return {rect, whole: lines.type}
        }
        const rect = normalize(range!)
        const count =
            (rect.endRow - rect.startRow + 1) *
            (rect.endCol - rect.startCol + 1)
        if (count > MAX_CLIPBOARD_CELLS) {
            // A selection dragged past the data holds only what is there.
            rect.endRow = Math.max(rect.startRow, Math.min(rect.endRow, maxRow))
            rect.endCol = Math.max(rect.startCol, Math.min(rect.endCol, maxCol))
        }
        return {rect}
    }

    private async _target(
        sheetIdx: number,
        selected: SelectedData,
        source: Source,
        cut: boolean
    ): Promise<{rect: CellRect; tiles: SheetCoordinate[]} | null> {
        const area = await this._resolve(sheetIdx, selected)
        if (!area) return null
        const {rect, whole} = area
        const height = source.rows.length
        const width = source.rows[0].length
        // A lone merged cell is one cell to paste onto, whatever its size.
        const single =
            whole === undefined &&
            (await this._merges(sheetIdx, rect)).some(
                (m) => contains(m, rect) && contains(rect, m)
            )
        const lines = source.kept?.whole
        return pasteTiles(
            {
                startRow: rect.startRow,
                startCol: rect.startCol,
                // Lines onto lines line up; how far each reaches is the data's
                // doing, not a size the user chose.
                rows:
                    single || cut || lines === 'col'
                        ? 1
                        : rect.endRow - rect.startRow + 1,
                cols:
                    single || cut || lines === 'row'
                        ? 1
                        : rect.endCol - rect.startCol + 1,
            },
            height,
            width
        )
    }

    /** The destination's own styles where the source brings none. */
    private async _stylesAt(
        sheetIdx: number,
        rect: CellRect,
        source: Source,
        valuesOnly: boolean,
        inBlock: (row: number, col: number) => boolean
    ): Promise<OwnStyles> {
        const wb = this._service.getWorkbook()
        const dim = await this._service.getSheetDimension(sheetIdx)
        // Just past the used area nothing was ever formatted.
        const beyond = isErrorMessage(dim)
            ? {row: 0, col: 0}
            : {
                  row: Math.min(dim.maxRow + 1, MAX_ROWS - 1),
                  col: Math.min(dim.maxCol + 1, MAX_COLS - 1),
              }
        const all = valuesOnly || !source.rows[0][0].style
        const coordinates: SheetCoordinate[] = [beyond]
        for (let row = rect.startRow; row <= rect.endRow; row++)
            for (let col = rect.startCol; col <= rect.endCol; col++)
                if (all || inBlock(row, col)) coordinates.push({row, col})
        const got = await wb.getReproducibleCells({sheetIdx, coordinates})
        if (isErrorMessage(got))
            return {styles: got, blank: undefined as unknown as RawStyle}
        const styles = new Map<string, RawStyle>()
        for (const c of got.slice(1))
            styles.set(`${c.coordinate.row},${c.coordinate.col}`, c.style)
        return {styles, blank: got[0].style}
    }

    private _write(
        cell: SourceCell,
        r: number,
        c: number,
        tile: SheetCoordinate,
        own: OwnStyles,
        cut: boolean,
        valuesOnly: boolean,
        inBlock: (row: number, col: number) => boolean
    ): ReproducibleCell {
        const row = tile.row + r
        const col = tile.col + c
        const here = (own.styles as Map<string, RawStyle>).get(`${row},${col}`)
        // A block's look belongs to its fields.
        const keepOwn = valuesOnly || (here !== undefined && inBlock(row, col))
        let style: RawStyle
        let value = cell.value
        if (!keepOwn && cell.style) style = cell.style
        else if (!keepOwn && cell.pasted && cell.fromSheet)
            style = dress(own.blank, cell.pasted)
        else {
            style = here ?? own.blank
            // A cell formatted as text takes what it is given as text.
            if (style.formatter === '@' && cell.text)
                value = {type: 'str', value: cell.text}
            if (!keepOwn && cell.pasted) {
                const {bold, italic, underline, strike} = cell.pasted
                style = dress(style, {bold, italic, underline, strike})
            }
            const fmt = cell.numFmt ?? cell.style?.formatter
            if (fmt && fmt !== '@' && isGeneral(style.formatter))
                style = {...style, formatter: fmt}
        }
        return {
            // A formula that comes as text is read where it lands.
            coordinate: cell.at ?? {row, col},
            value,
            // Moved formulas are written by the plan, and values are values.
            formula: cut || valuesOnly ? undefined : cell.formula,
            style,
            appendix: [],
        }
    }

    /** Payloads that leave the cut cells empty, unformatted and unmerged. */
    private async _emptied(
        sheetIdx: number,
        kept: Kept,
        blank: RawStyle
    ): Promise<EditPayload[]> {
        const {rect} = kept
        const blocks = await this._blocks(sheetIdx)
        const payloads: EditPayload[] = kept.merges.map((m) => ({
            type: 'splitMergedCells',
            value: {
                sheetIdx,
                row: m.startRow + rect.startRow,
                col: m.startCol + rect.startCol,
            },
        }))
        for (let row = rect.startRow; row <= rect.endRow; row++) {
            let run: ReproducibleCell[] = []
            const flush = () => {
                if (run.length > 0)
                    payloads.push({
                        type: 'reproduceCells',
                        value: {
                            sheetIdx,
                            startRow: row,
                            startCol: run[0].coordinate.col,
                            cells: run,
                        },
                    })
                run = []
            }
            for (let col = rect.startCol; col <= rect.endCol; col++) {
                if (blocks.some((b) => holds(blockRect(b), row, col))) {
                    flush()
                    // Only the content: the look is the block's.
                    payloads.push({
                        type: 'cellClear',
                        value: {sheetIdx, row, col},
                    })
                } else
                    run.push({
                        coordinate: {row, col},
                        value: 'empty',
                        style: blank,
                        appendix: [],
                    })
            }
            flush()
        }
        return payloads
    }

    private async _merges(
        sheetIdx: number,
        rect: CellRect
    ): Promise<readonly MergeCell[]> {
        const m = await this._service.getMergedCells(
            sheetIdx,
            rect.startRow,
            rect.startCol,
            rect.endRow,
            rect.endCol
        )
        return isErrorMessage(m) ? [] : m
    }

    private async _blocks(sheetIdx: number): Promise<readonly BlockInfo[]> {
        const b = await this._service.getWorkbook().getAllBlocks({sheetIdx})
        return isErrorMessage(b) ? [] : b
    }

    private _sheetIdx(sheetId: number): number {
        return this._service
            .getCacheAllSheetInfo()
            .findIndex((s) => s.id === sheetId)
    }
}

interface OwnStyles {
    styles: Map<string, RawStyle> | ErrorMessage
    /** The workbook's unformatted cell. */
    blank: RawStyle
}

function fromKept(kept: Kept): Source {
    return {
        rows: kept.rows.map((row) =>
            row.map((c) => ({
                value: c.value,
                formula: c.formula,
                at: c.coordinate,
                style: c.style,
            }))
        ),
        merges: kept.merges,
        rounded: false,
        kept,
    }
}

const cellInput = (
    value: Extract<EditPayload, {type: 'cellInput'}>['value']
): EditPayload => ({type: 'cellInput', value})

function fail(
    base: Omit<PasteOutcome, 'problem'>,
    e: ErrorMessage
): PasteOutcome {
    return {
        ...base,
        problem: e.ty === 403 ? 'blocked' : 'failed',
        message: e.msg,
    }
}

const isGeneral = (fmt: string) => fmt === '' || /^general$/i.test(fmt)

/** `base` with what was pasted laid over it. */
export function dress(base: RawStyle, p: PastedStyle): RawStyle {
    const color = (hex: string) => ({rgb: `FF${hex}`, tint: 0})
    const font = {...base.font}
    if (p.bold) font.bold = true
    if (p.italic) font.italic = true
    if (p.strike) font.strike = true
    if (p.underline) font.underline = {val: p.underline}
    if (p.color) font.color = color(p.color)
    if (p.fontSize) font.sz = {val: p.fontSize}
    if (p.fontName && p.fontName !== font.name?.val) {
        font.name = {val: p.fontName}
        // Both would point back at the font it replaces.
        font.scheme = undefined
        font.family = undefined
    }
    const out: RawStyle = {...base, font}
    if (p.background)
        out.fill = {
            type: 'patternFill',
            value: {patternType: 'solid', fgColor: color(p.background)},
        }
    if (p.borders) {
        const border = {...base.border}
        for (const side of ['top', 'right', 'bottom', 'left'] as const) {
            const b = p.borders[side]
            if (b)
                border[side] = {
                    style: b.style,
                    color: b.color ? color(b.color) : {auto: true, tint: 0},
                }
        }
        out.border = border
    }
    if (p.horizontal || p.vertical || p.wrap) {
        out.alignment = {
            ...base.alignment,
            ...(p.horizontal ? {horizontal: p.horizontal} : {}),
            ...(p.vertical ? {vertical: p.vertical} : {}),
            ...(p.wrap ? {wrap_text: true} : {}),
        }
    }
    if (p.numFmt) out.formatter = p.numFmt
    return out
}

function countComputed(blocks: readonly BlockInfo[], rect: CellRect): number {
    let count = 0
    for (const b of blocks) {
        const {schema} = b
        if (!schema || !intersects(blockRect(b), rect)) continue
        const byCol = schema.schemaType !== 'col'
        for (const f of schema.fields) {
            if (!f.valueFormula) continue
            const line = (byCol ? b.colStart : b.rowStart) + f.idx
            const [lo, hi] = byCol
                ? [rect.startCol, rect.endCol]
                : [rect.startRow, rect.endRow]
            if (line < lo || line > hi) continue
            const start = byCol ? b.rowStart : b.colStart
            const end = start + (byCol ? b.rowCnt : b.colCnt) - 1
            const [from, to] = byCol
                ? [rect.startRow, rect.endRow]
                : [rect.startCol, rect.endCol]
            const a = Math.max(start, from)
            const z = Math.min(end, to)
            count += Math.max(0, z - a + 1)
            const head =
                schema.headerIdx === undefined ? -1 : start + schema.headerIdx
            if (head >= a && head <= z) count--
        }
    }
    return count
}

/** Line ends differ by platform, and some end the last line too. */
function sameText(a: string, b: string): boolean {
    const plain = (s: string) => s.replace(/\r\n?/g, '\n').replace(/\n$/, '')
    return plain(a) === plain(b)
}

function normalize(r: CellRect): CellRect {
    return {
        startRow: Math.min(r.startRow, r.endRow),
        endRow: Math.max(r.startRow, r.endRow),
        startCol: Math.min(r.startCol, r.endCol),
        endCol: Math.max(r.startCol, r.endCol),
    }
}

const blockRect = (b: BlockInfo): CellRect => ({
    startRow: b.rowStart,
    startCol: b.colStart,
    endRow: b.rowStart + b.rowCnt - 1,
    endCol: b.colStart + b.colCnt - 1,
})

const holds = (r: CellRect, row: number, col: number) =>
    row >= r.startRow && row <= r.endRow && col >= r.startCol && col <= r.endCol

const contains = (outer: CellRect, inner: CellRect) =>
    holds(outer, inner.startRow, inner.startCol) &&
    holds(outer, inner.endRow, inner.endCol)

const intersects = (a: CellRect, b: CellRect) =>
    a.startRow <= b.endRow &&
    b.startRow <= a.endRow &&
    a.startCol <= b.endCol &&
    b.startCol <= a.endCol

const shift = (m: CellRect, dr: number, dc: number): CellRect => ({
    startRow: m.startRow + dr,
    startCol: m.startCol + dc,
    endRow: m.endRow + dr,
    endCol: m.endCol + dc,
})
