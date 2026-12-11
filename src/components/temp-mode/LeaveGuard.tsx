/**
 * LeaveGuard — asks before the app goes away with temp-mode steps nobody
 * has accepted. The branch lives only in memory: a refresh or a closed
 * window drops every unreviewed step without a word.
 *
 * In a browser that is the browser's own "Leave site?" prompt (a page may
 * not word it). The desktop shell is a webview that shows no such prompt,
 * so the shell holds the close itself while a guard is set and hands the
 * question to this dialog; "Leave anyway" tells it to go ahead.
 */

import {useEffect, useState} from 'react'
import {autorun} from 'mobx'
import {observer} from 'mobx-react-lite'
import {useTranslation} from 'react-i18next'
import {Button} from '@mui/material'
import {Dialog, DialogActions, DialogContent, DialogTitle} from '@/ui/dialog'
import {isTauri, tauriInvoke} from '@/core/tauri'
import {globalStore} from '@/store'

/** Steps that would be lost if the app went away now. */
function unreviewed(): number {
    return globalStore.isTempMode ? globalStore.tempSteps.length : 0
}

/**
 * What the desktop shell calls when the window is asked to close while the
 * guard is set (see `set_close_guard` in the desktop shell).
 */
const REQUEST_HOOK = '__logisheetsLeaveRequested'

export const LeaveGuard = observer(function LeaveGuard() {
    const {t} = useTranslation()
    const [asking, setAsking] = useState(false)

    useEffect(() => {
        const onBeforeUnload = (e: BeforeUnloadEvent) => {
            if (unreviewed() === 0) return
            e.preventDefault()
            // Older browsers want a returnValue; none show its text.
            e.returnValue = ''
        }
        window.addEventListener('beforeunload', onBeforeUnload)
        return () => window.removeEventListener('beforeunload', onBeforeUnload)
    }, [])

    useEffect(() => {
        if (!isTauri()) return
        const hooks = window as unknown as Record<string, unknown>
        hooks[REQUEST_HOOK] = () => setAsking(true)
        // Keep the shell's guard in step with whether there is anything to
        // lose, so a window with nothing pending closes at once.
        const stop = autorun(() => {
            const on = unreviewed() > 0
            tauriInvoke('set_close_guard', {on}).catch(() => {})
        })
        return () => {
            stop()
            delete hooks[REQUEST_HOOK]
        }
    }, [])

    const count = unreviewed()
    return (
        <Dialog
            open={asking && count > 0}
            onClose={() => setAsking(false)}
            data-testid="temp-leave-dialog"
        >
            <DialogTitle>{t('ui.tempMode.leave.title')}</DialogTitle>
            <DialogContent>
                {t('ui.tempMode.leave.body', {count})}
            </DialogContent>
            <DialogActions>
                <Button
                    color="error"
                    onClick={() => {
                        setAsking(false)
                        tauriInvoke('leave_now').catch(() => {})
                    }}
                >
                    {t('ui.tempMode.leave.leave')}
                </Button>
                <Button
                    variant="contained"
                    autoFocus
                    onClick={() => setAsking(false)}
                >
                    {t('ui.tempMode.leave.stay')}
                </Button>
            </DialogActions>
        </Dialog>
    )
})
