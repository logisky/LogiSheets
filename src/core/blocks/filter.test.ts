import {describe, expect, it} from 'vitest'
import {
    ALL_TICKED,
    NONE_TICKED,
    conditionsOf,
    filterValueOf,
    isTicked,
    onlyValue,
    operandProblem,
    tick,
    ticksOf,
    withFieldConditions,
    withoutValue,
} from './filter'

const c = (field: string, op: string, ...values: string[]) =>
    ({field, op, values}) as never

describe('ticks', () => {
    it('unticking a few says which to leave out', () => {
        const t = tick(ALL_TICKED, ['EU', ''], false)
        expect(isTicked(t, 'eu')).toBe(false)
        expect(isTicked(t, 'not on the list')).toBe(true)
        expect(conditionsOf(t)).toEqual([{op: 'notIn', values: ['EU', '']}])
        expect(conditionsOf(tick(t, ['EU', ''], true))).toEqual([])
    })

    it('ticking from none says which to show', () => {
        const t = tick(NONE_TICKED, ['EU'], true)
        expect(conditionsOf(t)).toEqual([{op: 'in', values: ['EU']}])
    })

    it('reads a condition back, and only one it can show', () => {
        expect(isTicked(ticksOf([c('n', 'in', '12.50')])!, '12.5')).toBe(true)
        expect(ticksOf([])).toEqual(ALL_TICKED)
        expect(ticksOf([c('n', 'gt', '1')])).toBeNull()
        expect(ticksOf([c('n', 'in', '1'), c('n', 'in', '2')])).toBeNull()
    })
})

describe('right-click', () => {
    const set = [c('region', 'in', 'EU', 'US'), c('diff', 'absGt', '0')]

    it('keeps the other fields', () => {
        expect(onlyValue(set, 'region', 'EU')).toEqual([
            c('diff', 'absGt', '0'),
            c('region', 'in', 'EU'),
        ])
        expect(withFieldConditions(set, 'region', [])).toEqual([
            c('diff', 'absGt', '0'),
        ])
    })

    it('leaves a value out of whatever is there', () => {
        const own = (v: ReturnType<typeof withoutValue>, f: string) =>
            v.filter((x) => x.field === f)
        expect(own(withoutValue(set, 'region', 'US'), 'region')).toEqual([
            c('region', 'in', 'EU'),
        ])
        expect(own(withoutValue(set, 'diff', '7'), 'diff')).toEqual([
            c('diff', 'absGt', '0'),
            c('diff', 'notIn', '7'),
        ])
        // The last value shown: an empty list would mean "no condition".
        const one = [c('region', 'in', 'EU')]
        expect(withoutValue(one, 'region', 'EU')).toEqual([
            c('region', 'in', 'EU'),
            c('region', 'notIn', 'EU'),
        ])
    })

    it('spells a cell as the engine does', () => {
        expect(filterValueOf({type: 'number', value: 1.5})).toBe('1.5')
        expect(filterValueOf({type: 'bool', value: true})).toBe('TRUE')
        expect(filterValueOf({type: 'error', value: '#N/A'})).toBe('#N/A')
        expect(filterValueOf('empty')).toBe('')
    })
})

it('says what is wrong with a typed condition', () => {
    const problem = (op: string, ...values: string[]) =>
        operandProblem({op, values} as never)
    expect(problem('gt', '')).toBe('empty')
    expect(problem('between', '1')).toBe('empty')
    expect(problem('gt', 'abc')).toBe('notNumeric')
    expect(problem('gte', '2024-01-05')).toBeNull()
    expect(problem('contains', 'abc')).toBeNull()
    expect(problem('isBlank')).toBeNull()
})
