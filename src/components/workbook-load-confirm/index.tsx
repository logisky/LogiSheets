import React, {useEffect, useRef, useState} from 'react'
import {useTranslation} from 'react-i18next'
import {Button} from '@mui/material'
import {useEngine} from '@/core/engine/provider'
import {
    Dialog,
    DialogActions,
    DialogContent,
    DialogContentText,
    DialogTitle,
} from '@/ui/dialog'

/**
 * Guards every workbook load behind an overwrite confirmation.
 *
 * Loading a workbook discards the one currently open. We register a
 * `beforeLoad` gate on the engine (the single choke point every load path —
 * the toolbar file-open, and any craft-initiated load — funnels through); when
 * a load is requested the gate opens this dialog and resolves to the user's
 * choice. Declining aborts the load with no side effects.
 *
 * Mounted once at the app root so the gate is always registered.
 */
/** Loads in flight that the user has already agreed to (see below). */
let confirmedLoads = 0

/**
 * Run `load` without asking: for a load the user agreed to beforehand, once,
 * for all of its kind — following an agent's session replaces the workbook
 * at every restart the agent makes, and the user agreed to that when they
 * chose to follow.
 */
export async function withoutLoadConfirm<T>(
    load: () => Promise<T>
): Promise<T> {
    confirmedLoads++
    try {
        return await load()
    } finally {
        confirmedLoads--
    }
}

export const WorkbookLoadConfirm: React.FC = () => {
    const {t} = useTranslation()
    const engine = useEngine()
    const [open, setOpen] = useState(false)
    // Resolver for the in-flight beforeLoad promise. `null` when idle.
    const resolveRef = useRef<((proceed: boolean) => void) | null>(null)

    useEffect(() => {
        engine.setBeforeLoadWorkbook(() =>
            confirmedLoads > 0
                ? Promise.resolve(true)
                : new Promise<boolean>((resolve) => {
                      // Defensive: if a prior request is somehow still pending,
                      // cancel it before taking over the dialog.
                      resolveRef.current?.(false)
                      resolveRef.current = resolve
                      setOpen(true)
                  })
        )
        return () => engine.setBeforeLoadWorkbook(undefined)
    }, [engine])

    const settle = (proceed: boolean) => {
        setOpen(false)
        resolveRef.current?.(proceed)
        resolveRef.current = null
    }

    return (
        <Dialog open={open} onClose={() => settle(false)}>
            <DialogTitle>{t('ui.dialog.replaceTitle')}</DialogTitle>
            <DialogContent>
                <DialogContentText>
                    {t('ui.dialog.replaceBody')}
                </DialogContentText>
            </DialogContent>
            <DialogActions>
                <Button onClick={() => settle(false)}>
                    {t('ui.common.cancel')}
                </Button>
                <Button
                    onClick={() => settle(true)}
                    variant="contained"
                    autoFocus
                >
                    {t('ui.dialog.replace')}
                </Button>
            </DialogActions>
        </Dialog>
    )
}
