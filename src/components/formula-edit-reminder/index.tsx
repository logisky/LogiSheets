/**
 * FormulaEditReminder — a floating banner shown while a formula is being edited
 * but the user has navigated AWAY from the edited cell (a different sheet or a
 * different view), so the in-cell editor isn't in front of them. It names the
 * target cell, mirrors the live formula, and offers confirm/cancel (Enter/Esc
 * still work since the hidden editor keeps focus).
 */
import Button from '@mui/material/Button'
import {tokens} from '@/ui/theme'
import {observer} from 'mobx-react-lite'
import {useTranslation} from 'react-i18next'
import {formulaEditCoordinator} from '@/core/formula-edit-coordinator'
import {globalStore} from '@/store'

export const FormulaEditReminder = observer(function FormulaEditReminder() {
    const {t} = useTranslation()
    const snap = formulaEditCoordinator.snapshot
    if (!snap) return null

    // Hide while the user is looking at the edited cell itself — the in-cell
    // editor is the indicator there.
    const onEditSpot =
        globalStore.activeViewId === snap.viewId &&
        globalStore.activeViewContext?.sheetIdx === snap.editSheetIdx
    if (onEditSpot) return null

    // Keep focus on the (hidden) formula editor so clicking a button doesn't
    // blur-commit before onClick runs.
    const keepFocus = (e: React.MouseEvent) => e.preventDefault()

    return (
        <div
            data-testid="formula-edit-reminder"
            style={{
                position: 'absolute',
                top: 8,
                left: '50%',
                transform: 'translateX(-50%)',
                zIndex: 1300,
                display: 'flex',
                alignItems: 'center',
                gap: 12,
                maxWidth: '90%',
                padding: '6px 12px',
                background: tokens.color.reviewTint,
                border: `1px solid ${tokens.color.reviewLine}`,
                borderRadius: tokens.radius.card,
                boxShadow: tokens.shadow.raised,
                fontSize: 13,
                color: tokens.color.reviewInk,
            }}
        >
            <span style={{whiteSpace: 'nowrap'}}>
                Editing formula for <b>{snap.cellRef}</b>
            </span>
            <code
                style={{
                    flex: 1,
                    minWidth: 80,
                    maxWidth: 360,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    background: tokens.color.paper,
                    border: `1px solid ${tokens.color.reviewLine}`,
                    borderRadius: 4,
                    padding: '2px 6px',
                    fontFamily: tokens.font.data,
                }}
            >
                {snap.text || '='}
            </code>
            <Button
                size="small"
                variant="contained"
                onMouseDown={keepFocus}
                onClick={() => formulaEditCoordinator.commitActive()}
            >
                {t('ui.formulaEdit.confirm')}
            </Button>
            <Button
                size="small"
                variant="outlined"
                onMouseDown={keepFocus}
                onClick={() => formulaEditCoordinator.cancelActive()}
            >
                {t('ui.formulaEdit.cancel')}
            </Button>
        </div>
    )
})

export default FormulaEditReminder
