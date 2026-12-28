import {describe, expect, it} from 'vitest'
import type {
    TempPropChange,
    TempBlockChange,
    TempCellChange,
    TempLineChange,
} from 'logisheets-web'
import {
    adjacentChange,
    countBySheet,
    outlineEdges,
    lineMarks,
    reviewPlaces,
    stepMadeChange,
    stepMadePlace,
    placeInView,
    stepOutOfView,
    stepWhere,
    placeOfProp,
    type ViewWindow,
} from './review-model'
import type {TFunction} from 'i18next'
import {propAddr, propSummary} from './prop-text'

/** Writes by `steps`, step k leaving the number 10 + k. */
function writes(...steps: number[]): TempCellChange['writes'] {
    return steps.map((step) => ({
        step,
        value: {type: 'number' as const, value: 10 + step},
    }))
}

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
        writes: [{step: 0, value: {type: 'number', value: 1}}],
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
        const c = change(0, 0, 0, {writes: writes(0, 2), step: 2})
        expect(stepMadeChange(c, 0)).toBe(true)
        expect(stepMadeChange(c, 1)).toBe(false)
        expect(stepMadeChange(c, 2)).toBe(true)
    })

    it('credits a recalculated cell to the step that moved it', () => {
        const c = change(0, 0, 0, {
            kind: 'recalculated',
            writes: [],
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

describe('reviewPlaces', () => {
    const line = (over: Partial<TempLineChange>): TempLineChange => ({
        sheetIdx: 0,
        crossStart: 0,
        crossCount: 0,
        isRow: true,
        kind: 'inserted',
        start: 0,
        count: 1,
        step: 0,
        ...over,
    })

    it('puts line runs among the cells in reading order', () => {
        const a = change(0, 2, 3)
        const b = change(1, 0, 0)
        const rows = line({start: 5, kind: 'removed', step: 1})
        const cols = line({isRow: false, start: 4})
        const places = reviewPlaces([b, a], lineMarks([rows, cols]))
        expect(places.map((p) => p.cell ?? p.line?.parts[0])).toEqual([
            cols, // row 0, column 4
            a,
            rows, // row 5, column 0
            b,
        ])
        expect(places[2]).toMatchObject({sheetIdx: 0, row: 5, col: 0})
    })

    it('names a line run by its own step', () => {
        const [p] = reviewPlaces([], lineMarks([line({step: 2})]))
        expect(stepMadePlace(p, 2)).toBe(true)
        expect(stepMadePlace(p, 0)).toBe(false)
    })
})

describe('lineMarks', () => {
    const removed = (
        start: number,
        originalStart: number,
        count: number,
        step: number
    ): TempLineChange => ({
        sheetIdx: 0,
        crossStart: 0,
        crossCount: 0,
        isRow: true,
        kind: 'removed',
        start,
        count,
        originalStart,
        step,
    })

    it('merges removals that meet at one gap, keeping each step', () => {
        // Rows 5–6 in step 0, row 7 in step 1, row 4 in step 2: one gap.
        const a = removed(4, 4, 1, 2)
        const b = removed(4, 5, 2, 0)
        const c = removed(4, 7, 1, 1)
        const marks = lineMarks([b, c, a])
        expect(marks).toHaveLength(1)
        expect(marks[0]).toMatchObject({kind: 'removed', start: 4, count: 4})
        expect(marks[0].parts).toEqual([a, b, c])
        const [p] = reviewPlaces([], marks)
        expect([0, 1, 2].map((s) => stepMadePlace(p, s))).toEqual([
            true,
            true,
            true,
        ])
    })

    it('keeps gaps apart, and inserted runs apart from gaps', () => {
        const gap1 = removed(4, 4, 1, 0)
        const gap2 = removed(9, 10, 1, 0)
        const ins: TempLineChange = {...gap1, kind: 'inserted', start: 4}
        expect(lineMarks([gap1, gap2, ins])).toHaveLength(3)
    })
})

describe('block line marks', () => {
    const blockGap = (blockId: number | undefined): TempLineChange => ({
        sheetIdx: 0,
        blockId,
        crossStart: 2,
        crossCount: 3,
        isRow: true,
        kind: 'removed',
        start: 6,
        count: 1,
        originalStart: 4,
        step: 0,
    })

    it('keeps a block gap apart from a sheet gap at the same row', () => {
        expect(lineMarks([blockGap(1), blockGap(undefined)])).toHaveLength(2)
    })

    it('visits a block row at the block, not column A', () => {
        const [p] = reviewPlaces([], lineMarks([blockGap(1)]))
        expect(p).toMatchObject({row: 6, col: 2})
    })
})

describe('placeInView / stepOutOfView', () => {
    const w = {sheetIdx: 0, rows: [[0, 20]], cols: [[0, 10]]} as ViewWindow
    const rows = (over: Partial<TempLineChange>): TempLineChange => ({
        sheetIdx: 0,
        crossStart: 0,
        crossCount: 0,
        isRow: true,
        kind: 'inserted',
        start: 5,
        count: 1,
        step: 0,
        ...over,
    })
    const place = (l: TempLineChange) => reviewPlaces([], lineMarks([l]))[0]

    it('sees a sheet row run whatever the columns', () => {
        expect(placeInView(place(rows({})), {...w, cols: [[100, 120]]})).toBe(
            true
        )
    })

    it('needs a block row run to have some of the block across in view', () => {
        const b = rows({blockId: 1, crossStart: 30, crossCount: 4})
        expect(placeInView(place(b), w)).toBe(false)
        expect(placeInView(place(b), {...w, cols: [[32, 40]]})).toBe(true)
    })

    it('counts a gap at the bottom edge as seen', () => {
        const g = rows({kind: 'removed', start: 21, originalStart: 21})
        expect(placeInView(place(g), w)).toBe(false)
        expect(placeInView(place(rows({kind: 'removed', start: 20})), w)).toBe(
            true
        )
    })

    it('flags a step only when it changed something and none is in view', () => {
        const ps = reviewPlaces(
            [change(0, 50, 0), change(0, 2, 2, {step: 1, writes: writes(1)})],
            []
        )
        expect(stepOutOfView(ps, 0, w)).toBe(true)
        expect(stepOutOfView(ps, 1, w)).toBe(false)
        expect(stepOutOfView(ps, 2, w)).toBe(false)
        expect(stepOutOfView(ps, 1, {...w, sheetIdx: 1})).toBe(true)
    })
})

describe('block changes', () => {
    const block = (o: Partial<TempBlockChange>): TempBlockChange => ({
        sheetIdx: 0,
        blockId: 1,
        kind: 'created',
        row: 10,
        col: 2,
        rowCount: 3,
        colCount: 2,
        step: 0,
        heldCount: 0,
        heldSample: [],
        ...o,
    })

    it('are stops at their top-left, made by their step', () => {
        const b = block({step: 2})
        const places = reviewPlaces([change(0, 12, 0)], [], [b])
        expect(places.map((p) => p.block ?? p.cell)).toHaveLength(2)
        expect(places[0].block).toBe(b)
        expect(stepMadePlace(places[0], 2)).toBe(true)
        expect(stepMadePlace(places[0], 1)).toBe(false)
    })

    it('are in view when any of the block shows', () => {
        const [p] = reviewPlaces([], [], [block({})])
        const w = {
            sheetIdx: 0,
            rows: [[12, 40]],
            cols: [[3, 9]],
        } as ViewWindow
        expect(placeInView(p, w)).toBe(true)
        expect(placeInView(p, {...w, rows: [[13, 40]]})).toBe(false)
        expect(placeInView(p, {...w, cols: [[4, 9]]})).toBe(false)
    })

    it('are out of view between frozen rows and the scrolled ones', () => {
        const [p] = reviewPlaces([], [], [block({})])
        const w: ViewWindow = {
            sheetIdx: 0,
            rows: [
                [0, 1],
                [100, 130],
            ],
            cols: [[0, 9]],
        }
        expect(placeInView(p, w)).toBe(false)
    })
})

describe('stepWhere', () => {
    const w = (row: number, col: number, step = 0, by = [step]) =>
        ({
            ...change(0, row, col),
            kind: 'written',
            step,
            writes: writes(...by),
        }) as TempCellChange

    it('lists a few written cells one by one, with what this step wrote', () => {
        const a = w(1, 1)
        const b = w(3, 0, 1, [0, 1])
        const {items, more} = stepWhere(reviewPlaces([a, b], []), 1)
        expect(more).toBe(0)
        // Step 1 wrote b over step 0's write: its before is step 0's value.
        expect(
            items.map((i) => i.kind === 'cell' && [i.change, i.before, i.after])
        ).toEqual([
            [
                b,
                {value: {type: 'number', value: 10}},
                {value: {type: 'number', value: 11}},
            ],
        ])
    })

    it('merges many written cells into groups of touching cells', () => {
        const cells = [w(0, 0), w(0, 1), w(1, 1), w(5, 5)]
        const {items} = stepWhere(reviewPlaces(cells, []), 0)
        expect(items[0]).toMatchObject({
            kind: 'range',
            rows: [0, 1],
            cols: [0, 1],
            count: 3,
        })
        // A cell on its own still shows what it was set to.
        expect(items[1]).toMatchObject({kind: 'cell', change: cells[3]})
    })

    it('includes lines and blocks, skips recalculated cells, and caps the list', () => {
        const rows: TempLineChange = {
            sheetIdx: 0,
            crossStart: 0,
            crossCount: 0,
            isRow: true,
            kind: 'removed',
            start: 5,
            count: 1,
            originalStart: 5,
            step: 0,
        }
        const recalc = {...change(0, 9, 9), kind: 'recalculated', step: 0}
        const cells = [w(0, 0), w(2, 2), w(4, 4)]
        const {items, more} = stepWhere(
            reviewPlaces(
                [...cells, recalc as TempCellChange],
                lineMarks([rows])
            ),
            0,
            3
        )
        expect(items.map((i) => i.kind)).toEqual(['cell', 'cell', 'cell'])
        expect(more).toBe(1)
    })

    it('lists sheet, merge and block-setting changes, deleted sheets first', () => {
        const prop = (more: Partial<TempPropChange>) =>
            ({
                kind: 'merged',
                sheetIdx: 0,
                steps: [0],
                row: 0,
                col: 0,
                rowCount: 1,
                colCount: 1,
                fromFields: [],
                toFields: [],
                ...more,
            }) as TempPropChange
        const merge = prop({row: 4, col: 1, rowCount: 2, colCount: 2})
        const gone = prop({kind: 'sheetDeleted', sheetIdx: undefined})
        const other = prop({kind: 'rowHeight', row: 9, steps: [1]})
        const places = reviewPlaces([], [], [], [merge, gone, other])
        // The deleted sheet has no place to visit.
        expect(places.map((p) => p.prop)).toEqual([merge, other])
        const {items} = stepWhere(places, 0, 4, [gone])
        expect(items.map((i) => i.kind)).toEqual(['gone', 'prop'])
        expect(items[1]).toMatchObject({
            place: {sheetIdx: 0, row: 4, col: 1},
            prop: merge,
        })
    })
})

describe('hidden and shown lines', () => {
    const vis = (more: Partial<TempPropChange>) =>
        ({
            kind: 'rowsHidden',
            sheetIdx: 0,
            steps: [0],
            row: 0,
            col: 0,
            rowCount: 0,
            colCount: 0,
            fromFields: [],
            toFields: [],
            ...more,
        }) as TempPropChange

    it('visits a hidden run at the line after it, a shown one where it is', () => {
        expect(placeOfProp(vis({row: 2, rowCount: 3}))).toEqual({
            sheetIdx: 0,
            row: 5,
            col: 0,
        })
        expect(
            placeOfProp(vis({kind: 'colsHidden', col: 1, colCount: 2}))
        ).toEqual({sheetIdx: 0, row: 0, col: 3})
        expect(
            placeOfProp(vis({kind: 'rowsShown', row: 7, rowCount: 1}))
        ).toEqual({sheetIdx: 0, row: 7, col: 0})
    })

    it('names a run the way the headers do', () => {
        expect(propAddr(vis({row: 2, rowCount: 3}))).toBe('3:5')
        expect(propAddr(vis({row: 2, rowCount: 1}))).toBe('3')
        expect(propAddr(vis({kind: 'colsShown', col: 1, colCount: 3}))).toBe(
            'B:D'
        )
    })
})

describe('defined names', () => {
    // The key and its values, so the test reads without a locale.
    const t = ((k: string, o?: Record<string, unknown>) =>
        o ? `${k}(${Object.values(o).join(',')})` : k) as unknown as TFunction
    const name = (more: Partial<TempPropChange>) =>
        ({
            kind: 'nameChanged',
            sheetIdx: 0,
            steps: [0],
            row: 1,
            col: 1,
            rowCount: 1,
            colCount: 1,
            fromFields: [],
            toFields: [],
            ...more,
        }) as TempPropChange

    it('says what changed: the spelling, the definition, or both', () => {
        const both = name({
            fromText: 'Sales',
            toText: 'Revenue',
            fromFormula: 'Sheet1!B2:B9',
            toFormula: 'Sheet1!B2:B20',
        })
        expect(propAddr(both)).toBe('Revenue')
        expect(propSummary(both, t)).toBe(
            'ui.tempMode.prop.nameRenamed(Sales) · Sheet1!B2:B9 → Sheet1!B2:B20'
        )
        const moved = name({
            fromText: 'Sales',
            toText: 'Sales',
            fromFormula: 'Sheet1!B2:B9',
            toFormula: 'Sheet1!B2:B20',
        })
        expect(propSummary(moved, t)).toBe('Sheet1!B2:B9 → Sheet1!B2:B20')
    })

    it('names a deleted one by what it was', () => {
        const gone = name({
            kind: 'nameDeleted',
            fromText: 'Old',
            fromFormula: 'Sheet1!C1',
        })
        expect(propAddr(gone)).toBe('Old')
        expect(propSummary(gone, t)).toBe(
            'ui.tempMode.prop.nameDeletedWas(Sheet1!C1)'
        )
    })

    it('lists a name with no place first, unclickable', () => {
        const constant = name({
            kind: 'nameCreated',
            sheetIdx: undefined,
            toText: 'TaxRate',
            toFormula: '0.08',
        })
        const {items} = stepWhere([], 0, 4, [constant])
        expect(items.map((i) => i.kind)).toEqual(['gone'])
    })
})
