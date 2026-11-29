/**
 * Utility functions for the Formula Editor
 */

import type {TokenType, FormulaDisplayInfo, CellRef, FormulaArg} from './types'

/**
 * Special character used to represent line breaks in the editor.
 */
export const EOF = '\n'

/**
 * Display unit for rendering - combines token info with content.
 */
export interface DisplayUnit {
    content: string
    type: TokenType | 'eof' | 'plain'
}

/**
 * Convert formula display info to display units for rendering.
 * The offset accounts for the leading '=' being stripped before sending to backend.
 *
 * Treats token offsets as string indices, so it is only correct for ASCII
 * formulas — the backend emits UTF-8 byte offsets (see `TokenUnit`). The
 * CodeMirror editor does not use this; it converts offsets itself.
 *
 * @param formula - The full formula string (including leading '=')
 * @param displayInfo - Token info from backend
 * @returns Array of display units for rendering
 */
export function convertToDisplayUnits(
    formula: string,
    displayInfo: FormulaDisplayInfo
): DisplayUnit[] {
    const offset = 1 // Account for leading '='
    const units: DisplayUnit[] = []
    let stringIdx = 0

    for (const tokenUnit of displayInfo.tokenUnits) {
        const start = tokenUnit.start + offset
        const end = tokenUnit.end + offset

        // Add plain text before this token
        if (start > stringIdx) {
            const content = formula.slice(stringIdx, start)
            if (content) {
                units.push(...splitAtLineBreaks({content, type: 'plain'}))
            }
        }

        // Add the token itself
        const content = formula.slice(start, end)
        if (content) {
            units.push(
                ...splitAtLineBreaks({content, type: tokenUnit.tokenType})
            )
        }

        stringIdx = end
    }

    // Add remaining text after last token
    if (stringIdx < formula.length) {
        const content = formula.slice(stringIdx)
        if (content) {
            units.push(...splitAtLineBreaks({content, type: 'plain'}))
        }
    }

    return units
}

/**
 * Split a display unit at line breaks.
 */
function splitAtLineBreaks(unit: DisplayUnit): DisplayUnit[] {
    const units: DisplayUnit[] = []
    const parts = unit.content.split(EOF)

    for (let i = 0; i < parts.length; i++) {
        if (parts[i]) {
            units.push({content: parts[i], type: unit.type})
        }
        if (i < parts.length - 1) {
            units.push({content: '', type: 'eof'})
        }
    }

    return units
}

/**
 * Check if a cell reference is local to the current sheet.
 * Local refs get colored backgrounds, external refs are plain text.
 * `Sheet1:Sheet1!A1` (a 3-D span of one sheet) counts as local.
 */
export function isLocalCellRef(
    cellRef: CellRef,
    currentSheet: string
): boolean {
    // External workbook reference
    if (cellRef.workbook !== undefined) {
        return false
    }
    // 3D reference (Sheet1:Sheet2)
    if (
        cellRef.sheet1 !== undefined &&
        cellRef.sheet2 !== undefined &&
        cellRef.sheet1 !== cellRef.sheet2
    ) {
        return false
    }
    // Different sheet reference
    if (cellRef.sheet1 !== undefined && cellRef.sheet1 !== currentSheet) {
        return false
    }
    return true
}

/**
 * The palette color index of each ref in `cellRefs` (parallel array), or
 * `undefined` for a ref that is not local (not colored). Refs to the same
 * cells share one color, as in Excel: `=A1+B1*A1` colors both `A1`s alike,
 * and `A1`, `$A$1` and `A1:A1` are the same ref. Colors are handed out in
 * order of first appearance.
 *
 * logisheets-engine's `getReferenceHighlightRects` applies the same rule to
 * the grid overlay, so a ref's text and its range on the grid match; keep
 * the two in step.
 */
export function refColorIndices(
    cellRefs: readonly CellRef[],
    currentSheet: string
): (number | undefined)[] {
    const seen = new Map<string, number>()
    return cellRefs.map((ref) => {
        if (!isLocalCellRef(ref, currentSheet)) return undefined
        const key = cellRefKey(ref)
        let idx = seen.get(key)
        if (idx === undefined) {
            idx = seen.size
            seen.set(key, idx)
        }
        return idx
    })
}

/** Identity of the cells a local ref covers, ignoring `$` and corner order. */
function cellRefKey(ref: CellRef): string {
    const span = (a?: number, b?: number) =>
        a === undefined
            ? '-'
            : b === undefined
              ? `${a}:${a}`
              : `${Math.min(a, b)}:${Math.max(a, b)}`
    return `${span(ref.row1, ref.row2)}/${span(ref.col1, ref.col2)}`
}

/**
 * Case-insensitive subsequence match: every query char must appear in
 * `target` in order (greedy, first occurrence). `indices` are the matched
 * positions in `target`; an empty query matches everything.
 */
export function fuzzyMatch(
    query: string,
    target: string
): {matched: boolean; indices: number[]} {
    const queryLower = query.toLowerCase()
    const targetLower = target.toLowerCase()
    const indices: number[] = []

    let queryIdx = 0
    for (
        let i = 0;
        i < targetLower.length && queryIdx < queryLower.length;
        i++
    ) {
        if (targetLower[i] === queryLower[queryIdx]) {
            indices.push(i)
            queryIdx++
        }
    }

    return {
        matched: queryIdx === queryLower.length,
        indices,
    }
}

/**
 * Whether the text is a formula: starts with '=' after trimming, or is an
 * array formula `{=...}`. Note the editor strips the '=' only when it is the
 * very first character, so ` =A1` or `{=A1}` reach `getDisplayUnits` as-is.
 */
export function isFormula(text: string): boolean {
    const trimmed = text.trim()
    if (trimmed.startsWith('=')) return true
    // Array formula
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        return trimmed.slice(1).trim().startsWith('=')
    }
    return false
}

/**
 * Cycle a cell reference's absolute/relative markers the way Excel's F4 does:
 *
 *   A1  →  $A$1  →  A$1  →  $A1  →  A1
 *
 * Handles an optional sheet/workbook prefix (`Sheet1!A1` keeps the prefix) and
 * ranges (`A1:B2` — both endpoints move to the same state, as in Excel). The
 * next state is derived from the first endpoint and applied uniformly.
 *
 * Returns `null` when `text` is not a plain A1-style reference (named ranges,
 * R1C1, structured refs, …) so the caller can leave it untouched.
 */
export function cycleReferenceAbsolute(text: string): string | null {
    const bang = text.lastIndexOf('!')
    const prefix = bang >= 0 ? text.slice(0, bang + 1) : ''
    const body = bang >= 0 ? text.slice(bang + 1) : text

    const parsed = body.split(':').map((part) => {
        const m = /^(\$?)([A-Za-z]{1,3})(\$?)([0-9]+)$/.exec(part)
        return m
            ? {colAbs: m[1] === '$', col: m[2], rowAbs: m[3] === '$', row: m[4]}
            : null
    })
    if (parsed.some((p) => p === null)) return null

    // State of the first endpoint, then the next state in the F4 cycle.
    const first = parsed[0]!
    const state =
        !first.colAbs && !first.rowAbs
            ? 0
            : first.colAbs && first.rowAbs
              ? 1
              : !first.colAbs && first.rowAbs
                ? 2
                : 3
    const [colAbs, rowAbs] = [
        [false, false],
        [true, true],
        [false, true],
        [true, false],
    ][(state + 1) % 4]

    const rebuilt = parsed
        .map(
            (p) => `${colAbs ? '$' : ''}${p!.col}${rowAbs ? '$' : ''}${p!.row}`
        )
        .join(':')
    return prefix + rebuilt
}

// Shared offscreen canvas, created lazily on first measure (keeps the module
// importable where `document` is absent).
let measureCanvas: HTMLCanvasElement | null = null
let measureCtx: CanvasRenderingContext2D | null = null

/**
 * Width in CSS pixels of `text` rendered in `font` (a CSS font shorthand).
 * Falls back to 8 px per char when no 2D context is available.
 */
export function measureText(text: string, font: string): number {
    if (!measureCanvas) {
        measureCanvas = document.createElement('canvas')
        measureCtx = measureCanvas.getContext('2d')
    }
    if (!measureCtx) return text.length * 8 // Fallback

    measureCtx.font = font
    return measureCtx.measureText(text).width
}

/**
 * Generate a v4-shaped UUID from `Math.random` — fine for DOM ids, not
 * cryptographically unique.
 */
export function simpleUuid(): string {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0
        const v = c === 'x' ? r : (r & 0x3) | 0x8
        return v.toString(16)
    })
}

/**
 * The parameter list signature help shows, Excel style. The `startRepeated`
 * arg and every arg after it repeat as ONE group, numbered per round:
 * `IFS(logical_test1, value_if_true1, logical_test2, value_if_true2, ...)`,
 * `SUMIFS(sum_range, criteria_range1, criteria1, criteria_range2, ...)`,
 * `SUM(number1, number2, ...)`. At least two rounds are shown, more when
 * `argIndex` (0-based, the arg the cursor is in) is further along.
 *
 * `argDefs[i]` is the index into `args` that `params[i]` stands for, so the
 * caller can show the right description; the trailing `...` has none (-1).
 */
export function expandSignatureParams(
    args: readonly FormulaArg[],
    argIndex: number
): {params: string[]; argDefs: number[]} {
    const params: string[] = []
    const argDefs: number[] = []
    const groupStart = args.findIndex((a) => a.startRepeated)
    const fixed = groupStart < 0 ? args.length : groupStart
    for (let i = 0; i < fixed; i++) {
        params.push(args[i].argName)
        argDefs.push(i)
    }
    if (groupStart < 0) return {params, argDefs}

    const groupLen = args.length - groupStart
    const rounds = Math.max(
        2,
        Math.ceil((Math.max(argIndex, 0) + 1 - fixed) / groupLen)
    )
    for (let round = 1; round <= rounds; round++) {
        for (let k = 0; k < groupLen; k++) {
            params.push(`${args[groupStart + k].argName}${round}`)
            argDefs.push(groupStart + k)
        }
    }
    params.push('...')
    argDefs.push(-1)
    return {params, argDefs}
}
