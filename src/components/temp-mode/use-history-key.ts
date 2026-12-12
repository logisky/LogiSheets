import {useEffect} from 'react'
import {shortcutLabel} from 'logisheets-engine'
import {globalStore} from '@/store'

/** ⌘ on Apple, Ctrl elsewhere — read off the engine's own label for copy. */
function isApplePlatform(): boolean {
    return shortcutLabel('copy').startsWith('⌘')
}

/**
 * ⌘⇧⌥H (Ctrl+Shift+Alt+H elsewhere) opens and closes the history panel —
 * Google Sheets' "version history" chord; Excel has none. Window-level, so it
 * works wherever focus is, the grid and text fields included: no editor
 * claims this chord.
 *
 * Matched on `code`, not `key`: with ⌥ held macOS types `Ó` for H.
 */
export function useHistoryPanelKey(): void {
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.code !== 'KeyH' || !e.shiftKey || !e.altKey) return
            const primary = isApplePlatform() ? e.metaKey : e.ctrlKey
            if (!primary) return
            e.preventDefault()
            e.stopPropagation()
            globalStore.setTempReviewPanelOpen(!globalStore.tempReviewPanelOpen)
        }
        window.addEventListener('keydown', onKey, true)
        return () => window.removeEventListener('keydown', onKey, true)
    }, [])
}

/** The chord as the platform writes it, for tooltips. */
export function historyKeyLabel(): string {
    return isApplePlatform() ? '⌘⇧⌥H' : 'Ctrl+Shift+Alt+H'
}
