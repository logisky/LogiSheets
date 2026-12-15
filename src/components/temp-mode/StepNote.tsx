/**
 * The reviewer's note on a pending step: what to change, or why it is being
 * sent back. Saved with the review in the file, so the agent that proposed
 * the step reads it in its next round (see `Step::feedback` in the engine).
 *
 * A note is not an edit — it moves no undo stack and leaves the step as it
 * is. Deciding (keep, cut back, discard) stays with the panel's own buttons.
 */

import {useEffect, useRef, useState, type KeyboardEvent} from 'react'
import {useTranslation} from 'react-i18next'
import {isErrorMessage} from 'logisheets-web'
import {useEngine} from '@/core/engine/provider'
import {useToast} from '@/ui/notification/useToast'
import {globalStore} from '@/store'
import styles from './temp-mode.module.scss'

export interface StepNoteProps {
    /** The pending step's id. */
    id: number
    note: string | undefined
    editing: boolean
    onEdit: (editing: boolean) => void
}

export function StepNote({id, note, editing, onEdit}: StepNoteProps) {
    const {t} = useTranslation()
    const engine = useEngine()
    const {toast} = useToast()
    const [draft, setDraft] = useState(note ?? '')
    const box = useRef<HTMLTextAreaElement>(null)

    useEffect(() => {
        if (!editing) return
        setDraft(note ?? '')
        const el = box.current
        if (el) {
            el.focus()
            el.setSelectionRange(el.value.length, el.value.length)
        }
    }, [editing, note])

    const save = async (text: string | null) => {
        const r = await engine
            .getWorkbook()
            // Left out, it clears the note (the engine reads it as none).
            .setStepFeedback({id, feedback: text ?? undefined})
        if (isErrorMessage(r)) {
            toast(String(t('ui.tempMode.note.failed', {reason: r.msg})), {
                type: 'error',
            })
            return
        }
        onEdit(false)
        globalStore.refreshHistory()
    }

    const onKeyDown = (e: KeyboardEvent) => {
        // The panel walks versions with the arrows and leaves on Escape;
        // inside the box those keys are the box's.
        e.stopPropagation()
        if (e.key === 'Escape') {
            e.preventDefault()
            onEdit(false)
        } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            void save(draft)
        }
    }

    if (editing) {
        return (
            <div
                className={styles.noteEditor}
                onClick={(e) => e.stopPropagation()}
                data-testid="step-note-editor"
            >
                <textarea
                    ref={box}
                    className={styles.noteBox}
                    value={draft}
                    rows={3}
                    placeholder={String(t('ui.tempMode.note.placeholder'))}
                    aria-label={String(t('ui.tempMode.note.label'))}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={onKeyDown}
                />
                <div className={styles.noteActions}>
                    {note && (
                        <button
                            type="button"
                            className={`${styles.btn} ${styles.noteRemove}`}
                            onClick={() => void save(null)}
                        >
                            {t('ui.tempMode.note.remove')}
                        </button>
                    )}
                    <button
                        type="button"
                        className={styles.btn}
                        onClick={() => onEdit(false)}
                    >
                        {t('ui.tempMode.note.cancel')}
                    </button>
                    <button
                        type="button"
                        className={`${styles.btn} ${styles.commit}`}
                        onClick={() => void save(draft)}
                        title={String(t('ui.tempMode.note.saveTip'))}
                        data-testid="step-note-save"
                    >
                        {t('ui.tempMode.note.save')}
                    </button>
                </div>
            </div>
        )
    }

    if (!note) return null
    return (
        <button
            type="button"
            className={styles.note}
            onClick={(e) => {
                e.stopPropagation()
                onEdit(true)
            }}
            title={String(t('ui.tempMode.note.editTip'))}
            data-testid="step-note"
        >
            <span className={styles.noteTag}>
                {t('ui.tempMode.note.label')}
            </span>
            <span className={styles.noteText}>{note}</span>
        </button>
    )
}
