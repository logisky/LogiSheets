import {describe, expect, it} from 'vitest'
import type {TempCellChange} from 'logisheets-web'
import {
    adjacentChange,
    countBySheet,
    outlineEdges,
    stepMadeChange,
} from './review-model'

function change(
    sheetIdx: number,
    row: number,
    col: number,
    over: Partial<TempCellChange> = {}
): TempCellChange {
    return {
        sheetIdx,
        row,
        col,
        kind: 'written',
        oldValue: 'empty',
        newValue: {type: 'number', value: 1},
        step: 0,
        writtenBy: [0],
        ...over,
    }
}

describe('adjacentChange', () => {
    const changes = [change(0, 1, 1), change(0, 4, 0), change(1, 0, 2)]

    it('walks forward across sheets and wraps', () => {
        expect(adjacentChange(changes, null, 1)).toBe(changes[0])
        expect(adjacentChange(changes, changes[0], 1)).toBe(changes[1])
        expect(adjacentChange(changes, changes[1], 1)).toBe(changes[2])
        expect(adjacentChange(changes, changes[2], 1)).toBe(changes[0])
    })

    it('walks backward and wraps', () => {
        expect(adjacentChange(changes, null, -1)).toBe(changes[2])
        expect(adjacentChange(changes, changes[0], -1)).toBe(changes[2])
        expect(adjacentChange(changes, changes[2], -1)).toBe(changes[1])
    })

    it('starts from a place that is not itself a change', () => {
        const from = {sheetIdx: 0, row: 2, col: 0}
        expect(adjacentChange(changes, from, 1)).toBe(changes[1])
        expect(adjacentChange(changes, from, -1)).toBe(changes[0])
    })

    it('has nothing to offer with no changes', () => {
        expect(adjacentChange([], null, 1)).toBeUndefined()
    })
})

describe('stepMadeChange', () => {
    it('credits a written cell to every step that wrote it', () => {
        const c = change(0, 0, 0, {writtenBy: [0, 2], step: 2})
        expect(stepMadeChange(c, 0)).toBe(true)
        expect(stepMadeChange(c, 1)).toBe(false)
        expect(stepMadeChange(c, 2)).toBe(true)
    })

    it('credits a recalculated cell to the step that moved it', () => {
        const c = change(0, 0, 0, {
            kind: 'recalculated',
            writtenBy: [],
            step: 1,
        })
        expect(stepMadeChange(c, 0)).toBe(false)
        expect(stepMadeChange(c, 1)).toBe(true)
    })
})

it('countBySheet counts per tab', () => {
    const m = countBySheet([change(0, 0, 0), change(2, 0, 0), change(0, 1, 0)])
    expect(m.get(0)).toBe(2)
    expect(m.get(1)).toBeUndefined()
    expect(m.get(2)).toBe(1)
})

describe('outlineEdges', () => {
    it('outlines one cell on all four sides', () => {
        expect(outlineEdges([{row: 3, col: 3}])).toHaveLength(4)
    })

    it('draws no line between neighbours', () => {
        // An L: (0,0) (1,0) (1,1). Perimeter is 8 unit edges.
        const edges = outlineEdges([
            {row: 0, col: 0},
            {row: 1, col: 0},
            {row: 1, col: 1},
        ])
        expect(edges).toHaveLength(8)
        expect(edges).not.toContainEqual({row: 0, col: 0, side: 'bottom'})
        expect(edges).not.toContainEqual({row: 1, col: 0, side: 'right'})
    })
})
