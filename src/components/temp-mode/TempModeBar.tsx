/**
 * TempModeBar — the review surface of temp mode, over the grid where the
 * edits are.
 *
 * Temp mode is a review workspace: every edit made while it is on — the
 * user's, Watson's, a craft's — is a step that waits here until the user
 * decides. Collapsed, the bar says how much is waiting and offers the two
 * whole-branch exits. Expanded, it lists the steps oldest first, who made
 * each and what it touched, and lets the user keep a prefix ("Keep up to
 * here"). Only a prefix: a later step may build on an earlier one, so
 * skipping one in the middle is not offered.
 */

import {useEffect, useState} from 'react'
import {observer} from 'mobx-react-lite'
import {useTranslation} from 'react-i18next'
import type {TFunction} from 'i18next'
import ScienceIcon from '@mui/icons-material/ScienceOutlined'
import type {TempStepInfo} from 'logisheets-web'
import {globalStore} from '@/store'
import styles from './temp-mode.module.scss'

export interface TempModeBarProps {
    /** How many cells differ from the committed branch. */
    changeCount: number
    /** The live steps, oldest first. */
    steps: readonly TempStepInfo[]
    onCommit: () => void
    onDiscard: () => void
    /** Keep the first `keep` steps and drop the rest. */
    onRollback: (keep: number) => void
}

export const TempModeBar = observer(function TempModeBar({
    changeCount,
    steps,
    onCommit,
    onDiscard,
    onRollback,
}: TempModeBarProps) {
    const {t} = useTranslation()
    const [expanded, setExpanded] = useState(false)

    // Something asked to see the steps (the toolbar's temp-mode button, a
    // "review" link in Watson). Skip the initial value: only a NEW ask opens.
    const requests = globalStore.tempReviewRequests
    const [seenRequests, setSeenRequests] = useState(requests)
    useEffect(() => {
        if (requests !== seenRequests) {
            setSeenRequests(requests)
            setExpanded(true)
        }
    }, [requests, seenRequests])

    if (!globalStore.isTempMode) return null

    return (
        <div className={styles.wrap} data-testid="temp-mode-bar">
            <div className={styles.bar}>
                <ScienceIcon fontSize="small" className={styles.icon} />
                <span className={styles.label}>
                    <b>{t('ui.tempMode.label')}</b> — {t('ui.tempMode.body')}
                    {steps.length > 0
                        ? ` · ${t('ui.tempMode.steps', {count: steps.length})}`
                        : null}
                    {changeCount > 0
                        ? ` · ${t('ui.tempMode.changed', {count: changeCount})}`
                        : null}
                </span>
                <button
                    type="button"
                    className={`${styles.btn} ${styles.discard}`}
                    onClick={() => setExpanded((v) => !v)}
                    title={String(
                        t(
                            expanded
                                ? 'ui.tempMode.hideTip'
                                : 'ui.tempMode.reviewTip'
                        )
                    )}
                    aria-expanded={expanded}
                    data-testid="temp-mode-review"
                >
                    {t(expanded ? 'ui.tempMode.hide' : 'ui.tempMode.review')}
                </button>
                <button
                    type="button"
                    className={`${styles.btn} ${styles.commit}`}
                    onClick={onCommit}
                    title={String(t('ui.tempMode.commitTip'))}
                >
                    {t('ui.tempMode.commit')}
                </button>
                <button
                    type="button"
                    className={`${styles.btn} ${styles.discard}`}
                    onClick={onDiscard}
                    title={String(t('ui.tempMode.discardTip'))}
                >
                    {t('ui.tempMode.discard')}
                </button>
            </div>
            {expanded && (
                <ol className={styles.steps} data-testid="temp-mode-steps">
                    {steps.length === 0 && (
                        <li className={styles.empty}>
                            {t('ui.tempMode.empty')}
                        </li>
                    )}
                    {steps.map((step) => (
                        <li key={step.idx} className={styles.step}>
                            <span className={styles.stepNo}>
                                {step.idx + 1}
                            </span>
                            <span
                                className={`${styles.author} ${
                                    styles[authorKind(step.author)]
                                }`}
                            >
                                {authorText(step.author, t)}
                            </span>
                            <span className={styles.stepLabel}>
                                {stepLabel(step.label, t)}
                            </span>
                            <span className={styles.stepSummary}>
                                {stepSummary(step, t)}
                            </span>
                            {step.idx < steps.length - 1 && (
                                <button
                                    type="button"
                                    className={`${styles.btn} ${styles.keep}`}
                                    onClick={() => onRollback(step.idx + 1)}
                                    title={String(
                                        t('ui.tempMode.keepToHereTip')
                                    )}
                                >
                                    {t('ui.tempMode.keepToHere')}
                                </button>
                            )}
                        </li>
                    ))}
                </ol>
            )}
        </div>
    )
})

type AuthorKind = 'user' | 'ai' | 'craft'

function authorKind(author: string | undefined): AuthorKind {
    if (author === 'ai') return 'ai'
    if (author?.startsWith('craft:')) return 'craft'
    return 'user'
}

function authorText(author: string | undefined, t: TFunction): string {
    const kind = authorKind(author)
    if (kind === 'craft') {
        // `craft:<id>` — the id is the craft's own name and is shown as is.
        return `${String(t('ui.tempMode.author.craft'))} · ${author!.slice(6)}`
    }
    return String(t(`ui.tempMode.author.${kind}`))
}

/**
 * A step's label as the writer gave it. Agent steps carry the tool's id
 * (`cell__set_cells`), shown the way the Watson transcript shows tools.
 */
function stepLabel(label: string | undefined, t: TFunction): string {
    if (!label) return String(t('ui.tempMode.untitled'))
    const name = label.includes('__') ? label.split('__').pop()! : label
    return name.replace(/_/g, ' ')
}

function stepSummary(step: TempStepInfo, t: TFunction): string {
    const parts: string[] = []
    const add = (key: string, count: number) => {
        if (count > 0)
            parts.push(String(t(`ui.tempMode.summary.${key}`, {count})))
    }
    add('cells', step.cellCount)
    add('styles', step.styleCount)
    add('rowsInserted', step.rowsInserted)
    add('rowsRemoved', step.rowsRemoved)
    add('colsInserted', step.colsInserted)
    add('colsRemoved', step.colsRemoved)
    return parts.join(' · ')
}
