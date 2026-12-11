/**
 * How a sheet, merge, size or block-setting change reads on screen: where it
 * is, and a one-line summary. Shared by the step list, the grid tags and the
 * hover card so the same change reads the same everywhere.
 */

import type {TFunction} from 'i18next'
import type {TempPropChange} from 'logisheets-web'
import {toA1notation} from 'logisheets-engine'
import {areaName} from '@/components/diff-layer/geometry'
import {fieldDiff, type FieldDiff} from './prop-diff'

/** The changes that are a sheet's, not a place on one. */
export function isSheetProp(p: TempPropChange): boolean {
    return (
        p.kind === 'sheetCreated' ||
        p.kind === 'sheetDeleted' ||
        p.kind === 'sheetRenamed'
    )
}

/** The changes that are a block's settings, tagged on the block. */
export function isBlockProp(p: TempPropChange): boolean {
    return (
        p.kind === 'blockFields' ||
        p.kind === 'blockDescription' ||
        p.kind === 'blockPermissions'
    )
}

/** A defined name created, changed or deleted. */
export function isNameProp(p: TempPropChange): boolean {
    return (
        p.kind === 'nameCreated' ||
        p.kind === 'nameDeleted' ||
        p.kind === 'nameChanged'
    )
}

/** Rows or columns hidden, or shown again. */
export function isVisibilityProp(p: TempPropChange): boolean {
    return (
        p.kind === 'rowsHidden' ||
        p.kind === 'rowsShown' ||
        p.kind === 'colsHidden' ||
        p.kind === 'colsShown'
    )
}

/** Whether a visibility change is about rows (else columns). */
export function isRowVisibility(p: TempPropChange): boolean {
    return p.kind === 'rowsHidden' || p.kind === 'rowsShown'
}

/** A run of lines the way the headers name it: `3`, `3:5`, `B`, `B:D`. */
function linesName(first: string, last: string): string {
    return first === last ? first : `${first}:${last}`
}

/** Where it is: a sheet's name, a row number, a column letter, an area. */
export function propAddr(p: TempPropChange): string {
    switch (p.kind) {
        case 'sheetCreated':
        case 'sheetRenamed':
            return p.toText ?? ''
        case 'sheetDeleted':
            return p.fromText ?? ''
        case 'nameCreated':
        case 'nameChanged':
            return p.toText ?? ''
        case 'nameDeleted':
            return p.fromText ?? ''
        case 'rowHeight':
            return String(p.row + 1)
        case 'colWidth':
            return toA1notation(p.col)
        case 'rowsHidden':
        case 'rowsShown':
            return linesName(String(p.row + 1), String(p.row + p.rowCount))
        case 'colsHidden':
        case 'colsShown':
            return linesName(
                toA1notation(p.col),
                toA1notation(p.col + p.colCount - 1)
            )
        default:
            return areaName(p)
    }
}

/** A row height or column width as shown; none set reads as the default. */
export function sizeText(v: number | undefined | null, t: TFunction): string {
    if (v === undefined || v === null)
        return String(t('ui.tempMode.prop.sizeDefault'))
    return String(Number(v.toFixed(1)))
}

/** One field change, short: `+qty`, `−v`, `v→qty`, `qty*`. */
export function fieldShort(d: FieldDiff): string {
    if (d.kind === 'added') return `+${d.name}`
    if (d.kind === 'removed') return `−${d.name}`
    if (d.from !== undefined) return `${d.from}→${d.name}`
    return `${d.name}*`
}

/**
 * One block's settings changes, short enough for a tag on its edge:
 * "Changed: fields (v→qty), description".
 */
export function settingsText(
    props: readonly TempPropChange[],
    t: TFunction
): string {
    const what = props.map((p) => {
        const word = String(t(`ui.tempMode.prop.tag.${p.kind}`))
        if (p.kind !== 'blockFields') return word
        const diffs = fieldDiff(p.fromFields, p.toFields)
        const shown = diffs.slice(0, 2).map(fieldShort).join(', ')
        return shown
            ? `${word} (${shown}${diffs.length > 2 ? ', …' : ''})`
            : word
    })
    return String(
        t('ui.tempMode.prop.tag.changed', {
            what: what.join(String(t('ui.tempMode.prop.tag.sep'))),
        })
    )
}

/** What changed, in a line. */
export function propSummary(p: TempPropChange, t: TFunction): string {
    const key = `ui.tempMode.prop.${p.kind}`
    switch (p.kind) {
        case 'sheetRenamed':
            return String(t(key, {from: p.fromText ?? ''}))
        case 'rowHeight':
        case 'colWidth':
            return `${String(t(key))} ${sizeText(p.fromSize, t)} → ${sizeText(p.toSize, t)}`
        case 'blockFields': {
            const diffs = fieldDiff(p.fromFields, p.toFields)
            const shown = diffs.slice(0, 3).map(fieldShort).join(', ')
            const more = diffs.length > 3 ? ', …' : ''
            return shown ? `${String(t(key))}: ${shown}${more}` : String(t(key))
        }
        case 'nameCreated':
            return String(
                t('ui.tempMode.prop.nameCreatedAs', {
                    formula: p.toFormula ?? '',
                })
            )
        case 'nameDeleted':
            return String(
                t('ui.tempMode.prop.nameDeletedWas', {
                    formula: p.fromFormula ?? '',
                })
            )
        case 'nameChanged': {
            // Renamed, redefined, or both: say each that happened.
            const parts: string[] = []
            if (p.fromText !== p.toText)
                parts.push(
                    String(
                        t('ui.tempMode.prop.nameRenamed', {
                            from: p.fromText ?? '',
                        })
                    )
                )
            if (p.fromFormula !== p.toFormula)
                parts.push(`${p.fromFormula ?? ''} → ${p.toFormula ?? ''}`)
            return parts.join(' · ')
        }
        default:
            return String(t(key))
    }
}
