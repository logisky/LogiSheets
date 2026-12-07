import type {SelectedData} from 'logisheets-engine'

/**
 * The one "nothing selected" value used while selection is suppressed.
 *
 * Must be a single object: the view syncs selection to the engine by IDENTITY,
 * and the engine echoes every selection it is given back as a change. A fresh
 * `{source: 'none'}` per call reads as a new selection each time, so
 * suppression fed itself until React gave up ("Maximum update depth
 * exceeded" the moment a craft that suppresses selection opened).
 */
export const NO_SELECTION: SelectedData = {source: 'none'}

/**
 * The selection state after `incoming` arrives.
 *
 * Not suppressed: `incoming`, as is. Suppressed: `prev` when it is already
 * empty (the same object, so neither React nor the identity sync sees a
 * change), otherwise {@link NO_SELECTION}.
 */
export function nextSelection(
    prev: SelectedData,
    incoming: SelectedData,
    suppressed: boolean
): SelectedData {
    if (!suppressed) return incoming
    return prev.source === 'none' ? prev : NO_SELECTION
}
