/**
 * What the app says about a copy, cut or paste. The engine does the work and
 * reports only what the user should know (its `clipboard` event); the wording
 * is here.
 */

import {useEffect} from 'react'
import {useTranslation} from 'react-i18next'
import type {TFunction} from 'i18next'
import {shortcutLabel, type SessionEventMap} from 'logisheets-engine'
import {useToast} from '@/ui/notification/useToast'
import {WRITE_REFUSED_TOAST} from '@/core/permissions/patch'

type ClipboardInfo = SessionEventMap['clipboard']

export interface ClipboardNotice {
    text: string
    type: 'error' | 'warning' | 'info'
}

/** The messages for one report: why it failed, or what a paste left out. */
export function clipboardNotices(
    info: ClipboardInfo,
    t: TFunction
): ClipboardNotice[] {
    if (info.problem) {
        const {problem, action} = info
        const message = 'message' in info ? info.message : undefined
        // A browser that keeps the clipboard shut to a menu still opens it to
        // the keys.
        const key =
            problem === 'denied'
                ? action === 'paste'
                    ? 'pasteDenied'
                    : 'copyDenied'
                : problem
        return [
            {
                text: t(`ui.clipboard.${key}`, {
                    key: shortcutLabel('paste'),
                    message: message ?? '',
                }),
                type: problem === 'empty' ? 'info' : 'error',
            },
        ]
    }
    if (info.action !== 'paste') return []
    const out: ClipboardNotice[] = []
    if (info.skippedComputed > 0)
        out.push({
            text: t('ui.clipboard.skippedComputed', {
                count: info.skippedComputed,
            }),
            type: 'warning',
        })
    if (info.leftBehind > 0)
        out.push({
            text: t('ui.clipboard.leftBehind', {count: info.leftBehind}),
            type: 'warning',
        })
    if (info.rounded) out.push({text: t('ui.clipboard.rounded'), type: 'info'})
    return out
}

/** Show a view's clipboard reports as toasts. */
export function useClipboardNotices(
    source: {
        on(type: 'clipboard', cb: (e: ClipboardInfo) => void): void
        off(type: 'clipboard', cb: (e: ClipboardInfo) => void): void
    } | null
): void {
    const {t} = useTranslation()
    const {toast} = useToast()
    useEffect(() => {
        if (!source) return
        const cb = (e: ClipboardInfo) => {
            for (const {text, type} of clipboardNotices(e, t))
                toast(text, {
                    type,
                    // The permission layer may have said why already.
                    toastId:
                        e.problem === 'blocked'
                            ? WRITE_REFUSED_TOAST
                            : undefined,
                })
        }
        source.on('clipboard', cb)
        return () => source.off('clipboard', cb)
    }, [source, t, toast])
}
