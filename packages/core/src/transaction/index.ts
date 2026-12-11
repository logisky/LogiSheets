// Transaction construction — the engine-neutral core of building an edit
// transaction. The browser app wraps this with a store-bound `tx()` that
// supplies the temp-mode flag; the Node runtime builds transactions directly.

import type {Transaction, Payload} from 'logisheets-web'

export type {Transaction, Payload}

/**
 * Who made a temp-branch step, its name and what it was for, for the
 * temp-mode review list (see the engine's `StepMeta`). Meaningless on a
 * non-temp transaction, so it is dropped there.
 */
export type StepMeta = NonNullable<Transaction['meta']>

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
    const given = definedOnly(meta)
    return Object.keys(given).length > 0
        ? {payloads, undoable, temp, meta: given}
        : {payloads, undoable, temp}
}

function definedOnly(meta: StepMeta): StepMeta {
    const out: StepMeta = {}
    if (meta.author !== undefined) out.author = meta.author
    if (meta.label !== undefined) out.label = meta.label
    if (meta.description !== undefined) out.description = meta.description
    return out
}
