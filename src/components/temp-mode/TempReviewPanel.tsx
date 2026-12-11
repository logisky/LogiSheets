/**
 * TempReviewPanel — the steps of the open review, docked on the right.
 *
 * Beside the grid rather than over it, so the cells under review stay in
 * sight while the list is open. Steps are listed oldest first with who made
 * each and what it touched. Pointing at a step singles out its cells on the
 * grid (the rest fade); clicking one shows the workbook as it was right
 * after it — read-only, with the changes made up to it — and jumps to its
 * first change; clicking it again (or the last step) returns to the latest.
 * Pointing at a changed cell lights its step here. "Keep up to here" keeps a
 * prefix: a later step may build on an earlier one, so skipping one in the
 * middle is not offered.
 */

import {useEffect, useState} from 'react'
import {observer} from 'mobx-react-lite'
import {when} from 'mobx'
import {isErrorMessage} from 'logisheets-web'
import {useEngine} from '@/core/engine/provider'
import {useTranslation} from 'react-i18next'
import CloseIcon from '@mui/icons-material/Close'
import {globalStore} from '@/store'
import {SETTINGS} from '@/core/settings'
import {stepMadePlace, stepOutOfView, type CellPlace} from './review-model'
import {
    authorKind,
    authorText,
    stepLabel,
    stepLabelTip,
    stepSummary,
} from './step-text'
import {StepWhere} from './StepWhere'
import styles from './temp-mode.module.scss'

/** Fixed width of the panel (px); the workbook is pushed left by it. */
export const TEMP_REVIEW_PANEL_WIDTH = 320

export interface TempReviewPanelProps {
    /** Keep the first `keep` steps and drop the rest. */
    onRollback: (keep: number) => void
    /** Select a changed cell, switching sheets if need be. */
    goTo: (place: CellPlace) => void
    /** Show step `step`'s version, read-only; `null` for the latest. */
    onView: (step: number | null) => Promise<void>
}

export const TempReviewPanel = observer(function TempReviewPanel({
    onRollback,
    goTo,
    onView,
}: TempReviewPanelProps) {
    const {t} = useTranslation()
    const sheetNames = useSheetNames()
    if (!globalStore.isTempMode || !globalStore.tempReviewPanelOpen) return null
    const steps = globalStore.tempSteps
    const viewed = globalStore.tempViewedStep
    const pointed = globalStore.pointedTempStep

    const places = globalStore.tempPlaces
    const view = globalStore.tempViewWindow
    const jump = (idx: number) => {
        // Read now, not from this render: after a version switch the places
        // (and where cells sit) are the new version's.
        const first = globalStore.tempPlaces.find((p) => stepMadePlace(p, idx))
        if (first) goTo(first)
    }

    const onPick = async (idx: number) => {
        // The viewed step again: back to the latest, staying where we are.
        if (viewed === idx) {
            await onView(null)
            return
        }
        // The last step's version IS the latest.
        const target = idx === steps.length - 1 ? null : idx
        await onView(target)
        // Jump once the changes of the version now on show have arrived:
        // where a cell sits can differ between versions.
        when(
            () => globalStore.tempViewedStep === target,
            () => jump(idx),
            {
                timeout: 3000,
            }
        )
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
                    if (viewed === step.idx) cls.push(styles.stepSelected)
                    else if (pointed === step.idx) cls.push(styles.stepPointed)
                    // Not yet made, in the version on show.
                    if (viewed !== null && step.idx > viewed)
                        cls.push(styles.stepLater)
                    return (
                        <li
                            key={step.idx}
                            className={cls.join(' ')}
                            onMouseEnter={() =>
                                globalStore.setHoveredTempStep(step.idx)
                            }
                            onClick={() => void onPick(step.idx)}
                            aria-selected={viewed === step.idx}
                            data-testid="temp-step"
                        >
                            <span className={styles.stepNo}>
                                {step.idx + 1}
                            </span>
                            <div className={styles.stepBody}>
                                <div className={styles.stepLine}>
                                    <span
                                        className={`${styles.author} ${
                                            styles[authorKind(step.meta.author)]
                                        }`}
                                    >
                                        {authorText(step.meta.author, t)}
                                    </span>
                                    <span
                                        className={styles.stepLabel}
                                        title={stepLabelTip(step.meta.label)}
                                    >
                                        {stepLabel(step.meta.label, t)}
                                    </span>
                                </div>
                                {step.meta.description && (
                                    <div
                                        className={styles.stepDescription}
                                        title={step.meta.description}
                                        data-testid="temp-step-description"
                                    >
                                        {step.meta.description}
                                    </div>
                                )}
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
                                <StepWhere
                                    step={step.idx}
                                    goTo={goTo}
                                    sheetNames={sheetNames}
                                />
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

/** The sheets' names by tab position, kept current as sheets change. */
function useSheetNames(): readonly string[] {
    const engine = useEngine()
    const [names, setNames] = useState<readonly string[]>([])
    useEffect(() => {
        let alive = true
        const load = () =>
            engine
                .getWorkbook()
                .getAllSheetInfo()
                .then((v) => {
                    if (alive && !isErrorMessage(v))
                        setNames(v.map((s) => s.name))
                })
        void load()
        engine.on('sheetChange', load)
        return () => {
            alive = false
            engine.off('sheetChange', load)
        }
    }, [engine])
    return names
}
