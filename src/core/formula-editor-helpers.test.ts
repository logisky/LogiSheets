import {describe, expect, it} from 'vitest'
// packages/formula-editor has no test runner of its own; its pure helpers are
// covered from here.
import {
    expandSignatureParams,
    refColorIndices,
} from '../../packages/formula-editor/src/lib/utils'
import type {FormulaArg} from '../../packages/formula-editor/src/lib/types'

const args = (...names: string[]): FormulaArg[] =>
    names.map((n) => {
        const repeated = n.endsWith('*')
        return {
            argName: repeated ? n.slice(0, -1) : n,
            description: '',
            startRepeated: repeated || undefined,
        }
    })

describe('expandSignatureParams', () => {
    it('numbers a repeating pair per round (IFS)', () => {
        const ifs = args('logical_test*', 'value_if_true')
        expect(expandSignatureParams(ifs, 0).params).toEqual([
            'logical_test1',
            'value_if_true1',
            'logical_test2',
            'value_if_true2',
            '...',
        ])
        // Cursor in the 3rd round's value: the list grows to reach it.
        const {params, argDefs} = expandSignatureParams(ifs, 5)
        expect(params[5]).toBe('value_if_true3')
        expect(argDefs[5]).toBe(1)
    })

    it('keeps the fixed args before the group (SUMIFS)', () => {
        const sumifs = args('sum_range', 'criteria_range*', 'criteria')
        expect(expandSignatureParams(sumifs, 0).params).toEqual([
            'sum_range',
            'criteria_range1',
            'criteria1',
            'criteria_range2',
            'criteria2',
            '...',
        ])
    })

    it('numbers a single repeating arg (SUM)', () => {
        expect(expandSignatureParams(args('number*'), 0).params).toEqual([
            'number1',
            'number2',
            '...',
        ])
    })

    it('leaves a fixed signature as is', () => {
        const {params, argDefs} = expandSignatureParams(
            args('text', 'num_chars'),
            4
        )
        expect(params).toEqual(['text', 'num_chars'])
        expect(argDefs[4]).toBeUndefined()
    })
})

describe('refColorIndices', () => {
    const ref = (row1: number, col1: number, extra = {}) => ({
        row1,
        col1,
        ...extra,
    })

    it('gives the same ref the same color wherever it appears', () => {
        // =A1+B1*A1
        expect(
            refColorIndices([ref(0, 0), ref(0, 1), ref(0, 0)], 'Sheet1')
        ).toEqual([0, 1, 0])
    })

    it('treats A1 and A1:A1 alike, and range corners in any order', () => {
        expect(
            refColorIndices(
                [
                    ref(0, 0),
                    ref(0, 0, {row2: 0, col2: 0}),
                    ref(1, 1, {row2: 0, col2: 0}),
                    ref(0, 0, {row2: 1, col2: 1}),
                ],
                'Sheet1'
            )
        ).toEqual([0, 0, 1, 1])
    })

    it('leaves other-sheet refs uncolored without using up a color', () => {
        expect(
            refColorIndices(
                [ref(0, 0, {sheet1: 'Sheet2'}), ref(0, 0), ref(1, 0)],
                'Sheet1'
            )
        ).toEqual([undefined, 0, 1])
    })
})
