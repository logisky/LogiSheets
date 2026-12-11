/**
 * The two questions the history asks.
 *
 * `CommitDialog`: committing temp mode turns its steps into ONE step of the
 * history, which one undo reverts. It may be named; nothing is required —
 * left blank, the history names it from its steps.
 *
 * `ResumeDialog`: an edit made while an earlier version is on show. There is
 * one line of history, so carrying on from that version drops everything
 * after it; this says so, with how much, before anything is lost. Asked by
 * the write chokepoint (`globalStore.requestResume`), answered here.
 */

import {useEffect, useState} from 'react'
import {observer} from 'mobx-react-lite'
import {useTranslation} from 'react-i18next'
import type {TFunction} from 'i18next'
import {Button, TextField} from '@mui/material'
import type {HistoryInfo, StepMeta, TempStepInfo} from 'logisheets-web'
import {
    Dialog,
    DialogActions,
    DialogContent,
    DialogContentText,
    DialogTitle,
} from '@/ui/dialog'
import {globalStore} from '@/store'
import {stepLabel} from './step-text'

/** What an unnamed committed review is called. */
export function suggestedName(
    steps: readonly TempStepInfo[],
    t: TFunction
): string {
    if (steps.length === 1) return stepLabel(steps[0].meta.label, t)
    const first = steps[0]?.meta
    const oneAuthor = steps.every((s) => s.meta.author === first?.author)
    if (oneAuthor && first?.description) return first.description
    return String(t('ui.history.suggest', {count: steps.length}))
}

export interface CommitDialogProps {
    open: boolean
    onClose: () => void
    onCommit: (meta: StepMeta) => void
}

export const CommitDialog = observer(function CommitDialog({
    open,
    onClose,
    onCommit,
}: CommitDialogProps) {
    const {t} = useTranslation()
    const [name, setName] = useState('')
    const [description, setDescription] = useState('')
    useEffect(() => {
        if (open) {
            setName('')
            setDescription('')
        }
    }, [open])
    const steps = globalStore.tempSteps
    const submit = () => {
        const meta: StepMeta = {}
        if (name.trim()) meta.label = name.trim()
        if (description.trim()) meta.description = description.trim()
        onCommit(meta)
    }
    return (
        <Dialog
            open={open}
            onClose={onClose}
            maxWidth="xs"
            fullWidth
            data-testid="history-commit-dialog"
        >
            <DialogTitle>{t('ui.history.commitTitle')}</DialogTitle>
            <DialogContent>
                <DialogContentText sx={{mb: 2}}>
                    {t('ui.history.commitBody', {count: steps.length})}
                </DialogContentText>
                <TextField
                    autoFocus
                    fullWidth
                    size="small"
                    label={t('ui.history.commitName')}
                    placeholder={suggestedName(steps, t)}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                            e.preventDefault()
                            submit()
                        }
                    }}
                    slotProps={{inputLabel: {shrink: true}}}
                    inputProps={{'data-testid': 'history-commit-name'}}
                />
                <TextField
                    fullWidth
                    size="small"
                    multiline
                    minRows={2}
                    margin="normal"
                    label={t('ui.history.commitDescription')}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    slotProps={{inputLabel: {shrink: true}}}
                />
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{t('ui.history.cancel')}</Button>
                <Button
                    variant="contained"
                    onClick={submit}
                    data-testid="history-commit-confirm"
                >
                    {t('ui.history.commitConfirm')}
                </Button>
            </DialogActions>
        </Dialog>
    )
})

/** How many steps carrying on from `step` would drop: [history, pending]. */
export function droppedBy(h: HistoryInfo, step: number): [number, number] {
    const k = h.pending.findIndex((s) => s.id === step)
    if (k >= 0) return [0, h.pending.length - k - 1]
    const i = h.entries.findIndex((e) => e.step.id === step)
    // `0` is the start: every entry goes.
    const after = step === 0 ? h.entries.length : h.entries.length - i - 1
    return [Math.max(after, 0), h.pending.length]
}

/** Whether `step` is inside a committed group (not a place to resume). */
export function insideGroup(h: HistoryInfo, step: number): boolean {
    return h.entries.some((e) => e.children.some((c) => c.id === step))
}

export const ResumeDialog = observer(function ResumeDialog() {
    const {t} = useTranslation()
    const req = globalStore.resumeRequest
    const h = globalStore.history
    const [history, pending] = req && h ? droppedBy(h, req.step) : [0, 0]
    return (
        <Dialog
            open={req !== null}
            onClose={() => globalStore.settleResume(false)}
            maxWidth="xs"
            data-testid="history-resume-dialog"
        >
            <DialogTitle>{t('ui.history.resumeTitle')}</DialogTitle>
            <DialogContent>
                <DialogContentText>
                    {history > 0
                        ? t('ui.history.resumeBody', {count: history})
                        : t('ui.history.resumeBodyNone')}
                </DialogContentText>
                {pending > 0 && (
                    <DialogContentText sx={{mt: 1}}>
                        {t('ui.history.resumePending', {count: pending})}
                    </DialogContentText>
                )}
            </DialogContent>
            <DialogActions>
                <Button
                    autoFocus
                    onClick={() => globalStore.settleResume(false)}
                >
                    {t('ui.history.cancel')}
                </Button>
                <Button
                    color="error"
                    variant="contained"
                    onClick={() => globalStore.settleResume(true)}
                    data-testid="history-resume-confirm"
                >
                    {t('ui.history.resumeConfirm')}
                </Button>
            </DialogActions>
        </Dialog>
    )
})
