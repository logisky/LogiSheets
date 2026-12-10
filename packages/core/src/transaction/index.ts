// Transaction construction — the engine-neutral core of building an edit
// transaction. The browser app wraps this with a store-bound `tx()` that
// supplies the temp-mode flag; the Node runtime builds transactions directly.

import type {Transaction, Payload} from 'logisheets-web'

export type {Transaction, Payload}

/**
 * Who made a temp-branch step and what it was, for the temp-mode review list.
 * `author` is `"user"`, `"ai"` or `"craft:<id>"` by convention; absent reads
 * as the user. Meaningless on a non-temp transaction, so it is dropped there.
 */
export interface StepMeta {
    author?: string
    label?: string
}

/**
 * Build a {@link Transaction}. `temp` is explicit here — the host decides
 * where it comes from (the App reads its global temp-mode toggle; a runtime
 * passes false). This keeps the construction logic free of any store.
 */
export function makeTransaction(
    payloads: readonly Payload[],
    undoable: boolean,
    temp: boolean,
    meta: StepMeta = {}
): Transaction {
    if (!temp) return {payloads, undoable, temp}
    return {payloads, undoable, temp, ...definedOnly(meta)}
}

function definedOnly(meta: StepMeta): StepMeta {
    const out: StepMeta = {}
    if (meta.author !== undefined) out.author = meta.author
    if (meta.label !== undefined) out.label = meta.label
    return out
}
