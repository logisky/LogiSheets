import {describe, expect, it} from 'vitest'
import {fitFrozen, snapToLine} from './panes'

describe('fitFrozen', () => {
    it('keeps every line that fits whole', () => {
        const endOf = (n: number) => n * 20
        expect(fitFrozen(3, 100, endOf)).toBe(3)
        expect(fitFrozen(10, 100, endOf)).toBe(5)
        expect(fitFrozen(10, 99, endOf)).toBe(4)
        expect(fitFrozen(2, 10, endOf)).toBe(0)
    })
})

describe('snapToLine', () => {
    const lines = [0, 20, 40].map((start) => ({start, end: start + 20}))

    it('finds the line that holds the anchor', () => {
        expect(snapToLine(lines, 0)).toBe(0)
        expect(snapToLine(lines, 19)).toBe(0)
        expect(snapToLine(lines, 20)).toBe(1)
    })

    it('forgives rounding at an edge', () => {
        expect(snapToLine(lines, 19.99)).toBe(1)
    })

    it('stops at the last line', () => {
        expect(snapToLine(lines, 500)).toBe(2)
    })
})
