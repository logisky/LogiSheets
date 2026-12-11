/**
 * StepWhere — under a step in the review panel, what it changed and where:
 * the cells it wrote (with what this step changed each from and to),
 * groups of touching cells, rows and columns, blocks. Each line goes to its
 * change on the grid. Built from the changes of the step's whole list, so a
 * step the version on show has not made yet still says what it does.
 */

import {useState, type ReactNode} from 'react'
import {observer} from 'mobx-react-lite'
import {useTranslation} from 'react-i18next'
import type {TFunction} from 'i18next'
import {toA1notation} from 'logisheets-engine'
import type {TempPropChange} from 'logisheets-web'
import {areaName, lineAxis, valueToString} from '@/components/diff-layer'
import {
    stepWhere,
    type CellText,
    type ReviewPlace,
    type WhereItem,
} from './review-model'
import {isNameProp, propAddr, propSummary, settingsText} from './prop-text'
import styles from './temp-mode.module.scss'

export interface StepWhereProps {
    step: number
    /** The changes of the step's list (see `historyDetails`). */
    places: readonly ReviewPlace[]
    gone: readonly TempPropChange[]
    /** Select a change; without it the lines are text, not buttons. */
    goTo?: (item: WhereItem) => void
    /** Sheet names by tab position, to name a sheet when several changed. */
    sheetNames: readonly string[]
}

/** Lines shown at first, and how many more each "+N more" adds. */
const FIRST = 4
const PAGE = 20

export const StepWhere = observer(function StepWhere({
    step,
    places,
    gone,
    goTo,
    sheetNames,
}: StepWhereProps) {
    const {t} = useTranslation()
    // Grows a page at a time: a step can touch thousands of places, and a
    // list that long is the grid's job, not the panel's.
    const [limit, setLimit] = useState(FIRST)
    const {items, more} = stepWhere(places, step, limit, gone)
    if (items.length === 0) return null
    return (
        <ul className={styles.where} data-testid="temp-step-where">
            {items.map((item, i) => (
                <li key={i}>
                    {item.place && goTo ? (
                        <button
                            type="button"
                            className={styles.whereItem}
                            onClick={(e) => {
                                e.stopPropagation()
                                goTo(item)
                            }}
                            title={String(t('ui.tempMode.where.goTip'))}
                        >
                            <WhereText
                                item={item}
                                prefix={wherePrefix(item, places, sheetNames)}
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

/**
 * `Sheet2!` before an address when the list's changes span several sheets.
 * A sheet's own change names the sheet, a name's names the name: no prefix.
 */
export function wherePrefix(
    item: WhereItem,
    places: readonly ReviewPlace[],
    sheetNames: readonly string[]
): string {
    if (
        item.kind === 'gone' ||
        (item.kind === 'prop' &&
            (item.prop.kind.startsWith('sheet') || isNameProp(item.prop)))
    )
        return ''
    const name = sheetNames[item.place.sheetIdx]
    if (!name) return ''
    const first = places[0]?.sheetIdx
    return places.some((p) => p.sheetIdx !== first) ? `${name}!` : ''
}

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
    const {addr, body} = whereParts(item, prefix, t)
    return (
        <>
            {addr}
            {body}
        </>
    )
}

/**
 * One change, in two parts: where (the address, as the name box shows it)
 * and what. The history panel puts a lone change's address in the step's
 * title line, and its what underneath.
 */
export function whereParts(
    item: WhereItem,
    prefix: string,
    t: TFunction
): {addr: ReactNode; body: ReactNode} {
    const addr = (text: string, removed = false) => (
        <code
            className={`${styles.whereAddr} ${
                removed ? styles.whereAddrRemoved : ''
            }`}
        >
            {prefix}
            {text}
        </code>
    )
    const text = (body: ReactNode, removed = false) => (
        <span
            className={`${styles.whereText} ${
                removed ? styles.whereRemoved : ''
            }`}
        >
            {body}
        </span>
    )
    switch (item.kind) {
        case 'cell':
            return {
                addr: addr(cellName(item.place.row, item.place.col)),
                body: (
                    <CellBeforeAfter
                        before={item.before}
                        after={item.after}
                        t={t}
                    />
                ),
            }
        case 'range':
            return {
                addr: addr(
                    item.count === 1
                        ? cellName(item.rows[0], item.cols[0])
                        : `${cellName(item.rows[0], item.cols[0])}:${cellName(item.rows[1], item.cols[1])}`
                ),
                body: text(t('ui.tempMode.where.cells', {count: item.count})),
            }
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
            return {
                addr: addr(inBlock && removed ? `#${span}` : span, removed),
                body: text(
                    t(`ui.tempMode.line.${lineAxis(l)}.${l.kind}`, {
                        count: l.count,
                    }),
                    removed
                ),
            }
        }
        case 'block': {
            const b = item.block
            return {
                addr: addr(areaName(b)),
                body: text(
                    <>
                        {t(`ui.tempMode.block.${b.kind}`)}
                        {b.refName ? ` · ${b.refName}` : ''}
                        {b.heldCount > 0
                            ? ` · ${t('ui.tempMode.block.heldTag', {count: b.heldCount})}`
                            : ''}
                    </>,
                    b.kind === 'removed'
                ),
            }
        }
        case 'settings':
            return {
                addr: addr(areaName(item.props[0])),
                body: text(
                    <>
                        {settingsText(item.props, t)}
                        {item.props[0].refName
                            ? ` · ${item.props[0].refName}`
                            : ''}
                    </>
                ),
            }
        case 'prop':
        case 'gone': {
            const p = item.prop
            const removed =
                p.kind === 'sheetDeleted' ||
                p.kind === 'unmerged' ||
                p.kind === 'nameDeleted'
            return {
                addr: addr(propAddr(p), removed),
                body: text(
                    <>
                        {propSummary(p, t)}
                        {p.refName ? ` · ${p.refName}` : ''}
                    </>,
                    removed
                ),
            }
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
