/**
 * The review's pure logic: which change comes next, which changes a step
 * made, which edges of a group of marked cells face the outside. Kept apart
 * from the components so it can be tested without a grid.
 */

import type {
    TempBlockChange,
    TempCellChange,
    TempLineChange,
    TempPropChange,
} from 'logisheets-web'

/** Where a change sits: sheet, then row, then column. */
export interface CellPlace {
    sheetIdx: number
    row: number
    col: number
}

/** Reading order: sheet → row → column. */
export function comparePlaces(a: CellPlace, b: CellPlace): number {
    return a.sheetIdx - b.sheetIdx || a.row - b.row || a.col - b.col
}

/**
 * Whether `step` made this change. A written or cleared cell belongs to
 * every step that wrote it; a recalculated or restyled cell to the last step
 * that moved it.
 */
export function stepMadeChange(change: TempCellChange, step: number): boolean {
    if (change.kind === 'written' || change.kind === 'cleared')
        return change.writes.some((w) => w.step === step)
    return change.step === step
}

/**
 * How the grid marks rows or columns: an inserted run, or one gap where
 * removed lines used to be. Steps that remove lines meeting at the same gap
 * — rows 5–6 in one step, row 7 in the next — leave several engine runs
 * there; they are one seam on screen, so they are one mark, and `parts`
 * keeps each run with its own step (removed parts in their old order).
 */
export interface LineMark {
    sheetIdx: number
    /** Set for a block's own records (rows) or fields (columns). */
    blockId?: number
    /** For a block's lines: the block's first line across, and its span. */
    crossStart: number
    crossCount: number
    isRow: boolean
    kind: TempLineChange['kind']
    start: number
    /** Lines in all parts together. */
    count: number
    parts: TempLineChange[]
}

export function lineMarks(lines: readonly TempLineChange[]): LineMark[] {
    const out: LineMark[] = []
    const gaps = new Map<string, LineMark>()
    for (const l of lines) {
        if (l.kind === 'inserted') {
            out.push({...pick(l), count: l.count, parts: [l]})
            continue
        }
        const key = `${l.sheetIdx}:${l.blockId ?? '-'}:${l.isRow}:${l.start}`
        const gap = gaps.get(key)
        if (gap) {
            gap.count += l.count
            gap.parts.push(l)
            continue
        }
        const mark = {...pick(l), count: l.count, parts: [l]}
        gaps.set(key, mark)
        out.push(mark)
    }
    for (const gap of gaps.values())
        gap.parts.sort(
            (a, b) => (a.originalStart ?? 0) - (b.originalStart ?? 0)
        )
    return out
}

function pick(l: TempLineChange) {
    return {
        sheetIdx: l.sheetIdx,
        blockId: l.blockId,
        crossStart: l.crossStart,
        crossCount: l.crossCount,
        isRow: l.isRow,
        kind: l.kind,
        start: l.start,
    }
}

/** Whether `step` made any part of a line mark. */
export function stepMadeLine(m: LineMark, step: number): boolean {
    return m.parts.some((p) => p.step === step)
}

/**
 * One stop in the review: a changed cell, a line mark (placed at its first
 * line, in column / row 0), a block created, removed or moved (placed at its
 * top-left cell), or another change (see `placeOfProp`).
 */
export type ReviewPlace = CellPlace &
    (
        | {cell: TempCellChange; line?: never; block?: never; prop?: never}
        | {line: LineMark; cell?: never; block?: never; prop?: never}
        | {block: TempBlockChange; cell?: never; line?: never; prop?: never}
        | {prop: TempPropChange; cell?: never; line?: never; block?: never}
    )

/**
 * Where a sheet, merge, size or block-setting change is visited: a sheet at
 * its first cell, a row's height at its first cell, a column's width at its
 * top, a merge or block at its top-left. Hidden lines cannot be stood on, so
 * a hidden run is visited at the line after it, where its seam is. A deleted
 * sheet has no place.
 */
export function placeOfProp(p: TempPropChange): CellPlace | null {
    if (p.sheetIdx === undefined || p.sheetIdx === null) return null
    if (p.kind === 'rowsHidden')
        return {sheetIdx: p.sheetIdx, row: p.row + p.rowCount, col: 0}
    if (p.kind === 'colsHidden')
        return {sheetIdx: p.sheetIdx, row: 0, col: p.col + p.colCount}
    return {sheetIdx: p.sheetIdx, row: p.row, col: p.col}
}

/**
 * Where a line mark is visited: its first line (for a gap, the line after),
 * at the sheet's first column / row — or the block's, for a block's lines.
 */
export function placeOfLine(l: {
    sheetIdx: number
    isRow: boolean
    start: number
    crossStart?: number
}): CellPlace {
    const across = l.crossStart ?? 0
    return l.isRow
        ? {sheetIdx: l.sheetIdx, row: l.start, col: across}
        : {sheetIdx: l.sheetIdx, row: across, col: l.start}
}

/** Every change with a place, in reading order. */
export function reviewPlaces(
    cells: readonly TempCellChange[],
    lines: readonly LineMark[],
    blocks: readonly TempBlockChange[] = [],
    props: readonly TempPropChange[] = []
): ReviewPlace[] {
    const out: ReviewPlace[] = cells.map((cell) => ({
        sheetIdx: cell.sheetIdx,
        row: cell.row,
        col: cell.col,
        cell,
    }))
    for (const line of lines) out.push({...placeOfLine(line), line})
    for (const block of blocks)
        out.push({
            sheetIdx: block.sheetIdx,
            row: block.row,
            col: block.col,
            block,
        })
    for (const prop of props) {
        const at = placeOfProp(prop)
        if (at) out.push({...at, prop})
    }
    return out.sort(comparePlaces)
}

/** Whether `step` made this stop (see `stepMadeChange`). */
export function stepMadePlace(p: ReviewPlace, step: number): boolean {
    if (p.cell) return stepMadeChange(p.cell, step)
    if (p.line) return stepMadeLine(p.line, step)
    if (p.prop) return p.prop.steps.includes(step)
    return p.block.step === step
}

/**
 * The stop after (`dir` 1) or before (`dir` -1) `from` in reading order,
 * wrapping at the ends. With no `from`, the first (or last) one.
 * `changes` must be in reading order.
 */
export function adjacentChange<T extends CellPlace>(
    changes: readonly T[],
    from: CellPlace | null,
    dir: 1 | -1
): T | undefined {
    if (changes.length === 0) return undefined
    if (!from) return dir === 1 ? changes[0] : changes[changes.length - 1]
    if (dir === 1) {
        const next = changes.find((c) => comparePlaces(c, from) > 0)
        return next ?? changes[0]
    }
    for (let i = changes.length - 1; i >= 0; i -= 1)
        if (comparePlaces(changes[i], from) < 0) return changes[i]
    return changes[changes.length - 1]
}

/** How many changes each sheet has, by tab position. */
export function countBySheet(
    changes: readonly CellPlace[]
): Map<number, number> {
    const out = new Map<number, number>()
    for (const c of changes) out.set(c.sheetIdx, (out.get(c.sheetIdx) ?? 0) + 1)
    return out
}

export type Side = 'top' | 'right' | 'bottom' | 'left'

export interface Edge {
    row: number
    col: number
    side: Side
}

/**
 * The outside edges of a set of cells: for each cell, the sides whose
 * neighbour is not in the set. Drawing just these outlines every connected
 * group as one region, however ragged, with no lines inside it.
 */
export function outlineEdges(
    cells: readonly {row: number; col: number}[]
): Edge[] {
    const has = new Set(cells.map((c) => key(c.row, c.col)))
    const out: Edge[] = []
    for (const {row, col} of cells) {
        if (!has.has(key(row - 1, col))) out.push({row, col, side: 'top'})
        if (!has.has(key(row, col + 1))) out.push({row, col, side: 'right'})
        if (!has.has(key(row + 1, col))) out.push({row, col, side: 'bottom'})
        if (!has.has(key(row, col - 1))) out.push({row, col, side: 'left'})
    }
    return out
}

function key(row: number, col: number): string {
    return `${row}:${col}`
}

/** The part of one sheet the grid shows, as inclusive `[first, last]` runs:
 *  one per axis, or two when frozen lines are followed by scrolled ones. */
export interface ViewWindow {
    sheetIdx: number
    rows: readonly [number, number][]
    cols: readonly [number, number][]
}

/**
 * Whether a review stop is on screen. A sheet's row run is seen whatever the
 * columns, and vice versa; a block's lines also need some of the block's
 * extent across in view.
 */
export function placeInView(p: ReviewPlace, w: ViewWindow | null): boolean {
    if (!w || p.sheetIdx !== w.sheetIdx) return false
    const rowsIn = (a: number, b: number) =>
        w.rows.some(([lo, hi]) => b >= lo && a <= hi)
    const colsIn = (a: number, b: number) =>
        w.cols.some(([lo, hi]) => b >= lo && a <= hi)
    const b = p.block
    if (b)
        return (
            rowsIn(b.row, b.row + b.rowCount - 1) &&
            colsIn(b.col, b.col + b.colCount - 1)
        )
    const l = p.line
    if (!l) return rowsIn(p.row, p.row) && colsIn(p.col, p.col)
    // A gap shows at the boundary before `start`, so `start` itself counts.
    const last = l.kind === 'removed' ? l.start : l.start + l.count - 1
    const along = l.isRow ? rowsIn(l.start, last) : colsIn(l.start, last)
    if (!along || l.blockId === undefined) return along
    const acrossEnd = l.crossStart + l.crossCount - 1
    return l.isRow
        ? colsIn(l.crossStart, acrossEnd)
        : rowsIn(l.crossStart, acrossEnd)
}

/** Whether a step changed anything, and none of it is on screen. */
export function stepOutOfView(
    places: readonly ReviewPlace[],
    step: number,
    w: ViewWindow | null
): boolean {
    let any = false
    for (const p of places) {
        if (!stepMadePlace(p, step)) continue
        if (placeInView(p, w)) return false
        any = true
    }
    return any
}

/**
 * One line of a step's "where" list in the review panel: a cell it wrote, a
 * group of touching cells it wrote, a run of lines, or a block. `place` is
 * where clicking it goes.
 */
export type WhereItem =
    | {
          kind: 'cell'
          place: CellPlace
          change: TempCellChange
          /** What the cell held before this step wrote it, and after. */
          before: CellText
          after: CellText
      }
    | {
          kind: 'range'
          place: CellPlace
          /** Inclusive bounds of the group. */
          rows: [number, number]
          cols: [number, number]
          count: number
      }
    | {kind: 'line'; place: CellPlace; line: LineMark}
    | {kind: 'block'; place: CellPlace; block: TempBlockChange}
    | {kind: 'prop'; place: CellPlace; prop: TempPropChange}
    /** One block's settings changes (fields, description, permissions). */
    | {kind: 'settings'; place: CellPlace; props: TempPropChange[]}
    /** A deleted sheet: nowhere left to go. */
    | {kind: 'gone'; place?: never; prop: TempPropChange}

/** Cells a step wrote at or below which they are listed one by one. */
const LIST_CELLS = 3

/**
 * What `step` changed, where, in reading order: up to `limit` items and how
 * many more there are. Cells it only recalculated or restyled are left to
 * the summary line; a few written cells are listed one by one, more are
 * merged into groups of touching cells (each with its bounds). Costs what
 * the step changed.
 */
export function stepWhere(
    places: readonly ReviewPlace[],
    step: number,
    limit = 4,
    gone: readonly TempPropChange[] = []
): {items: WhereItem[]; more: number} {
    const written: ReviewPlace[] = []
    const items: WhereItem[] = []
    // Changes with no place lead — a deleted sheet, a name that is a
    // constant: there is nothing to sort them by.
    const lead: WhereItem[] = gone
        .filter((p) => p.steps.includes(step))
        .map((prop) => ({kind: 'gone', prop}))
    for (const p of places) {
        if (!stepMadePlace(p, step)) continue
        const at = {sheetIdx: p.sheetIdx, row: p.row, col: p.col}
        if (p.line) items.push({kind: 'line', place: at, line: p.line})
        else if (
            p.prop &&
            p.prop.blockId !== undefined &&
            p.prop.blockId !== null
        ) {
            // A block's settings are one line, however many changed.
            const same = items.find(
                (i) =>
                    i.kind === 'settings' &&
                    i.place.sheetIdx === at.sheetIdx &&
                    i.props[0].blockId === p.prop!.blockId
            )
            if (same && same.kind === 'settings') same.props.push(p.prop)
            else items.push({kind: 'settings', place: at, props: [p.prop]})
        } else if (p.prop) items.push({kind: 'prop', place: at, prop: p.prop})
        else if (p.block) items.push({kind: 'block', place: at, block: p.block})
        else if (p.cell.kind === 'written' || p.cell.kind === 'cleared')
            written.push(p)
    }
    const cellItem = (p: ReviewPlace): WhereItem => ({
        kind: 'cell',
        place: {sheetIdx: p.sheetIdx, row: p.row, col: p.col},
        change: p.cell!,
        ...stepWrite(p.cell!, step),
    })
    if (written.length <= LIST_CELLS) {
        items.push(...written.map(cellItem))
    } else {
        // A group of one is just a cell: show what it was set to.
        const at = new Map(
            written.map((p) => [`${p.sheetIdx}:${p.row}:${p.col}`, p])
        )
        for (const g of cellGroups(written)) {
            const one =
                g.kind === 'range' && g.count === 1
                    ? at.get(
                          `${g.place.sheetIdx}:${g.place.row}:${g.place.col}`
                      )
                    : undefined
            items.push(one ? cellItem(one) : g)
        }
    }
    items.sort((a, b) => comparePlaces(a.place!, b.place!))
    const all = [...lead, ...items]
    return {
        items: all.slice(0, limit),
        more: Math.max(0, all.length - limit),
    }
}

/** Touching cells (sharing a side), per sheet, as groups with bounds. */
function cellGroups(cells: readonly CellPlace[]): WhereItem[] {
    const id = (p: CellPlace) => `${p.sheetIdx}:${p.row}:${p.col}`
    const left = new Map(cells.map((p) => [id(p), p]))
    const out: WhereItem[] = []
    for (const start of cells) {
        if (!left.delete(id(start))) continue
        let r0 = start.row
        let r1 = start.row
        let c0 = start.col
        let c1 = start.col
        let count = 0
        const todo = [start]
        while (todo.length) {
            const p = todo.pop()!
            count += 1
            r0 = Math.min(r0, p.row)
            r1 = Math.max(r1, p.row)
            c0 = Math.min(c0, p.col)
            c1 = Math.max(c1, p.col)
            for (const [dr, dc] of [
                [1, 0],
                [-1, 0],
                [0, 1],
                [0, -1],
            ]) {
                const n = {
                    sheetIdx: p.sheetIdx,
                    row: p.row + dr,
                    col: p.col + dc,
                }
                const next = left.get(id(n))
                if (next) {
                    left.delete(id(n))
                    todo.push(next)
                }
            }
        }
        out.push({
            kind: 'range',
            place: {sheetIdx: start.sheetIdx, row: r0, col: c0},
            rows: [r0, r1],
            cols: [c0, c1],
            count,
        })
    }
    return out
}

/** A cell's content as the review shows it: its formula, else its value. */
export interface CellText {
    value: TempCellChange['oldValue']
    formula?: string
}

/**
 * What `step` changed a cell from and to: the write before it (or what the
 * cell held before the branch) and its own write.
 */
export function stepWrite(
    c: TempCellChange,
    step: number
): {before: CellText; after: CellText} {
    const i = c.writes.findIndex((w) => w.step === step)
    const prev = i > 0 ? c.writes[i - 1] : undefined
    const own = i >= 0 ? c.writes[i] : undefined
    return {
        before: prev
            ? {value: prev.value, formula: prev.formula}
            : {value: c.oldValue, formula: c.oldFormula},
        after: own
            ? {value: own.value, formula: own.formula}
            : {value: c.newValue, formula: c.newFormula},
    }
}
