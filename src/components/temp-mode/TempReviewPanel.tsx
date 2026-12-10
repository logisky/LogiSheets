/**
 * TempReviewPanel — the steps of the open review, docked on the right.
 *
 * Beside the grid rather than over it, so the cells under review stay in
 * sight while the list is open. Steps are listed oldest first with who made
 * each and what it touched. Pointing at a step singles out its cells on the
 * grid (the rest fade); clicking holds that and jumps to its first cell;
 * pointing at a changed cell lights its step here. "Keep up to here" keeps a
 * prefix: a later step may build on an earlier one, so skipping one in the
 * middle is not offered.
 */

import {observer} from 'mobx-react-lite'
import {useTranslation} from 'react-i18next'
import CloseIcon from '@mui/icons-material/Close'
import {globalStore} from '@/store'
import {SETTINGS} from '@/core/settings'
import {stepMadePlace, stepOutOfView, type CellPlace} from './review-model'
import {authorKind, authorText, stepLabel, stepSummary} from './step-text'
import styles from './temp-mode.module.scss'

/** Fixed width of the panel (px); the workbook is pushed left by it. */
export const TEMP_REVIEW_PANEL_WIDTH = 320

export interface TempReviewPanelProps {
    /** Keep the first `keep` steps and drop the rest. */
    onRollback: (keep: number) => void
    /** Select a changed cell, switching sheets if need be. */
    goTo: (place: CellPlace) => void
}

export const TempReviewPanel = observer(function TempReviewPanel({
    onRollback,
    goTo,
}: TempReviewPanelProps) {
    const {t} = useTranslation()
    if (!globalStore.isTempMode || !globalStore.tempReviewPanelOpen) return null
    const steps = globalStore.tempSteps
    const selected = globalStore.selectedTempStep
    const pointed = globalStore.pointedTempStep

    const places = globalStore.tempPlaces
    const view = globalStore.tempViewWindow
    const jump = (idx: number) => {
        const first = places.find((p) => stepMadePlace(p, idx))
        if (first) goTo(first)
    }

    const onPick = (idx: number) => {
        if (selected === idx) {
            globalStore.setSelectedTempStep(null)
            return
        }
        globalStore.setSelectedTempStep(idx)
        jump(idx)
    }

    return (
        <aside
            className={styles.panel}
            style={{top: SETTINGS.topBar, width: TEMP_REVIEW_PANEL_WIDTH}}
            data-testid="temp-review-panel"
            onMouseLeave={() => globalStore.setHoveredTempStep(null)}
        >
            <header className={styles.panelHead}>
                <span className={styles.panelTitle}>
                    {t('ui.tempMode.panelTitle')}
                </span>
                <span className={styles.panelCount}>
                    {t('ui.tempMode.steps', {count: steps.length})}
                </span>
                <button
                    type="button"
                    className={styles.iconBtn}
                    onClick={() => globalStore.setTempReviewPanelOpen(false)}
                    title={String(t('ui.tempMode.hideTip'))}
                    aria-label={String(t('ui.tempMode.hideTip'))}
                >
                    <CloseIcon fontSize="small" />
                </button>
            </header>
            <p className={styles.panelHint}>{t('ui.tempMode.panelHint')}</p>
            <ol className={styles.steps} data-testid="temp-mode-steps">
                {steps.length === 0 && (
                    <li className={styles.empty}>{t('ui.tempMode.empty')}</li>
                )}
                {steps.map((step) => {
                    const cls = [styles.step]
                    if (selected === step.idx) cls.push(styles.stepSelected)
                    else if (pointed === step.idx) cls.push(styles.stepPointed)
                    return (
                        <li
                            key={step.idx}
                            className={cls.join(' ')}
                            onMouseEnter={() =>
                                globalStore.setHoveredTempStep(step.idx)
                            }
                            onClick={() => onPick(step.idx)}
                            aria-selected={selected === step.idx}
                        >
                            <span className={styles.stepNo}>
                                {step.idx + 1}
                            </span>
                            <div className={styles.stepBody}>
                                <div className={styles.stepLine}>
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
                                </div>
                                <div className={styles.stepSummary}>
                                    {stepSummary(step, t)}
                                    {stepOutOfView(places, step.idx, view) && (
                                        <button
                                            type="button"
                                            className={styles.jump}
                                            data-testid="temp-step-jump"
                                            onClick={(e) => {
                                                e.stopPropagation()
                                                jump(step.idx)
                                            }}
                                            title={String(
                                                t('ui.tempMode.jumpToTip')
                                            )}
                                        >
                                            {t('ui.tempMode.jumpTo')}
                                        </button>
                                    )}
                                </div>
                            </div>
                            {step.idx < steps.length - 1 && (
                                <button
                                    type="button"
                                    className={`${styles.btn} ${styles.keep}`}
                                    onClick={(e) => {
                                        e.stopPropagation()
                                        onRollback(step.idx + 1)
                                    }}
                                    title={String(
                                        t('ui.tempMode.keepToHereTip')
                                    )}
                                >
                                    {t('ui.tempMode.keepToHere')}
                                </button>
                            )}
                        </li>
                    )
                })}
            </ol>
        </aside>
    )
})
