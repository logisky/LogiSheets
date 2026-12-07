import {describe, expect, it} from 'vitest'
import type {SelectedData} from 'logisheets-engine'
import {NO_SELECTION, nextSelection} from './selection-suppression'

/**
 * The cycle selection goes round in the app, without React or an engine:
 *
 *   state ──(engine-canvas: sync when `engine.getSelection() !== state`)──▶
 *   engine.setSelection ──(engine emits selectionChange)──▶
 *   inline editor ──▶ root container: state = nextSelection(state, echo)
 *
 * Every pass that produces a new state object is one more React render plus
 * one more effect; React aborts at its nested-update limit (~50). `settle`
 * runs the cycle and returns how many passes it took to stop changing.
 *
 * `echo` is how the engine hands a selection back: the object itself, or a
 * structural copy (which is what a selection crossing the worker looks like).
 * The guard must hold for both.
 */
function settle(
    start: SelectedData,
    suppressed: boolean,
    echo: (d: SelectedData) => SelectedData
): {passes: number; state: SelectedData} {
    let engineSelection: SelectedData | undefined
    let state = start
    for (let passes = 0; passes < 50; passes++) {
        // engine-canvas's sync effect: runs because `state` changed identity.
        if (engineSelection === state) return {passes, state}
        engineSelection = state
        // The engine echoes what it was given as a selectionChange.
        const next = nextSelection(state, echo(engineSelection), suppressed)
        if (next === state) return {passes: passes + 1, state}
        state = next
    }
    throw new Error('selection never settled: an update loop')
}

const same = (d: SelectedData) => d
const copy = (d: SelectedData) => structuredClone(d)
const cell: SelectedData = {
    source: 'editbar',
    data: {
        ty: 'cellRange',
        d: {startRow: 2, startCol: 3, endRow: 2, endCol: 3},
    },
} as SelectedData

describe('selection suppression', () => {
    it.each([
        ['the same object', same],
        ['a copy', copy],
    ])('settles while suppressed when the engine echoes %s', (_, echo) => {
        const {passes, state} = settle(cell, true, echo)
        expect(state.source).toBe('none')
        expect(passes).toBeLessThanOrEqual(2)
    })

    it('settles when suppression starts from an empty selection', () => {
        // The case that crashed: suppression on, nothing selected, and every
        // echo answered with a FRESH `{source: 'none'}`.
        const {passes} = settle({source: 'none'}, true, copy)
        expect(passes).toBeLessThanOrEqual(1)
    })

    it('keeps the very object when already empty', () => {
        const prev: SelectedData = {source: 'none'}
        expect(nextSelection(prev, {source: 'none'}, true)).toBe(prev)
        expect(nextSelection(prev, cell, true)).toBe(prev)
    })

    it('empties a real selection to the one shared value', () => {
        expect(nextSelection(cell, cell, true)).toBe(NO_SELECTION)
    })

    it('passes selections through untouched when not suppressed', () => {
        expect(nextSelection({source: 'none'}, cell, false)).toBe(cell)
        expect(settle(cell, false, same).state).toBe(cell)
    })
})
