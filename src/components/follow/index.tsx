/**
 * Following an agent's session: the dialog that picks one, and the bar that
 * says what is being followed while it is. See use-follow.ts.
 */

import React, {useCallback, useEffect, useState} from 'react'
import {useTranslation} from 'react-i18next'
import {
    Button,
    List,
    ListItemButton,
    ListItemText,
    Tooltip,
    Typography,
} from '@mui/material'
import {
    Dialog,
    DialogActions,
    DialogContent,
    DialogContentText,
    DialogTitle,
} from '@/ui/dialog'
import {listFollowSessions, type FollowSessionEntry} from '@/core/follow'
import {authorText} from '@/components/temp-mode/step-text'
import type {FollowControls} from './use-follow'
import styles from './follow.module.scss'

export {useFollow} from './use-follow'
export type {FollowControls} from './use-follow'

function when(ms: number, locale: string): string {
    return new Date(ms).toLocaleString(locale, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
    })
}

export interface FollowDialogProps {
    open: boolean
    onClose: () => void
    onFollow: (session: string) => void
}

export const FollowDialog: React.FC<FollowDialogProps> = ({
    open,
    onClose,
    onFollow,
}) => {
    const {t, i18n} = useTranslation()
    const [sessions, setSessions] = useState<FollowSessionEntry[]>()
    const [error, setError] = useState<string>()
    const [chosen, setChosen] = useState<string>()

    const refresh = useCallback(() => {
        setError(undefined)
        listFollowSessions().then(
            (list) => {
                setSessions(list)
                setChosen((c) => c ?? list[0]?.info.session)
            },
            (e: unknown) => setError(e instanceof Error ? e.message : String(e))
        )
    }, [])

    useEffect(() => {
        if (open) refresh()
        else setChosen(undefined)
    }, [open, refresh])

    return (
        <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
            <DialogTitle>{t('ui.follow.dialog.title')}</DialogTitle>
            <DialogContent>
                <DialogContentText>
                    {t('ui.follow.dialog.body')}
                </DialogContentText>
                {error !== undefined && (
                    <Typography color="error" variant="body2" sx={{mt: 2}}>
                        {t('ui.follow.dialog.loadError', {reason: error})}
                    </Typography>
                )}
                {sessions !== undefined && sessions.length === 0 && (
                    <Typography variant="body2" sx={{mt: 2}}>
                        {t('ui.follow.dialog.empty')}
                    </Typography>
                )}
                {sessions !== undefined && sessions.length > 0 && (
                    <List dense className={styles.sessions}>
                        {sessions.map(({info, updatedAt, logBytes}) => (
                            <ListItemButton
                                key={info.session}
                                selected={chosen === info.session}
                                onClick={() => setChosen(info.session)}
                                onDoubleClick={() => onFollow(info.session)}
                                data-testid="follow-session"
                            >
                                <ListItemText
                                    primary={authorText(info.author, t)}
                                    secondary={[
                                        t('ui.follow.dialog.started', {
                                            time: when(
                                                info.startedAt,
                                                i18n.language
                                            ),
                                        }),
                                        logBytes === 0
                                            ? t('ui.follow.dialog.noChanges')
                                            : t('ui.follow.dialog.active', {
                                                  time: when(
                                                      updatedAt,
                                                      i18n.language
                                                  ),
                                              }),
                                    ].join(' · ')}
                                />
                            </ListItemButton>
                        ))}
                    </List>
                )}
                <Typography variant="caption" color="text.secondary">
                    {t('ui.follow.dialog.replaceNote')}
                </Typography>
            </DialogContent>
            <DialogActions>
                <Button onClick={refresh}>
                    {t('ui.follow.dialog.refresh')}
                </Button>
                <span className={styles.grow} />
                <Button onClick={onClose}>{t('ui.common.cancel')}</Button>
                <Button
                    variant="contained"
                    disabled={chosen === undefined}
                    onClick={() => chosen !== undefined && onFollow(chosen)}
                    data-testid="follow-start"
                >
                    {t('ui.follow.dialog.follow')}
                </Button>
            </DialogActions>
        </Dialog>
    )
}

/** The status of the session followed, in the toolbar's top row. */
export const FollowBar: React.FC<{follow: FollowControls}> = ({follow}) => {
    const {t} = useTranslation()
    const view = follow.view
    if (view === undefined) return null
    const who = authorText(view.info?.author, t)
    const {state, last} = view.status

    let text: string
    let tip: string | undefined
    let tone = styles.live
    switch (state.kind) {
        case 'following':
            text = String(t('ui.follow.bar.following', {who}))
            if (last !== undefined) {
                tip = String(
                    t('ui.follow.bar.lastStep', {
                        tool: last.tool,
                        intent: last.intent ?? '',
                    })
                )
            }
            break
        case 'waiting':
            text = String(t('ui.follow.bar.waiting', {count: state.queued}))
            // The history view's own bar offers the way back; the follower
            // catches up on its next read once the latest is on show.
            tone = styles.waiting
            break
        case 'ended':
            text = String(t('ui.follow.bar.ended', {who}))
            tone = styles.ended
            break
        case 'stopped':
            text = String(t('ui.follow.bar.stopped'))
            tip = state.reason
            tone = styles.stopped
            break
    }

    return (
        <div className={styles.bar} data-testid="follow-bar">
            <Tooltip title={tip ?? ''}>
                <span className={styles.label}>
                    <span className={`${styles.dot} ${tone}`} />
                    {text}
                </span>
            </Tooltip>
            <Button size="small" onClick={() => void follow.stop()}>
                {t('ui.follow.bar.stop')}
            </Button>
        </div>
    )
}
