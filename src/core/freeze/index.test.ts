import {describe, expect, it} from 'vitest'
import {
    buildSelectedDataFromCell,
    buildSelectedDataFromLines,
} from 'logisheets-engine'
import type {Grid} from 'logisheets-engine'
import {freezeAtSelection, freezeThrough} from './index'

const lines = (from: number, n: number) =>
    Array.from({length: n}, (_, i) => ({idx: from + i, height: 20, width: 80}))

const grid = (over: Partial<Grid> = {}): Grid => ({
    anchorX: 0,
    anchorY: 0,
    subOffsetX: 0,
    subOffsetY: 0,
    rows: lines(0, 20),
    columns: lines(0, 10),
    ...over,
})
const at = (row: number, col: number) =>
    buildSelectedDataFromCell(row, col, 'none')

describe('freezeAtSelection', () => {
    it('keeps what is above and to the left of the cell', () => {
        expect(freezeAtSelection(at(2, 1), grid())).toEqual({
            startRow: 0,
            rowCount: 2,
            startCol: 0,
            colCount: 1,
        })
    })

    it('has nothing to freeze at the first cell', () => {
        expect(freezeAtSelection(at(0, 0), grid())).toBeNull()
    })

    it('freezes one way only for a selected row or column', () => {
        const row = buildSelectedDataFromLines(3, 3, 'row', 'none')
        expect(freezeAtSelection(row, grid())).toMatchObject({
            rowCount: 3,
            colCount: 0,
        })
        const col = buildSelectedDataFromLines(2, 2, 'col', 'none')
        expect(freezeAtSelection(col, grid())).toMatchObject({
            rowCount: 0,
            colCount: 2,
        })
    })

    it('starts at the first whole row on screen', () => {
        const g = grid({rows: lines(40, 20), anchorY: 805, subOffsetY: 5})
        expect(freezeAtSelection(at(43, 0), g)).toMatchObject({
            startRow: 41,
            rowCount: 2,
        })
    })

    it('starts over once the frozen rows and the rest are apart', () => {
        const now = {startRow: 0, rowCount: 1, startCol: 0, colCount: 0}
        const freeze = {
            rowCount: 1,
            colCount: 0,
            width: 0,
            height: 20,
            startX: 0,
            startY: 0,
            minAnchorX: 0,
            minAnchorY: 20,
        }
        const together = grid({freeze, anchorY: 20})
        expect(freezeAtSelection(at(3, 0), together, now)).toMatchObject({
            startRow: 0,
            rowCount: 3,
        })
        const apart = grid({
            freeze,
            anchorY: 2000,
            rows: [...lines(0, 1), ...lines(100, 19)],
        })
        expect(freezeAtSelection(at(103, 0), apart, now)).toMatchObject({
            startRow: 100,
            rowCount: 3,
        })
    })
})

describe('freezeThrough', () => {
    it('includes the line and leaves the other axis alone', () => {
        const now = {startRow: 0, rowCount: 1, startCol: 0, colCount: 0}
        expect(freezeThrough('col', 1, grid(), now)).toEqual({
            startRow: 0,
            rowCount: 1,
            startCol: 0,
            colCount: 2,
        })
    })
})
