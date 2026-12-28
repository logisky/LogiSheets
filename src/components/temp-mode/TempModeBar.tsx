/**
 * TempModeBar — the review's controls, floating over the grid.
 *
 * Temp mode is a review workspace: every edit made while it is on — the
 * user's, Watson's, a craft's — is a step that waits until the user decides.
 * The bar says how much is waiting, steps through the changed cells (↑ ↓,
 * or Alt+↑ / Alt+↓) and counts the ones out of view, switches the grid
 * marks on and off, opens the step list (the review panel on the right),
 * and offers the two whole-branch exits.
 */

import Button from '@mui/material/Button'
import IconButton from '@mui/material/IconButton'
import {observer} from 'mobx-react-lite'
import {useTranslation} from 'react-i18next'
import {globalStore} from '@/store'
import styles from './temp-mode.module.scss'
import {
    ChevronDownIcon,
    ChevronUpIcon,
    HiddenIcon,
    HistoryIcon,
    ReviewModeIcon,
    VisibleIcon,
} from '@/ui/icons'

export interface TempModeBarProps {
    /** Float over the grid's top right, for a view with no top bar. */
    floating?: boolean
    /** Changed cells outside the visible part of the active sheet. */
    outOfView: number
    /** Select the previous (-1) or next (1) changed cell. */
    onStep: (dir: 1 | -1) => void
    onCommit: () => void
    onDiscard: () => void
    /** Leave an earlier version for the latest. */
    onViewLatest: () => void
}

export const TempModeBar = observer(function TempModeBar({
    floating = false,
    outOfView,
    onStep,
    onCommit,
    onDiscard,
    onViewLatest,
}: TempModeBarProps) {
    const {t} = useTranslation()
    const viewingId = globalStore.historyViewing
    const latestBtn = (
        <Button
            size="small"
            variant="outlined"
            onClick={onViewLatest}
            title={String(t('ui.tempMode.latestTip'))}
            data-testid="temp-view-latest"
        >
            {t('ui.tempMode.latest')}
        </Button>
    )
    if (!globalStore.isTempMode) {
        // An earlier version on show outside temp mode: say so, and offer
        // the way back. Editing it asks first (see `ResumeDialog`).
        if (viewingId === null) return null
        return (
            <div
                className={`${styles.wrap} ${floating ? styles.floating : ''}`}
                data-testid="history-view-bar"
            >
                <div className={`${styles.bar} ${styles.viewBar}`}>
                    <HistoryIcon fontSize="small" className={styles.icon} />
                    <span
                        className={styles.label}
                        title={String(t('ui.history.viewingTip'))}
                    >
                        {t('ui.history.viewingShort')}
                    </span>
                    <Button
                        size="small"
                        variant="tonal"
                        onClick={onViewLatest}
                        title={String(t('ui.tempMode.latestTip'))}
                        data-testid="temp-view-latest"
                    >
                        {t('ui.tempMode.latest')}
                    </Button>
                </div>
            </div>
        )
    }
    const steps = globalStore.tempSteps.length
    const changes = globalStore.tempPlaces.length
    const panelOpen = globalStore.tempReviewPanelOpen
    const marks = globalStore.showTempChanges
    // A pending step's version: say which; an earlier one: say that.
    const viewed =
        globalStore.spanKey === 'pending' ? globalStore.tempViewedStep : null
    const viewingEarlier = viewingId !== null && viewed === null

    return (
        <div
            className={`${styles.wrap} ${floating ? styles.floating : ''}`}
            data-testid="temp-mode-bar"
        >
            <div className={styles.bar}>
                <ReviewModeIcon fontSize="small" className={styles.icon} />
                {/* Short, so it can sit in a corner: what the mode is for
                    is its tooltip. */}
                <span
                    className={styles.label}
                    title={String(t('ui.tempMode.body'))}
                >
                    <b>{t('ui.tempMode.label')}</b>
                    {viewingEarlier ? (
                        <span
                            className={styles.viewing}
                            data-testid="temp-viewing"
                        >
                            {' · '}
                            {t('ui.history.viewingShort')}
                        </span>
                    ) : viewed !== null ? (
                        // An earlier version on show: say so first, it is
                        // what the grid is showing.
                        <span
                            className={styles.viewing}
                            data-testid="temp-viewing"
                        >
                            {' · '}
                            {t('ui.tempMode.viewing', {
                                step: viewed + 1,
                                count: steps,
                            })}
                        </span>
                    ) : (
                        steps > 0 &&
                        ` · ${t('ui.tempMode.steps', {count: steps})}`
                    )}
                    {changes > 0
                        ? ` · ${t('ui.tempMode.changed', {count: changes})}`
                        : null}
                </span>
                {viewingId !== null && latestBtn}
                {changes > 0 && (
                    <span className={styles.nav}>
                        <IconButton
                            size="small"
                            onClick={() => onStep(-1)}
                            title={String(t('ui.tempMode.prevTip'))}
                            aria-label={String(t('ui.tempMode.prevTip'))}
                            data-testid="temp-prev-change"
                        >
                            <ChevronUpIcon fontSize="small" />
                        </IconButton>
                        <IconButton
                            size="small"
                            onClick={() => onStep(1)}
                            title={String(t('ui.tempMode.nextTip'))}
                            aria-label={String(t('ui.tempMode.nextTip'))}
                            data-testid="temp-next-change"
                        >
                            <ChevronDownIcon fontSize="small" />
                        </IconButton>
                        {outOfView > 0 && (
                            <span className={styles.outOfView}>
                                {t('ui.tempMode.outOfView', {
                                    count: outOfView,
                                })}
                            </span>
                        )}
                    </span>
                )}
                <IconButton
                    size="small"
                    onClick={() => globalStore.setShowTempChanges(!marks)}
                    title={String(
                        t(
                            marks
                                ? 'ui.tempMode.hideMarksTip'
                                : 'ui.tempMode.showMarksTip'
                        )
                    )}
                    aria-pressed={marks}
                    data-testid="temp-toggle-marks"
                >
                    {marks ? (
                        <VisibleIcon fontSize="small" />
                    ) : (
                        <HiddenIcon fontSize="small" />
                    )}
                </IconButton>
                <Button
                    size="small"
                    variant="outlined"
                    className={panelOpen ? styles.pressed : undefined}
                    onClick={() =>
                        globalStore.setTempReviewPanelOpen(!panelOpen)
                    }
                    title={String(
                        t(
                            panelOpen
                                ? 'ui.tempMode.hideTip'
                                : 'ui.tempMode.reviewTip'
                        )
                    )}
                    aria-pressed={panelOpen}
                    data-testid="temp-mode-review"
                >
                    {t('ui.tempMode.review')}
                </Button>
                <Button
                    size="small"
                    variant="contained"
                    onClick={onCommit}
                    title={String(t('ui.tempMode.commitTip'))}
                >
                    {t('ui.tempMode.commit')}
                </Button>
                <Button
                    size="small"
                    variant="outlined"
                    onClick={onDiscard}
                    title={String(t('ui.tempMode.discardTip'))}
                >
                    {t('ui.tempMode.discard')}
                </Button>
            </div>
        </div>
    )
})
