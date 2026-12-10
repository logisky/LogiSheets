/**
 * The review's pure logic: which change comes next, which changes a step
 * made, which edges of a group of marked cells face the outside. Kept apart
 * from the components so it can be tested without a grid.
 */

import type {TempCellChange} from 'logisheets-web'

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
        return change.writtenBy.includes(step)
    return change.step === step
}

/**
 * The change after (`dir` 1) or before (`dir` -1) `from` in reading order,
 * wrapping at the ends. With no `from`, the first (or last) change.
 * `changes` must be in reading order, as the engine returns them.
 */
export function adjacentChange(
    changes: readonly TempCellChange[],
    from: CellPlace | null,
    dir: 1 | -1
): TempCellChange | undefined {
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
    changes: readonly TempCellChange[]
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
