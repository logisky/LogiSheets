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
    TempPropChange,
} from 'logisheets-web'
import {globalStore} from '@/store'
import type {LineMark} from '@/components/temp-mode/review-model'
import {
    authorKind,
    authorText,
    stepLabel,
} from '@/components/temp-mode/step-text'
import {
    fieldDiff,
    policyDiff,
    policyName,
    type FieldDiff,
} from '@/components/temp-mode/prop-diff'
import {propAddr, sizeText} from '@/components/temp-mode/prop-text'
import {areaName, fromArea, LeftTop, lineAxis} from './geometry'
import type {CardState} from './hover'
import {valueToString} from './types'
import styles from './diff-layer.module.scss'

const CARD_WIDTH = 240

export const ChangeCard = observer(function ChangeCard({
    change,
    line,
    block,
    props,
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
            {props?.map((p, i) => (
                <div key={i} className={styles['card-part']}>
                    <PropCardBody prop={p} />
                    <StepLine
                        idx={p.steps[p.steps.length - 1]}
                        caused={false}
                    />
                </div>
            ))}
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

/**
 * A merge, a size or a block setting: what it was and what it is now.
 */
function PropCardBody({prop}: {prop: TempPropChange}) {
    const {t} = useTranslation()
    const head = (
        <div className={styles['card-head']}>
            <b>{propAddr(prop)}</b> ·{' '}
            {t(`ui.tempMode.prop.${prop.kind}`, {from: prop.fromText ?? ''})}
            {prop.refName ? ` · ${prop.refName}` : ''}
        </div>
    )
    const beforeAfter = (before: string, after: string) => (
        <div className={styles['card-values']}>
            <span className={styles['card-key']}>
                {t('ui.tempMode.card.before')}
            </span>
            <span className={styles['card-old']}>{before}</span>
            <span className={styles['card-key']}>
                {t('ui.tempMode.card.after')}
            </span>
            <span>{after}</span>
        </div>
    )
    switch (prop.kind) {
        case 'rowHeight':
        case 'colWidth':
            return (
                <>
                    {head}
                    {beforeAfter(
                        sizeText(prop.fromSize, t),
                        sizeText(prop.toSize, t)
                    )}
                </>
            )
        case 'blockFilter':
        case 'blockDescription': {
            const none =
                prop.kind === 'blockFilter'
                    ? 'ui.tempMode.prop.filterNone'
                    : 'ui.tempMode.prop.descriptionEmpty'
            const text = (s?: string) => (s ? s : String(t(none)))
            return (
                <>
                    {head}
                    {beforeAfter(text(prop.fromText), text(prop.toText))}
                </>
            )
        }
        case 'blockFields':
            return (
                <>
                    {head}
                    {fieldDiff(prop.fromFields, prop.toFields).map((d, i) => (
                        <FieldLine key={i} d={d} />
                    ))}
                </>
            )
        case 'blockPermissions':
            return (
                <>
                    {head}
                    {policyDiff(prop).map((d) => (
                        <div key={d.op} className={styles['card-label']}>
                            {t(`ui.tempMode.prop.op.${d.op}`)}:{' '}
                            <span className={styles['card-old']}>
                                {t(
                                    `ui.tempMode.prop.policy.${policyName(d.before)}`
                                )}
                            </span>{' '}
                            →{' '}
                            {t(
                                `ui.tempMode.prop.policy.${policyName(d.after)}`
                            )}
                        </div>
                    ))}
                </>
            )
        default:
            return head
    }
}

/** One field's change, with each part of its declaration that moved. */
function FieldLine({d}: {d: FieldDiff}) {
    const {t} = useTranslation()
    const show = (v: unknown) => {
        if (v === true) return '✓'
        if (v === false) return '✗'
        if (v === undefined || v === null || v === '') return '—'
        return String(v)
    }
    if (d.kind !== 'changed')
        return (
            <div className={styles['card-label']}>
                {t(`ui.tempMode.prop.field.${d.kind}`, {name: d.name})}
                {d.field.kind !== 'unspecified' ? ` (${d.field.kind})` : ''}
            </div>
        )
    return (
        <div className={styles['card-label']}>
            {d.from !== undefined
                ? t('ui.tempMode.prop.field.renamed', {
                      from: d.from,
                      name: d.name,
                  })
                : d.name}
            {d.facets.map((f) => (
                <div key={f.facet} className={styles['card-facet']}>
                    {t(`ui.tempMode.prop.facet.${f.facet}`)}:{' '}
                    <span className={styles['card-old']}>{show(f.before)}</span>{' '}
                    → {show(f.after)}
                </div>
            ))}
        </div>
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
    const step = globalStore.spanSteps[idx]
    if (!step) return null
    return (
        <>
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
                        styles[`author-${authorKind(step.meta.author)}`]
                    }`}
                >
                    {authorText(step.meta.author, t)}
                </span>
                <span className={styles['card-label']}>
                    {stepLabel(step.meta.label, t)}
                </span>
            </div>
            {step.meta.description && (
                <div className={styles['card-description']}>
                    {step.meta.description}
                </div>
            )}
        </>
    )
})
