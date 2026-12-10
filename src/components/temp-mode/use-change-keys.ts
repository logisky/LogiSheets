import {useEffect} from 'react'
import {globalStore} from '@/store'

/**
 * Alt+↓ / Alt+↑ step to the next / previous changed cell while a review is
 * open. Left alone inside a text field or the formula editor, where Alt+arrow
 * may mean something else.
 */
export function useChangeNavigationKeys(step: (dir: 1 | -1) => void): void {
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (!globalStore.isTempMode || globalStore.tempChanges.length === 0)
                return
            if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
            const target = e.target as Element | null
            if (
                target?.closest?.(
                    '.cm-editor, input, select, [contenteditable="true"]'
                )
            )
                return
            e.preventDefault()
            e.stopPropagation()
            step(e.key === 'ArrowDown' ? 1 : -1)
        }
        window.addEventListener('keydown', onKey, true)
        return () => window.removeEventListener('keydown', onKey, true)
    }, [step])
}
