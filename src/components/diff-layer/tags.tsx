/**
 * The words on the marks: a seam's "N rows deleted", a block's "New block".
 * DOM, not canvas: the canvas multiplies onto the grid, and text there would
 * blend into the cell beneath. Each tag carries a key so the hover test can
 * find what it names by the tag's drawn size.
 */

import {useTranslation} from 'react-i18next'
import type {Grid} from 'logisheets-engine'
import type {TempBlockChange, TempPropChange} from 'logisheets-web'
import {stepMadeLine, type LineMark} from '@/components/temp-mode/review-model'
import {settingsText} from '@/components/temp-mode/prop-text'
import {
    areaBox,
    blockSettingsTagPlace,
    blockTagPlace,
    lineAxis,
    lineRect,
    tagPlace,
    visibilityLine,
} from './geometry'
import {FADED} from './paint'
import styles from './diff-layer.module.scss'

/** The attribute a tag's key is in. */
export const TAG_ATTR = 'data-diff-tag'

type TagTarget =
    | {line: LineMark; block?: never; props?: never}
    | {block: TempBlockChange; line?: never; props?: never}
    | {props: readonly TempPropChange[]; line?: never; block?: never}

/** What each tag names, by its key. */
export type TagTargets = ReadonlyMap<string, TagTarget>

const seamKey = (l: LineMark) =>
    `line:${l.blockId ?? '-'}:${l.isRow}:${l.start}`
const blockKey = (b: TempBlockChange) => `block:${b.kind}:${b.blockId}`
const settingsKey = (blockId: number) => `settings:${blockId}`
const hiddenKey = (p: TempPropChange) => `hidden:${p.kind}:${p.row}:${p.col}`

/** Rows or columns hidden, the changes that get a seam tag. */
const isHidden = (p: TempPropChange) =>
    p.kind === 'rowsHidden' || p.kind === 'colsHidden'

/** A block's settings changes together, one tag per block, in order. */
export function blockSettings(
    props: readonly TempPropChange[]
): readonly (readonly TempPropChange[])[] {
    const by = new Map<number, TempPropChange[]>()
    for (const p of props) {
        if (p.blockId === undefined || p.blockId === null) continue
        const list = by.get(p.blockId)
        if (list) list.push(p)
        else by.set(p.blockId, [p])
    }
    return [...by.values()]
}

export function tagTargets(
    lines: readonly LineMark[],
    blocks: readonly TempBlockChange[],
    settings: readonly (readonly TempPropChange[])[] = [],
    props: readonly TempPropChange[] = []
): TagTargets {
    const out = new Map<string, TagTarget>()
    for (const p of props) if (isHidden(p)) out.set(hiddenKey(p), {props: [p]})
    for (const l of lines)
        if (l.kind === 'removed') out.set(seamKey(l), {line: l})
    for (const b of blocks) out.set(blockKey(b), {block: b})
    for (const s of settings) out.set(settingsKey(s[0].blockId!), {props: s})
    return out
}

/**
 * The words on each block whose settings changed, on its top edge:
 * "Changed: fields (v→qty), description".
 */
export function SettingsTags({
    grid,
    settings,
    blocks,
    focus,
}: {
    grid: Grid
    settings: readonly (readonly TempPropChange[])[]
    /** The block changes, whose tags sit where these would. */
    blocks: readonly TempBlockChange[]
    focus: number | null
}) {
    const {t} = useTranslation()
    return (
        <>
            {settings.map((s) => {
                const box = areaBox(grid, s[0])
                if (!box) return null
                const taken = blocks.some(
                    (b) => b.kind !== 'removed' && b.blockId === s[0].blockId
                )
                if (!(taken ? box.sides.bottom : box.sides.top)) return null
                const at = blockSettingsTagPlace(box.r, taken)
                const faded =
                    focus !== null && !s.some((p) => p.steps.includes(focus))
                const key = settingsKey(s[0].blockId!)
                return (
                    <span
                        key={key}
                        {...{[TAG_ATTR]: key}}
                        className={`${styles['block-tag']} ${styles['block-tag-settings']}`}
                        style={{
                            left: at.x,
                            top: at.y,
                            opacity: faded ? FADED : 1,
                        }}
                        data-testid="temp-settings-tag"
                    >
                        {settingsText(s, t)}
                        {s[0].refName ? ` · ${s[0].refName}` : ''}
                    </span>
                )
            })}
        </>
    )
}

/**
 * The words on each hidden run's seam in view: "3 rows hidden". Hidden lines
 * are the easiest change to miss — they are out of sight by definition — so
 * the seam says so in words, like a deleted run's.
 */
export function HiddenTags({
    grid,
    changes,
    focus,
    host,
}: {
    grid: Grid
    changes: readonly TempPropChange[]
    focus: number | null
    host: {w: number; h: number}
}) {
    const {t} = useTranslation()
    return (
        <>
            {changes.filter(isHidden).map((p) => {
                const l = visibilityLine(p)
                const r = lineRect(grid, l, host)
                if (!r) return null
                const at = tagPlace(l, r)
                const faded = focus !== null && !p.steps.includes(focus)
                const key = hiddenKey(p)
                return (
                    <span
                        key={key}
                        {...{[TAG_ATTR]: key}}
                        className={`${styles['seam-tag']} ${
                            styles['seam-tag-hidden']
                        } ${
                            l.isRow
                                ? styles['seam-tag-row']
                                : styles['seam-tag-col']
                        }`}
                        style={{
                            left: at.x,
                            top: at.y,
                            opacity: faded ? FADED : 1,
                        }}
                        data-testid="temp-hidden-tag"
                    >
                        {t(`ui.tempMode.prop.hiddenTag.${p.kind}`, {
                            count: l.count,
                        })}
                    </span>
                )
            })}
        </>
    )
}

/**
 * The words on each seam in view. DOM, not canvas: the canvas multiplies
 * onto the grid, and text there would blend into the cell beneath.
 */
export function SeamTags({
    grid,
    lines,
    focus,
    host,
}: {
    grid: Grid
    lines: readonly LineMark[]
    focus: number | null
    host: {w: number; h: number}
}) {
    const {t} = useTranslation()
    return (
        <>
            {lines.map((l) => {
                if (l.kind !== 'removed') return null
                const r = lineRect(grid, l, host)
                if (!r) return null
                const at = tagPlace(l, r)
                const faded = focus !== null && !stepMadeLine(l, focus)
                return (
                    <span
                        key={seamKey(l)}
                        {...{[TAG_ATTR]: seamKey(l)}}
                        className={`${styles['seam-tag']} ${
                            l.isRow
                                ? styles['seam-tag-row']
                                : styles['seam-tag-col']
                        }`}
                        style={{
                            left: at.x,
                            top: at.y,
                            opacity: faded ? FADED : 1,
                        }}
                        data-testid="temp-seam-tag"
                    >
                        {t(`ui.tempMode.line.${lineAxis(l)}.tag`, {
                            count: l.count,
                        })}
                    </span>
                )
            })}
        </>
    )
}

/** The words on each changed block in view, on its top edge. */
export function BlockTags({
    grid,
    blocks,
    focus,
}: {
    grid: Grid
    blocks: readonly TempBlockChange[]
    focus: number | null
}) {
    const {t} = useTranslation()
    return (
        <>
            {blocks.map((b) => {
                const box = areaBox(grid, b)
                if (!box || !box.sides.top) return null
                const at = blockTagPlace(box.r)
                const faded = focus !== null && b.step !== focus
                return (
                    <span
                        key={blockKey(b)}
                        {...{[TAG_ATTR]: blockKey(b)}}
                        className={`${styles['block-tag']} ${
                            b.kind === 'removed'
                                ? styles['block-tag-removed']
                                : ''
                        }`}
                        style={{
                            left: at.x,
                            top: at.y,
                            opacity: faded ? FADED : 1,
                        }}
                        data-testid="temp-block-tag"
                    >
                        {t(`ui.tempMode.block.${b.kind}`)}
                        {b.refName ? ` · ${b.refName}` : ''}
                        {b.heldCount > 0
                            ? ` · ${t('ui.tempMode.block.heldTag', {count: b.heldCount})}`
                            : ''}
                    </span>
                )
            })}
        </>
    )
}
