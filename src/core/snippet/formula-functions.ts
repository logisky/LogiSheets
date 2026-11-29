import i18n from '@/core/i18n/i18n'
import type {FormulaFunction} from 'logisheets-formula-editor'
import {getAllFormulas} from './formulas'

/**
 * The formula function list for the editor's autocomplete + signature help,
 * with the i18n description KEYS from funcs.json (e.g.
 * "functions.second.description") resolved to the current locale's text, and
 * each argument's name shown in it: `functions.args.<argName>`, one key per
 * distinct name shared by every function that uses it, so the Chinese UI
 * shows IFS's `logical_test1, value_if_true1, …` in Chinese. The signature
 * help appends the round number to a repeating name itself, so keys hold
 * the bare name.
 *
 * The base list passed around by the formula editor stores raw keys (it has no
 * i18n); resolving them is an app concern, done here once per language.
 */
let cache: {lang: string; list: FormulaFunction[]} | null = null

const resolve = (key: string): string => (key ? String(i18n.t(key)) : '')

const argLabel = (argName: string): string =>
    String(i18n.t(`functions.args.${argName}`, {defaultValue: argName}))

export function getFormulaFunctions(): FormulaFunction[] {
    if (cache && cache.lang === i18n.language) return cache.list
    const list = getAllFormulas().map((f) => ({
        name: f.name,
        description: resolve(f.description),
        args: f.args.map((a) => ({
            argName: argLabel(a.argName),
            description: resolve(a.description),
            startRepeated: a.startRepeated,
        })),
        argCount: f.argCount,
    }))
    cache = {lang: i18n.language, list}
    return list
}
