import {describe, expect, it} from 'vitest'
import {splitLines, wrapText} from './text_lines'

describe('splitLines', () => {
    it('treats CRLF, CR and LF alike', () => {
        expect(splitLines('a\r\nb\rc\nd')).toEqual(['a', 'b', 'c', 'd'])
    })
    it('leaves no carriage return behind', () => {
        expect(splitLines('x\r\ny').some((l) => l.includes('\r'))).toBe(false)
    })
    it('keeps empty lines', () => {
        expect(splitLines('a\r\n\r\nb')).toEqual(['a', '', 'b'])
        expect(splitLines('')).toEqual([''])
    })
})

describe('wrapText', () => {
    const len = (s: string) => s.length
    const wrap = (t: string, w: number) => wrapText(t, w, len)

    it('wraps on spaces and breaks long words by characters', () => {
        expect(wrap('aaa bbb ccc', 7)).toEqual(['aaa bbb', 'ccc'])
        expect(wrap('abcdefgh', 3)).toEqual(['abc', 'def', 'gh'])
    })
    it('lets trailing spaces hang instead of adding a blank line', () => {
        expect(wrap('abcde   ', 5)).toEqual(['abcde'])
        expect(wrap('ab cd  ', 5)).toEqual(['ab cd'])
        expect(wrap('abc\r\n  ', 5)).toEqual(['abc', ''])
    })
    it('does not start a wrapped line with the separating spaces', () => {
        expect(wrap('abcd    efg', 5)).toEqual(['abcd', 'efg'])
    })
    it('keeps leading spaces and inner runs that fit', () => {
        expect(wrap('  ab', 5)).toEqual(['  ab'])
        expect(wrap('a  b', 5)).toEqual(['a  b'])
    })
    it('keeps manual and empty lines', () => {
        expect(wrap('a\n\nb', 5)).toEqual(['a', '', 'b'])
        expect(wrap('   ', 5)).toEqual([''])
    })
})
