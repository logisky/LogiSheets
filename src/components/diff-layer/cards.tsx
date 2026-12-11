/**
 * The hover card: what a mark changed, and the step that made it.
 */

import {observer} from 'mobx-react-lite'
import {useTranslation} from 'react-i18next'
import {toA1notation} from 'logisheets-engine'
import type {
    TempBlockChange,
    TempCellChange,
    TempLineChange,
} from 'logisheets-web'
import {globalStore} from '@/store'
import type {LineMark} from '@/components/temp-mode/review-model'
import {
    authorKind,
    authorText,
    stepLabel,
} from '@/components/temp-mode/step-text'
import {fromArea, LeftTop, lineAxis} from './geometry'
import type {CardState} from './hover'
import {valueToString} from './types'
import styles from './diff-layer.module.scss'

const CARD_WIDTH = 240

export const ChangeCard = observer(function ChangeCard({
    change,
    line,
    block,
    rect,
    hostWidth,
}: CardState) {
    const right = rect.x + rect.w + 8
    const left =
        right + CARD_WIDTH > hostWidth ? rect.x - CARD_WIDTH - 8 : right
    return (
        <div
            className={styles['diff-card']}
            style={{
                left: Math.max(LeftTop.width, left),
                top: Math.max(0, rect.y),
            }}
            data-testid="temp-change-card"
        >
            {change && (
                <>
                    <CellCardBody change={change} />
                    <StepLine
                        idx={change.step}
                        caused={change.kind === 'recalculated'}
                    />
                </>
            )}
            {line && <LineCardBody line={line} />}
            {block && (
                <>
                    <BlockCardBody block={block} />
                    <StepLine idx={block.step} caused={false} />
                </>
            )}
        </div>
    )
})

function CellCardBody({change}: {change: TempCellChange}) {
    const {t} = useTranslation()
    const where = `${toA1notation(change.col)}${change.row + 1}`
    const valueText = (v: TempCellChange['oldValue']) =>
        valueToString(v) || String(t('ui.tempMode.card.blank'))
    const formulaChanged = change.oldFormula !== change.newFormula
    return (
        <>
            <div className={styles['card-head']}>
                <b>{where}</b> · {t(`ui.tempMode.kind.${change.kind}`)}
            </div>
            {change.kind !== 'styleOnly' && (
                <div className={styles['card-values']}>
                    <span className={styles['card-key']}>
                        {t('ui.tempMode.card.before')}
                    </span>
                    <span className={styles['card-old']}>
                        {valueText(change.oldValue)}
                    </span>
                    <span className={styles['card-key']}>
                        {t('ui.tempMode.card.after')}
                    </span>
                    <span>{valueText(change.newValue)}</span>
                </div>
            )}
            {formulaChanged ? (
                <>
                    {change.oldFormula !== undefined && (
                        <div
                            className={`${styles['card-formula']} ${styles['card-old']}`}
                        >
                            ={change.oldFormula}
                        </div>
                    )}
                    {change.newFormula !== undefined && (
                        <div className={styles['card-formula']}>
                            ={change.newFormula}
                        </div>
                    )}
                </>
            ) : (
                change.newFormula !== undefined && (
                    <div className={styles['card-formula']}>
                        ={change.newFormula}
                    </div>
                )
            )}
        </>
    )
}

/** A block-sized area in A1 notation: `B2:D9`. */
function areaName(a: {
    row: number
    col: number
    rowCount: number
    colCount: number
}): string {
    const end = `${toA1notation(a.col + a.colCount - 1)}${a.row + a.rowCount}`
    return `${toA1notation(a.col)}${a.row + 1}:${end}`
}

function BlockCardBody({block}: {block: TempBlockChange}) {
    const {t} = useTranslation()
    const here = areaName(block)
    const from = fromArea(block)
    let where: string
    if (block.kind === 'removed')
        where = t('ui.tempMode.block.was', {range: here})
    else if (block.kind === 'moved')
        where = from
            ? t('ui.tempMode.block.from', {from: areaName(from), to: here})
            : t('ui.tempMode.block.fromGone', {to: here})
    else where = t('ui.tempMode.block.at', {range: here})
    return (
        <>
            <div className={styles['card-head']}>
                <b>{t(`ui.tempMode.block.${block.kind}`)}</b>
                {block.refName ? ` · ${block.refName}` : ''}
            </div>
            <div className={styles['card-label']}>{where}</div>
            {block.heldCount > 0 && (
                <div className={styles['card-label']}>
                    {t('ui.tempMode.block.held', {
                        count: block.heldCount,
                        sample:
                            block.heldSample.map(valueToString).join(', ') +
                            (block.heldCount > block.heldSample.length
                                ? ', …'
                                : ''),
                    })}
                </div>
            )}
        </>
    )
}

/** A row number or column letter, as the headers show it. */
function lineName(isRow: boolean, idx: number): string {
    return isRow ? String(idx + 1) : toA1notation(idx)
}

/**
 * A line mark's card: what happened in all, then each part with the step
 * that made it — a gap several removals met at lists them all.
 */
function LineCardBody({line}: {line: LineMark}) {
    const {t} = useTranslation()
    const axis = lineAxis(line)
    const rangeOf = (p: TempLineChange) => {
        const from = p.kind === 'removed' ? p.originalStart! : p.start
        // A block's old place is its own row / column number in the block.
        const name = (i: number) =>
            p.kind === 'removed' && p.blockId !== undefined
                ? String(i + 1)
                : lineName(p.isRow, i)
        return {count: p.count, from: name(from), to: name(from + p.count - 1)}
    }
    return (
        <>
            <div className={styles['card-head']}>
                <b>
                    {t(`ui.tempMode.line.${axis}.${line.kind}`, {
                        count: line.count,
                    })}
                </b>
            </div>
            {line.parts.map((p, i) => (
                <div key={i} className={styles['card-part']}>
                    <div className={styles['card-label']}>
                        {t(
                            p.kind === 'removed'
                                ? `ui.tempMode.line.${axis}.was`
                                : `ui.tempMode.line.${axis}.at`,
                            rangeOf(p)
                        )}
                    </div>
                    <StepLine idx={p.step} caused={false} />
                </div>
            ))}
        </>
    )
}

const StepLine = observer(function StepLine({
    idx,
    caused,
}: {
    idx: number
    caused: boolean
}) {
    const {t} = useTranslation()
    const step = globalStore.tempSteps[idx]
    if (!step) return null
    return (
        <div className={styles['card-step']}>
            {t(
                caused
                    ? 'ui.tempMode.card.causedBy'
                    : 'ui.tempMode.card.madeBy',
                {
                    n: step.idx + 1,
                }
            )}
            <span
                className={`${styles['card-author']} ${
                    styles[`author-${authorKind(step.author)}`]
                }`}
            >
                {authorText(step.author, t)}
            </span>
            <span className={styles['card-label']}>
                {stepLabel(step.label, t)}
            </span>
        </div>
    )
})
