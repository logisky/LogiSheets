/**
 * StepWhere — under a step in the review panel, what it changed and where:
 * the cells it wrote (with what this step changed each from and to),
 * groups of touching cells, rows and columns, blocks. Each line goes to its
 * change on the grid. Built from the changes of the version on show, so a
 * step that version has not made yet lists nothing.
 */

import {useState} from 'react'
import {observer} from 'mobx-react-lite'
import {useTranslation} from 'react-i18next'
import type {TFunction} from 'i18next'
import {toA1notation} from 'logisheets-engine'
import {globalStore} from '@/store'
import {areaName, lineAxis, valueToString} from '@/components/diff-layer'
import {
    stepWhere,
    type CellPlace,
    type CellText,
    type WhereItem,
} from './review-model'
import {isNameProp, propAddr, propSummary, settingsText} from './prop-text'
import styles from './temp-mode.module.scss'

export interface StepWhereProps {
    step: number
    goTo: (place: CellPlace) => void
    /** Sheet names by tab position, to name a sheet when several changed. */
    sheetNames: readonly string[]
}

/** Lines shown at first, and how many more each "+N more" adds. */
const FIRST = 4
const PAGE = 20

export const StepWhere = observer(function StepWhere({
    step,
    goTo,
    sheetNames,
}: StepWhereProps) {
    const {t} = useTranslation()
    const places = globalStore.tempPlaces
    const gone = globalStore.tempProps.filter(
        (p) => p.sheetIdx === undefined || p.sheetIdx === null
    )
    // Grows a page at a time: a step can touch thousands of places, and a
    // list that long is the grid's job, not the panel's.
    const [limit, setLimit] = useState(FIRST)
    const {items, more} = stepWhere(places, step, limit, gone)
    if (items.length === 0) return null
    const sheets = new Set(places.map((p) => p.sheetIdx))
    const sheetOf = (p: CellPlace | undefined) =>
        p && sheets.size > 1 && sheetNames[p.sheetIdx]
            ? `${sheetNames[p.sheetIdx]}!`
            : ''
    return (
        <ul className={styles.where} data-testid="temp-step-where">
            {items.map((item, i) => (
                <li key={i}>
                    {item.place ? (
                        <button
                            type="button"
                            className={styles.whereItem}
                            onClick={(e) => {
                                e.stopPropagation()
                                goTo(item.place!)
                            }}
                            title={String(t('ui.tempMode.where.goTip'))}
                        >
                            <WhereText
                                item={item}
                                prefix={
                                    // A sheet's own change names the sheet,
                                    // a name's names the name.
                                    item.kind === 'prop' &&
                                    (item.prop.kind.startsWith('sheet') ||
                                        isNameProp(item.prop))
                                        ? ''
                                        : sheetOf(item.place)
                                }
                                t={t}
                            />
                        </button>
                    ) : (
                        <div className={styles.whereItem}>
                            <WhereText item={item} prefix="" t={t} />
                        </div>
                    )}
                </li>
            ))}
            {(more > 0 || limit > FIRST) && (
                <li className={styles.whereMore}>
                    {more > 0 && (
                        <button
                            type="button"
                            className={styles.whereMoreButton}
                            data-testid="temp-step-where-more"
                            onClick={(e) => {
                                e.stopPropagation()
                                setLimit((n) => n + PAGE)
                            }}
                            title={String(
                                t('ui.tempMode.where.moreTip', {
                                    count: Math.min(more, PAGE),
                                })
                            )}
                        >
                            {t('ui.tempMode.where.more', {count: more})}
                        </button>
                    )}
                    {limit > FIRST && (
                        <button
                            type="button"
                            className={styles.whereMoreButton}
                            data-testid="temp-step-where-less"
                            onClick={(e) => {
                                e.stopPropagation()
                                setLimit(FIRST)
                            }}
                        >
                            {t('ui.tempMode.where.less')}
                        </button>
                    )}
                </li>
            )}
        </ul>
    )
})

function cellName(row: number, col: number): string {
    return `${toA1notation(col)}${row + 1}`
}

function WhereText({
    item,
    prefix,
    t,
}: {
    item: WhereItem
    prefix: string
    t: TFunction
}) {
    const addr = (text: string) => (
        <code className={styles.whereAddr}>
            {prefix}
            {text}
        </code>
    )
    switch (item.kind) {
        case 'cell':
            return (
                <>
                    {addr(cellName(item.place.row, item.place.col))}
                    <CellBeforeAfter
                        before={item.before}
                        after={item.after}
                        t={t}
                    />
                </>
            )
        case 'range':
            return (
                <>
                    {addr(
                        item.count === 1
                            ? cellName(item.rows[0], item.cols[0])
                            : `${cellName(item.rows[0], item.cols[0])}:${cellName(item.rows[1], item.cols[1])}`
                    )}
                    <span className={styles.whereText}>
                        {t('ui.tempMode.where.cells', {count: item.count})}
                    </span>
                </>
            )
        case 'line': {
            const l = item.line
            const p = l.parts[0]
            // A gap is named by where the lines were; a block's lines by
            // their place in the block.
            const from = l.kind === 'removed' ? p.originalStart! : l.start
            const inBlock = l.blockId !== undefined
            const name = (i: number) =>
                l.isRow || (inBlock && l.kind === 'removed')
                    ? String(i + 1)
                    : toA1notation(i)
            const span =
                l.count === 1
                    ? name(from)
                    : `${name(from)}–${name(from + l.count - 1)}`
            const removed = l.kind === 'removed'
            return (
                <>
                    <code
                        className={`${styles.whereAddr} ${
                            removed ? styles.whereAddrRemoved : ''
                        }`}
                    >
                        {prefix}
                        {inBlock && removed ? `#${span}` : span}
                    </code>
                    <span
                        className={`${styles.whereText} ${
                            removed ? styles.whereRemoved : ''
                        }`}
                    >
                        {t(`ui.tempMode.line.${lineAxis(l)}.${l.kind}`, {
                            count: l.count,
                        })}
                    </span>
                </>
            )
        }
        case 'block': {
            const b = item.block
            return (
                <>
                    {addr(areaName(b))}
                    <span
                        className={`${styles.whereText} ${
                            b.kind === 'removed' ? styles.whereRemoved : ''
                        }`}
                    >
                        {t(`ui.tempMode.block.${b.kind}`)}
                        {b.refName ? ` · ${b.refName}` : ''}
                        {b.heldCount > 0
                            ? ` · ${t('ui.tempMode.block.heldTag', {count: b.heldCount})}`
                            : ''}
                    </span>
                </>
            )
        }
        case 'settings':
            return (
                <>
                    {addr(areaName(item.props[0]))}
                    <span className={styles.whereText}>
                        {settingsText(item.props, t)}
                        {item.props[0].refName
                            ? ` · ${item.props[0].refName}`
                            : ''}
                    </span>
                </>
            )
        case 'prop':
        case 'gone': {
            const p = item.prop
            const removed =
                p.kind === 'sheetDeleted' ||
                p.kind === 'unmerged' ||
                p.kind === 'nameDeleted'
            return (
                <>
                    <code
                        className={`${styles.whereAddr} ${
                            removed ? styles.whereAddrRemoved : ''
                        }`}
                    >
                        {prefix}
                        {propAddr(p)}
                    </code>
                    <span
                        className={`${styles.whereText} ${
                            removed ? styles.whereRemoved : ''
                        }`}
                    >
                        {propSummary(p, t)}
                        {p.refName ? ` · ${p.refName}` : ''}
                    </span>
                </>
            )
        }
    }
}

/** `before → after`, the formula shown when there is one. */
function CellBeforeAfter({
    before,
    after,
    t,
}: {
    before: CellText
    after: CellText
    t: TFunction
}) {
    const text = (c: CellText) =>
        c.formula !== undefined
            ? `=${c.formula}`
            : valueToString(c.value) || String(t('ui.tempMode.card.blank'))
    return (
        <span className={styles.whereText}>
            <span className={styles.whereOld}>{text(before)}</span>
            <span className={styles.whereArrow}>→</span>
            <span className={styles.whereNew}>{text(after)}</span>
        </span>
    )
}
