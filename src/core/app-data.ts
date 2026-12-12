// Reading the host's own AppData entry (`logisheets`) back out of an opened
// workbook. Kept out of the toolbar so the format rules are testable.
//
// Formats, newest first:
// - Envelope: a JSON object with a numeric `version`, `blockManager` (the
//   BlockManager's own payload string), `craftInteractions` and `craftStates`.
//   This is what the app's own save writes.
// - Legacy: the raw BlockManager JSON string, written before the envelope.
// - Empty: a file saved headless with `wb.save('')` stores an entry whose data
//   is the empty string. That means "no host data", not a broken file.
//
// None of this is the workbook itself: the cells, blocks and schemas are
// already loaded by the time this runs. So an entry that cannot be read is
// reported (the caller warns) but never fails the open.

export const HOST_APP_DATA_NAME = 'logisheets'

export interface AppDataEntry {
    name: string
    data: string
}

export interface HostAppDataSinks {
    parseBlockManager(data: string): void
    loadInteractions(data: unknown): void
    loadCraftStates(data: unknown): void
}

export interface ApplyHostAppDataResult {
    /** An entry was present but could not be read; its data was dropped. */
    unreadable: boolean
}

export function applyHostAppData(
    entries: readonly AppDataEntry[],
    sinks: HostAppDataSinks
): ApplyHostAppDataResult {
    let unreadable = false
    for (const d of entries) {
        if (d.name !== HOST_APP_DATA_NAME) continue
        if (typeof d.data !== 'string' || d.data.trim() === '') continue
        try {
            applyOne(d.data, sinks)
        } catch {
            unreadable = true
        }
    }
    return {unreadable}
}

function applyOne(data: string, sinks: HostAppDataSinks): void {
    let parsed: unknown
    try {
        parsed = JSON.parse(data)
    } catch {
        // Not JSON at all. The legacy path would only throw the same error.
        throw new Error('host AppData is not JSON')
    }
    if (
        parsed &&
        typeof parsed === 'object' &&
        typeof (parsed as {version?: unknown}).version === 'number'
    ) {
        const envelope = parsed as {
            blockManager?: unknown
            craftInteractions?: unknown
            craftStates?: unknown
        }
        if (
            typeof envelope.blockManager === 'string' &&
            envelope.blockManager.trim() !== ''
        ) {
            sinks.parseBlockManager(envelope.blockManager)
        }
        sinks.loadInteractions(envelope.craftInteractions)
        sinks.loadCraftStates(envelope.craftStates)
        return
    }
    sinks.parseBlockManager(data)
}
