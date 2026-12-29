import {describe, expect, it} from 'vitest'
import type {Grid} from '$types/index'
import {
    findVisibleRowIdxRange,
    getReferenceHighlightRects,
    gridHiddenGaps,
    hiddenLineBoundaries,
    hiddenLineGaps,
    isCellInGridWindow,
    visibleRuns,
    xForColEnd,
    xForColStart,
    xForColStartUnclamped,
    yForRowEnd,
    yForRowStart,
    yForRowStartUnclamped,
} from './utils'

/**
 * A laid-out window of rows 10..14 and columns 5..8, all 20px × 100px, scrolled
 * so the first of each is partly off the top/left. Only these rows and columns
 * have sizes; anything else is what the unclamped helpers have to estimate.
 */
function grid(over: Partial<Grid> = {}): Grid {
    return {
        rows: Array.from({length: 5}, (_, i) => ({idx: 10 + i, height: 20})),
        columns: Array.from({length: 4}, (_, i) => ({idx: 5 + i, width: 100})),
        subOffsetX: 30,
        subOffsetY: 5,
        ...over,
    } as unknown as Grid
}

describe('yForRowStartUnclamped', () => {
    it('agrees with the clamped helper inside the window', () => {
        const g = grid()
        for (const row of [10, 11, 14]) {
            expect(yForRowStartUnclamped(row, g)).toBe(yForRowStart(row, g))
        }
    })

    it('extrapolates above the window instead of pinning to the edge', () => {
        const g = grid()
        // Row 10's top edge is -5 (it is scrolled 5px off). Row 9 is one row
        // higher, row 5 is five rows higher.
        expect(yForRowStartUnclamped(10, g)).toBe(-5)
        expect(yForRowStartUnclamped(9, g)).toBe(-25)
        expect(yForRowStartUnclamped(5, g)).toBe(-105)
    })

    it('extrapolates below the window', () => {
        const g = grid()
        // Rows 10..14 occupy -5..95, so row 15 starts at 95.
        expect(yForRowStartUnclamped(15, g)).toBe(95)
        expect(yForRowStartUnclamped(18, g)).toBe(155)
    })

    it('keeps a distance that the clamped helper would collapse', () => {
        const g = grid()
        // The anchors of something spanning rows 2..6, entirely above the
        // window: clamped, both edges land on the window edge and it has no
        // height at all.
        expect(yForRowStart(6, g) - yForRowStart(2, g)).toBe(0)
        expect(yForRowStartUnclamped(6, g) - yForRowStartUnclamped(2, g)).toBe(
            80
        )
    })

    it('uses the size of the row nearest the edge it passes', () => {
        // A tall first row and a short last one: each side extrapolates with
        // its own neighbour rather than one global guess.
        const g = grid({
            rows: [
                {idx: 10, height: 50},
                {idx: 11, height: 20},
                {idx: 12, height: 8},
            ],
        } as Partial<Grid>)
        expect(yForRowStartUnclamped(9, g)).toBe(-5 - 50)
        // Rows 10..12 occupy -5..73, so row 13 starts at 73 and 14 is 8 later.
        expect(yForRowStartUnclamped(13, g)).toBe(73)
        expect(yForRowStartUnclamped(14, g)).toBe(81)
    })

    it('returns 0 when the grid has no rows laid out yet', () => {
        expect(
            yForRowStartUnclamped(3, grid({rows: []} as Partial<Grid>))
        ).toBe(0)
    })
})

describe('xForColStartUnclamped', () => {
    it('agrees with the clamped helper inside the window', () => {
        const g = grid()
        for (const col of [5, 6, 8]) {
            expect(xForColStartUnclamped(col, g)).toBe(xForColStart(col, g))
        }
    })

    it('extrapolates on both sides', () => {
        const g = grid()
        expect(xForColStartUnclamped(5, g)).toBe(-30)
        expect(xForColStartUnclamped(4, g)).toBe(-130)
        expect(xForColStartUnclamped(2, g)).toBe(-330)
        // Columns 5..8 occupy -30..370, so column 9 starts at 370.
        expect(xForColStartUnclamped(9, g)).toBe(370)
        expect(xForColStartUnclamped(11, g)).toBe(570)
    })

    it('returns 0 when the grid has no columns laid out yet', () => {
        expect(
            xForColStartUnclamped(3, grid({columns: []} as Partial<Grid>))
        ).toBe(0)
    })
})

describe('hiddenLineBoundaries', () => {
    const lines = (...idx: number[]) => idx.map((i) => ({idx: i, size: 20}))

    it('marks a gap in the indexes at the boundary between the two lines', () => {
        // Lines 3..4 hidden: the marker sits at the bottom of line 2.
        expect(hiddenLineBoundaries(lines(0, 1, 2, 5, 6), 0, 0)).toEqual([60])
    })

    it('offsets by the partly-scrolled first line', () => {
        expect(hiddenLineBoundaries(lines(10, 11, 13), 205, 5)).toEqual([35])
    })

    it('marks lines hidden before the first when the view is at the top', () => {
        expect(hiddenLineBoundaries(lines(2, 3, 4), 0, 0)).toEqual([0])
    })

    it('does not guess when the first line is only scrolled away', () => {
        expect(hiddenLineBoundaries(lines(10, 11, 12), 200, 0)).toEqual([])
    })

    it('is empty with no hidden lines', () => {
        expect(hiddenLineBoundaries(lines(0, 1, 2), 0, 0)).toEqual([])
        expect(hiddenLineBoundaries([], 0, 0)).toEqual([])
    })
})

describe('getReferenceHighlightRects', () => {
    // Window: rows 10..14, columns 5..8 (F..I), 20px x 100px each.
    const view = {rows: [10, 14], cols: [5, 8]}
    const rects = (refs: object[]) =>
        getReferenceHighlightRects(refs, grid(), 'Sheet1')
    const height = (view.rows[1] - view.rows[0] + 1) * 20
    const width = (view.cols[1] - view.cols[0] + 1) * 100

    it('runs a whole column down the view', () => {
        // E:E is left of the window; G:G (col 6) is in it.
        expect(rects([{col1: 4, col2: 4}])).toEqual([])
        const [r] = rects([{col1: 6, col2: 6}])
        expect(r.width).toBe(100)
        expect(r.height).toBe(height)
    })

    it('runs a whole row across the view', () => {
        const [r] = rects([{row1: 11, row2: 12}])
        expect(r.height).toBe(40)
        expect(r.width).toBe(width)
    })

    it('draws nothing for a ref wholly out of view, but keeps its colour', () => {
        // A1 is above and left of the window: no rect, rather than one on
        // the edge cell it would be clamped to. G12 is still the second ref.
        const out = rects([
            {row1: 0, col1: 0},
            {row1: 11, col1: 6},
        ])
        expect(out).toHaveLength(1)
        expect(out[0].colorIndex).toBe(1)
    })

    it('cuts a range partly in view to the window', () => {
        const [r] = rects([{row1: 0, col1: 6, row2: 11, col2: 6}])
        expect(r.height).toBe(40)
    })
})

it('offers no unhide handle for the rows a block filter hides', () => {
    const rows = [0, 3, 6, 9].map((idx) => ({idx, height: 20}))
    const block = (filter?: object) =>
        ({
            rows,
            columns: [],
            anchorX: 0,
            anchorY: 0,
            subOffsetX: 0,
            subOffsetY: 0,
            blockInfos: [{info: {rowStart: 2, rowCnt: 5, filter}}],
        }) as unknown as Parameters<typeof gridHiddenGaps>[0]
    const runs = (g: ReturnType<typeof block>) =>
        gridHiddenGaps(g, 'row').map((r) => [r.from, r.to])
    expect(runs(block())).toEqual([
        [1, 2],
        [4, 5],
        [7, 8],
    ])
    // Only the run wholly inside: the others hold rows hidden by hand.
    expect(runs(block({shown: 1}))).toEqual([
        [1, 2],
        [7, 8],
    ])
})

describe('hiddenLineGaps', () => {
    const lines = (...idx: number[]) => idx.map((i) => ({idx: i, size: 20}))

    it('names the hidden run between two laid-out lines', () => {
        // F, G, J, K laid out (scrolled, so nothing before F is implied):
        // H and I are hidden, and the handle shows exactly 7..8.
        expect(hiddenLineGaps(lines(5, 6, 9, 10), 500, 0)).toEqual([
            {pos: 40, from: 7, to: 8},
        ])
    })

    it('names every run, each at its own boundary', () => {
        expect(hiddenLineGaps(lines(0, 3, 4, 8), 0, 0)).toEqual([
            {pos: 20, from: 1, to: 2},
            {pos: 60, from: 5, to: 7},
        ])
    })

    it('runs from line 0 when lines before the first are hidden', () => {
        expect(hiddenLineGaps(lines(2, 3), 0, 0)).toEqual([
            {pos: 0, from: 0, to: 1},
        ])
    })
})

/** Rows 0–1 and column 0 frozen; scrolled to row 100 and column 20. */
function frozen(): Grid {
    return {
        rows: [0, 1, 100, 101, 102].map((idx) => ({idx, height: 20})),
        columns: [0, 20, 21].map((idx) => ({idx, width: 100})),
        anchorX: 2000,
        anchorY: 2000,
        subOffsetX: 0,
        subOffsetY: 0,
        freeze: {
            rowCount: 2,
            colCount: 1,
            width: 100,
            height: 40,
            startX: 0,
            startY: 0,
            minAnchorX: 100,
            minAnchorY: 40,
        },
    } as unknown as Grid
}

describe('a grid with frozen lines', () => {
    it('places the scrolled lines right after the frozen ones', () => {
        const g = frozen()
        expect(yForRowStart(1, g)).toBe(20)
        expect(yForRowStart(100, g)).toBe(40)
        expect(yForRowEnd(100, g)).toBe(60)
        expect(xForColStart(20, g)).toBe(100)
    })

    it('ends a line that is scrolled past at the split', () => {
        expect(yForRowEnd(50, frozen())).toBe(40)
        expect(xForColEnd(5, frozen())).toBe(100)
    })

    it('has nothing between the frozen lines and the scrolled ones', () => {
        const g = frozen()
        expect(isCellInGridWindow(g, 1, 0)).toBe(true)
        expect(isCellInGridWindow(g, 101, 21)).toBe(true)
        expect(isCellInGridWindow(g, 50, 0)).toBe(false)
        expect(isCellInGridWindow(g, 101, 5)).toBe(false)
        expect(visibleRuns(g.rows, 2)).toEqual([
            [0, 1],
            [100, 102],
        ])
    })

    it('does not take the lines scrolled past for hidden ones', () => {
        expect(gridHiddenGaps(frozen(), 'row')).toEqual([])
        expect(gridHiddenGaps(frozen(), 'col')).toEqual([])
    })

    it('counts only the scrolling rows as the visible range', () => {
        expect(findVisibleRowIdxRange(2000, 85, frozen())).toEqual([2, 3])
    })

    it('draws no highlight for a reference that is scrolled past', () => {
        const ref = (row1: number, row2: number) =>
            ({row1, row2, col1: 0, col2: 0}) as never
        expect(
            getReferenceHighlightRects([ref(50, 60)], frozen(), 'Sheet1')
        ).toEqual([])
    })
})
