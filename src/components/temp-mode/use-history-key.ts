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
 * Opening hands the keyboard to the timeline (↑/↓ walk the versions), so
 * history can be read without the mouse; closing gives it back to the grid
 * when the panel had it — `focusGrid` — rather than leave it on nothing.
 *
 * Matched on `code`, not `key`: with ⌥ held macOS types `Ó` for H.
 */
export function useHistoryPanelKey(focusGrid: () => void): void {
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.code !== 'KeyH' || !e.shiftKey || !e.altKey) return
            const primary = isApplePlatform() ? e.metaKey : e.ctrlKey
            if (!primary) return
            e.preventDefault()
            e.stopPropagation()
            if (globalStore.tempReviewPanelOpen) {
                const doc = (e.target as Node | null)?.ownerDocument
                const inPanel = doc?.activeElement?.closest(
                    '[data-testid="temp-review-panel"]'
                )
                globalStore.setTempReviewPanelOpen(false)
                if (inPanel) focusGrid()
            } else {
                globalStore.setTempReviewPanelOpen(true)
                globalStore.focusHistory()
            }
        }
        window.addEventListener('keydown', onKey, true)
        return () => window.removeEventListener('keydown', onKey, true)
    }, [focusGrid])
}

/** The chord as the platform writes it, for tooltips. */
export function historyKeyLabel(): string {
    return isApplePlatform() ? '⌘⇧⌥H' : 'Ctrl+Shift+Alt+H'
}
