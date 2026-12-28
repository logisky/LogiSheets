import {readdirSync, readFileSync} from 'fs'
import {join} from 'path'
import {describe, expect, it} from 'vitest'
import {tokenVars} from './tokens'

const SRC = join(__dirname, '../..')

const stylesheets = readdirSync(SRC, {recursive: true, encoding: 'utf8'})
    .filter((f) => f.endsWith('.scss'))
    // A palette from before the tokens that nothing imports any more.
    .filter((f) => !f.startsWith(join('assets', 'styles')))
    .map((f) => ({name: f, text: readFileSync(join(SRC, f), 'utf8')}))

// Comments may quote a colour or a property; only declarations count.
const code = (text: string) =>
    text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '')

describe('design tokens', () => {
    it('are the only colours in stylesheets', () => {
        const raw = stylesheets.flatMap(({name, text}) =>
            (code(text).match(/#[0-9a-f]{3,8}\b|\b(rgb|hsl)a?\(/gi) ?? []).map(
                (c) => `${name}: ${c}`
            )
        )
        expect(raw).toEqual([])
    })

    it('exist for every --ls-* a stylesheet uses', () => {
        // A misspelt custom property fails silently in the browser.
        const known = new Set(tokenVars().map(([k]) => k))
        const unknown = stylesheets.flatMap(({name, text}) =>
            (code(text).match(/--ls-[a-z0-9-]+/g) ?? [])
                .filter((v) => !known.has(v))
                .map((v) => `${name}: ${v}`)
        )
        expect(unknown).toEqual([])
    })
})
