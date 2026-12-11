import {describe, expect, it} from 'vitest'
import type {Grid} from 'logisheets-engine'
import type {TraceRect} from '@/store'
import {LeftTop} from '../diff-layer/geometry'
import {
    arrow,
    cellCentre,
    nearestCell,
    rangeRef,
    tagBeside,
    tagRightOf,
    traceBox,
} from './trace-geometry'

/** Rows from `firstRow`, 20px tall, 30 of them; columns from `firstCol`,
 * 100px wide, 10 of them. */
function grid(firstRow = 0, firstCol = 0): Grid {
    return {
        rows: Array.from({length: 30}, (_, i) => ({
            idx: firstRow + i,
            height: 20,
        })),
        columns: Array.from({length: 10}, (_, i) => ({
            idx: firstCol + i,
            width: 100,
        })),
        subOffsetX: 0,
        subOffsetY: 0,
    } as unknown as Grid
}

const range = (
    startRow: number,
    startCol: number,
    endRow = startRow,
    endCol = startCol,
    extra: Partial<TraceRect> = {}
): TraceRect => ({sheetIdx: 0, startRow, startCol, endRow, endCol, ...extra})

describe('traceBox', () => {
    it('draws a range whose top-left has scrolled away, as far as it shows', () => {
        // B2:C40 with the view scrolled to row 10: the box starts at the
        // top of the view, its top side open.
        const b = traceBox(grid(10), range(1, 1, 39, 2))
        expect(b).not.toBeNull()
        expect(b!.r.y).toBe(LeftTop.height)
        expect(b!.r.x).toBe(LeftTop.width + 100)
        expect(b!.sides).toEqual({
            top: false,
            right: true,
            bottom: true,
            left: true,
        })
    })

    it('is null for a range wholly out of view', () => {
        expect(traceBox(grid(), range(100, 1, 120, 2))).toBeNull()
    })

    it('draws a whole column down the view, open at the bottom', () => {
        const b = traceBox(grid(), range(0, 2, 0, 2, {allRows: true}))
        expect(b!.r).toEqual({
            x: LeftTop.width + 200,
            y: LeftTop.height,
            w: 100,
            h: 600,
        })
        expect(b!.sides).toEqual({
            top: true,
            right: true,
            bottom: false,
            left: true,
        })
    })

    it('draws a whole row across the view', () => {
        const b = traceBox(grid(), range(4, 0, 4, 0, {allCols: true}))
        expect(b!.r.y).toBe(LeftTop.height + 80)
        expect(b!.r.w).toBe(1000)
        expect(b!.sides.right).toBe(false)
    })
})

describe('nearestCell', () => {
    it('takes the cell of a range nearest the other end', () => {
        expect(nearestCell(range(1, 1, 3, 1), {row: 9, col: 4})).toEqual({
            row: 3,
            col: 1,
        })
    })

    it('runs straight across from a whole column', () => {
        expect(
            nearestCell(range(0, 0, 0, 0, {allRows: true}), {row: 7, col: 3})
        ).toEqual({row: 7, col: 0})
    })
})

describe('cellCentre', () => {
    it('is the middle of a cell in view', () => {
        expect(cellCentre(grid(), 2, 1)).toEqual({
            x: LeftTop.width + 150,
            y: LeftTop.height + 50,
        })
    })

    it('lies past the edge for a cell out of view, in its direction', () => {
        const g = grid(10)
        const above = cellCentre(g, 2, 1)
        expect(above.y).toBeLessThan(LeftTop.height)
        expect(above.x).toBe(LeftTop.width + 150)
        const below = cellCentre(g, 100, 1)
        expect(below.y).toBeGreaterThan(LeftTop.height + 600)
    })
})

describe('arrow', () => {
    it('keeps a far end in its direction but within reach', () => {
        const a = arrow({x: 0, y: 0}, {x: 0, y: 1e7})
        expect(a.from).toEqual({x: 0, y: 0})
        expect(a.to.x).toBe(0)
        expect(a.to.y).toBeGreaterThan(1000)
        expect(a.to.y).toBeLessThan(1e5)
    })
})

describe('tagBeside', () => {
    const view = {w: 1000, h: 600}
    const tag = {w: 100, h: 22}

    it('sits up and to the left of the point', () => {
        const at = tagBeside({x: 500, y: 300}, view, tag)
        expect(at.flipX).toBe(false)
        expect(at.flipY).toBe(false)
        expect(at.x).toBeLessThan(500)
        expect(at.y).toBeLessThan(300)
    })

    it('flips right and down near the top-left corner', () => {
        const at = tagBeside(
            {x: LeftTop.width + 50, y: LeftTop.height + 10},
            view,
            tag
        )
        expect(at.flipX).toBe(true)
        expect(at.flipY).toBe(true)
        expect(at.x).toBeGreaterThan(LeftTop.width + 50)
    })
})

describe('rangeRef', () => {
    it('writes ranges as a formula would', () => {
        expect(rangeRef(range(0, 0), 'Sheet2')).toBe('Sheet2!A1')
        expect(rangeRef(range(1, 1, 8, 2), 'Sheet2')).toBe('Sheet2!B2:C9')
        expect(rangeRef(range(0, 2, 0, 3, {allRows: true}), 'Q3 data')).toBe(
            "'Q3 data'!C:D"
        )
        expect(rangeRef(range(4, 0, 4, 0, {allCols: true}), undefined)).toBe(
            '5:5'
        )
    })
})

describe('tagRightOf', () => {
    it('sits clear of the range, level with its top', () => {
        const box = {x: LeftTop.width, y: LeftTop.height, w: 100, h: 60}
        const at = tagRightOf(box, {w: 1000, h: 600}, {w: 90, h: 22})
        expect(at.x).toBeGreaterThan(box.x + box.w)
        expect(at.end).toEqual({x: at.x, y: at.y + 11})
    })
})
