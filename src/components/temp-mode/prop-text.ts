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

/** Where it is: a sheet's name, a row number, a column letter, an area. */
export function propAddr(p: TempPropChange): string {
    switch (p.kind) {
        case 'sheetCreated':
        case 'sheetRenamed':
            return p.toText ?? ''
        case 'sheetDeleted':
            return p.fromText ?? ''
        case 'rowHeight':
            return String(p.row + 1)
        case 'colWidth':
            return toA1notation(p.col)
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
        default:
            return String(t(key))
    }
}
