import {isErrorMessage, type ErrorMessage} from 'logisheets-web'
import type {Engine} from 'logisheets-engine'
import {
    getPersistentInteractions,
    getPersistentCraftStates,
} from 'logisheets-core'

const XLSX_MIME =
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/**
 * Write the workbook to `<fileName>.xlsx` and hand it to the user as a
 * download — the one implementation behind Save and the history panel's
 * "Save this version as".
 *
 * Without `step` the committed workbook is written: steps still pending in
 * temp mode are not in it, nor is an earlier version merely on show. With
 * `step` (a history step id, `0` for the start) the version right after that
 * step is written instead, and nothing on show changes. Either way the app
 * data — blocks, craft state — is today's: it is not part of the history.
 *
 * Returns the engine's refusal, if it refused, else `null`.
 */
export async function saveWorkbookFile(
    engine: Engine,
    fileName: string,
    step?: number
): Promise<ErrorMessage | null> {
    const envelope = JSON.stringify({
        version: 1,
        blockManager: engine.getBlockManager().getPersistentData([]),
        craftInteractions: getPersistentInteractions(),
        craftStates: getPersistentCraftStates(),
    })
    const res = await engine
        .getDataService()
        .getWorkbook()
        .save({appData: envelope, step})
    if (isErrorMessage(res)) return res
    // A refusal is an ErrorMessage; there is no status code to check (the
    // result lost its `code` in #510, and checking it threw on every save).
    const {data} = res
    // Vec<u8> from Rust arrives as a plain array (serde_wasm_bindgen).
    const bytes = Array.isArray(data) ? new Uint8Array(data) : data
    const url = URL.createObjectURL(new Blob([bytes], {type: XLSX_MIME}))
    const a = document.createElement('a')
    a.href = url
    a.download = `${fileName}.xlsx`
    a.click()
    URL.revokeObjectURL(url)
    return null
}
