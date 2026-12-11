/**
 * The words on the marks: a seam's "N rows deleted", a block's "New block".
 * DOM, not canvas: the canvas multiplies onto the grid, and text there would
 * blend into the cell beneath. Each tag carries a key so the hover test can
 * find what it names by the tag's drawn size.
 */

import {useTranslation} from 'react-i18next'
import type {Grid} from 'logisheets-engine'
import type {TempBlockChange} from 'logisheets-web'
import {stepMadeLine, type LineMark} from '@/components/temp-mode/review-model'
import {areaBox, blockTagPlace, lineAxis, lineRect, tagPlace} from './geometry'
import {FADED} from './paint'
import styles from './diff-layer.module.scss'

/** The attribute a tag's key is in. */
export const TAG_ATTR = 'data-diff-tag'

/** What each tag names, by its key. */
export type TagTargets = ReadonlyMap<
    string,
    {line: LineMark; block?: never} | {block: TempBlockChange; line?: never}
>

const seamKey = (l: LineMark) =>
    `line:${l.blockId ?? '-'}:${l.isRow}:${l.start}`
const blockKey = (b: TempBlockChange) => `block:${b.kind}:${b.blockId}`

export function tagTargets(
    lines: readonly LineMark[],
    blocks: readonly TempBlockChange[]
): TagTargets {
    const out = new Map<
        string,
        {line: LineMark; block?: never} | {block: TempBlockChange; line?: never}
    >()
    for (const l of lines)
        if (l.kind === 'removed') out.set(seamKey(l), {line: l})
    for (const b of blocks) out.set(blockKey(b), {block: b})
    return out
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
