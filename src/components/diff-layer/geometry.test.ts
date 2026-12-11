import {describe, expect, it} from 'vitest'
import type {Grid} from 'logisheets-engine'
import type {TempBlockChange, TempCellChange} from 'logisheets-web'
import {lineMarks} from '@/components/temp-mode/review-model'
import {areaBox, hitTest, LeftTop} from './geometry'

/** Rows 0–29, 20px tall; columns 0–9, 100px wide; nothing scrolled. */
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

/** The layer point at the middle of a cell. */
const mid = (row: number, col: number) => ({
    x: LeftTop.width + col * 100 + 50,
    y: LeftTop.height + row * 20 + 10,
})

const host = {w: 1200, h: 800}

const cell = (row: number, col: number): TempCellChange =>
    ({
        sheetIdx: 0,
        row,
        col,
        kind: 'written',
        step: 0,
        writes: [{step: 0, value: 'empty'}],
    }) as unknown as TempCellChange

const block = (o: Partial<TempBlockChange> = {}): TempBlockChange => ({
    sheetIdx: 0,
    blockId: 1,
    kind: 'created',
    row: 4,
    col: 2,
    rowCount: 3,
    colCount: 2,
    step: 0,
    heldCount: 0,
    heldSample: [],
    ...o,
})

const none = {changes: [], lines: [], blocks: []}

describe('hitTest', () => {
    it('finds a changed cell under the point', () => {
        const c = cell(3, 1)
        const {x, y} = mid(3, 1)
        expect(
            hitTest(grid(), x, y, host, {...none, changes: [c]})?.change
        ).toBe(c)
        const o = mid(3, 2)
        expect(
            hitTest(grid(), o.x, o.y, host, {...none, changes: [c]})
        ).toBeNull()
    })

    it('puts a seam over the cell beneath it', () => {
        const c = cell(5, 0)
        const [seam] = lineMarks([
            {
                sheetIdx: 0,
                isRow: true,
                kind: 'removed',
                start: 5,
                count: 1,
                originalStart: 5,
                crossStart: 0,
                crossCount: 0,
                step: 1,
            },
        ])
        const y = LeftTop.height + 5 * 20 + 1
        const hit = hitTest(grid(), mid(5, 0).x, y, host, {
            changes: [c],
            lines: [seam],
            blocks: [],
        })
        expect(hit?.line).toBe(seam)
    })

    it('hits a block on its outline, not inside it', () => {
        const b = block()
        const top = LeftTop.height + 4 * 20
        const x = LeftTop.width + 2 * 100 + 50
        expect(
            hitTest(grid(), x, top + 1, host, {...none, blocks: [b]})?.block
        ).toBe(b)
        const inside = mid(5, 2)
        expect(
            hitTest(grid(), inside.x, inside.y, host, {...none, blocks: [b]})
        ).toBeNull()
    })

    it("hits a moved block's old outline", () => {
        const b = block({kind: 'moved', fromRow: 20, fromCol: 0})
        const left = LeftTop.width
        const y = LeftTop.height + 21 * 20
        expect(
            hitTest(grid(), left + 1, y, host, {...none, blocks: [b]})?.block
        ).toBe(b)
    })

    it('prefers a changed cell on the outline to the block', () => {
        const b = block()
        const c = cell(4, 2)
        const top = LeftTop.height + 4 * 20
        const x = LeftTop.width + 2 * 100 + 50
        const hit = hitTest(grid(), x, top + 1, host, {
            changes: [c],
            lines: [],
            blocks: [b],
        })
        expect(hit?.change).toBe(c)
    })
})

describe('areaBox', () => {
    it('clips to the view and drops the sides scrolled away', () => {
        const box = areaBox(grid(5, 0), {
            row: 4,
            col: 2,
            rowCount: 3,
            colCount: 2,
        })
        expect(box?.sides).toEqual({
            top: false,
            right: true,
            bottom: true,
            left: true,
        })
        expect(
            areaBox(grid(10, 0), {row: 4, col: 2, rowCount: 3, colCount: 2})
        ).toBeNull()
    })
})
