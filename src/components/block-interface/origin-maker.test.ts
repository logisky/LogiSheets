import {describe, expect, it} from 'vitest'
import {makerOf} from './origin-maker'

const of = (author?: string, owner = '') =>
    makerOf(author === undefined ? undefined : {author}, owner, 'watson')

describe('makerOf', () => {
    it('reads the signature', () => {
        expect(of('user')).toEqual({recorded: true, kind: 'user'})
        expect(of('ai')).toEqual({recorded: true, kind: 'ai'})
        expect(of('ai:Claude')).toEqual({
            recorded: true,
            kind: 'ai',
            name: 'Claude',
        })
        expect(of('craft:sql-query', 'other')).toEqual({
            recorded: true,
            kind: 'craft',
            id: 'sql-query',
        })
    })

    it('falls back to the owner an older file saved, and says so', () => {
        expect(of(undefined, 'watson')).toEqual({recorded: false, kind: 'ai'})
        expect(of(undefined, 'sudoku')).toEqual({
            recorded: false,
            kind: 'craft',
            id: 'sudoku',
        })
    })

    it('never guesses that it was the user', () => {
        expect(of()).toEqual({recorded: false, kind: 'unknown'})
        expect(makerOf({}, '', 'watson').kind).toBe('unknown')
    })
})
