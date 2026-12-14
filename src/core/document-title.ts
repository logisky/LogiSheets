import {isTauri, tauriInvoke} from './tauri'

const APP = 'LogiSheets'

let current = ''

/** The workbook's name as last shown — what a saved file is called. */
export function documentName(): string {
    return current
}

/**
 * Show the workbook's name where a desktop app shows it — the window title
 * (the browser tab on the web), as `Name - LogiSheets`. The toolbar no
 * longer carries it; renaming lives in the File menu.
 */
export function showDocumentName(name: string): void {
    current = name.trim()
    const title = name.trim() ? `${name.trim()} - ${APP}` : APP
    document.title = title
    // Tauri does not follow `document.title`; the window plugin's command is
    // what `getCurrentWindow().setTitle` would call (see capabilities).
    if (isTauri())
        void tauriInvoke('plugin:window|set_title', {
            label: 'main',
            value: title,
        }).catch(() => {})
}
