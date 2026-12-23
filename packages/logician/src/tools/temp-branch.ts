/**
 * Temp mode, and how the agent writes into it.
 *
 * The engine keeps exactly ONE temp branch per workbook (`Controller.
 * temp_status`), and it is a review workspace: every transaction written
 * while it is open is a step that a person accepts (commit), cuts back
 * (rollback to an earlier step) or throws away (discard). Two rules follow,
 * and everything in this module is one of them:
 *
 *   - **A write made while the branch is open joins it.** The engine refuses
 *     a non-temp transaction while a branch is open, so the agent's writes go
 *     onto the branch as `author: 'ai'` steps instead — they are reviewed
 *     with everything else, never applied around the reviewer.
 *   - **The agent never ends the branch.** Committing or discarding is the
 *     reviewer's call. A tool that needs a scratch space of its own (a dry
 *     run, a goal-seek probe) puts its steps on the branch and cuts back to
 *     exactly where it found it — see {@link withTempBranch}.
 *
 * Whether the agent should OPEN temp mode for its own edits (rather than
 * write them straight to the workbook) is the host's choice; see
 * {@link reviewingClient}.
 */

import {isErrorMessage} from 'logisheets-web/pure'
import type {
    ActionEffect,
    Client,
    EditPayload,
    Transaction,
} from 'logisheets-web/pure'
import {WorkbookOps} from 'logisheets-core'
import {transactionFailure} from './effect.js'

/** The step author the agent writes as. */
export const AI_AUTHOR = 'ai'

/**
 * Is a temp branch open on this workbook right now?
 *
 * Returns `undefined` when the client cannot answer — an older
 * `logisheets-web` that predates the `isInTempMode` RPC. Callers treat that
 * as "no": such an engine also predates the refusal, so a plain write is
 * still what it expects.
 */
export async function tempBranchIsOpen(
    client: Client
): Promise<boolean | undefined> {
    const probe = (client as Partial<Client>).isInTempMode
    if (typeof probe !== 'function') return undefined
    const res = await client.isInTempMode()
    if (isErrorMessage(res)) return undefined
    return res
}

/**
 * The one write path of the agent's tools: apply `payloads` as a single
 * transaction and throw on an RPC failure or an engine rejection (with the
 * engine's reason, addressed to the model).
 *
 * While temp mode is open the transaction becomes an `ai` step on the branch,
 * so the reviewer can tell it apart from their own edits. Otherwise it is an
 * ordinary committed write — unless the host wrapped the client with
 * {@link reviewingClient}, which routes it into temp mode first and names the
 * step after the tool being run.
 *
 * `label` names the write in an error only. It is not the step's name: a
 * built-in tool has nothing to say about its step that the tool's own name
 * does not, so it leaves that to {@link reviewingClient}.
 */
export async function commitPayloads(
    client: Client,
    payloads: EditPayload[],
    label: string,
    undoable = true
): Promise<ActionEffect> {
    const temp = (await tempBranchIsOpen(client)) === true
    // Signed whether or not it is reviewed: the author is also what a block
    // this write creates records as its maker.
    const tx: Transaction = {
        payloads,
        undoable,
        temp,
        meta: {author: AI_AUTHOR},
    }
    const result = await client.handleTransaction({transaction: tx})
    if (isErrorMessage(result)) throw new Error(`${label}: ${result.msg}`)
    if (result.status.type === 'err') throw transactionFailure(label, result)
    return result
}

/**
 * A `WorkbookOps` for an agent tool: while temp mode is open its
 * transactions are `ai` steps on the branch; otherwise ordinary writes.
 * `label` is kept for callers and names nothing on the branch (see
 * {@link commitPayloads}). (Under {@link reviewingClient} they are routed into temp
 * mode either way.)
 */
export async function agentOps(
    client: Client,
    label: string
): Promise<WorkbookOps> {
    const temp = (await tempBranchIsOpen(client)) === true
    return new WorkbookOps(
        client,
        () => temp,
        () => ({author: AI_AUTHOR})
    )
}

export interface ReviewOptions {
    /**
     * Whether the agent's edits should go through temp mode even when it is
     * not open yet — i.e. the user wants to review what the agent does before
     * it lands. Read on every write, so a host toggle takes effect mid-turn.
     */
    review: () => boolean
    /**
     * The step's name when the write does not name it: the tool's full id,
     * `<namespace>__<name>`, which the review list turns into a craft tool's
     * `@title`.
     */
    label: string
    /**
     * What the step was for when the write does not say: the `intent` the
     * model gave with this tool call.
     */
    description?: string
}

/**
 * Wrap a workbook client so that every transaction the agent's tools send —
 * through {@link commitPayloads}, through logisheets-core's `WorkbookOps`,
 * or any future path — is written as an `ai` step on the temp branch when
 * the host wants edits reviewed or a branch is already open. Reviewed or not,
 * the write is signed, so the history and the blocks it creates say who.
 *
 * Doing this at the client, not in each tool, is the point: there is exactly
 * one place an agent write can slip past review, and it is here.
 */
export function reviewingClient(client: Client, opts: ReviewOptions): Client {
    const handleTransaction: Client['handleTransaction'] = async (
        params,
        bookId
    ) => {
        const tx = params.transaction
        const temp =
            tx.temp ||
            opts.review() ||
            (await tempBranchIsOpen(client)) === true
        // The writer's own name and description for its step win — a craft
        // tool knows that this write was "Deal round 3"; the host only fills
        // what the writer left out.
        const meta = tx.meta ?? {}
        const transaction: Transaction = {
            ...tx,
            temp,
            meta: {
                ...meta,
                author: meta.author ?? AI_AUTHOR,
                label: meta.label ?? opts.label,
                description: meta.description ?? opts.description,
            },
        }
        return client.handleTransaction({...params, transaction}, bookId)
    }
    return new Proxy(client, {
        get(target, prop, receiver) {
            if (prop === 'handleTransaction') return handleTransaction
            const v: unknown = Reflect.get(target, prop, receiver)
            return typeof v === 'function' ? v.bind(target) : v
        },
    })
}

/** How many live steps the open branch has; `undefined` when none is open. */
async function liveStepCount(client: Client): Promise<number | undefined> {
    if ((await tempBranchIsOpen(client)) !== true) return undefined
    const steps = await client.getTempSteps()
    if (isErrorMessage(steps)) {
        throw new Error(`could not read the temp branch: ${steps.msg}`)
    }
    return steps.length
}

/**
 * Run `body` against a scratch state and leave the workbook exactly as it
 * was found.
 *
 * With no branch open, it opens one and discards it afterwards. With a
 * branch open — the user is reviewing in temp mode — it writes onto that
 * branch and then cuts back to the step count it found, so the reviewer's
 * steps are untouched and the probe leaves no step behind. It used to refuse
 * outright in that case, which made dry runs unavailable exactly when the
 * user was being careful.
 *
 * `what` names the caller in errors (e.g. `'preview_changes'`).
 */
export async function withTempBranch<T>(
    client: Client,
    what: string,
    body: () => Promise<T>
): Promise<T> {
    const keep = await liveStepCount(client)

    // The body's outcome is held rather than rethrown from a `finally`, so a
    // failing cleanup cannot swallow the error that explains the failure.
    let outcome: {ok: true; value: T} | {ok: false; error: unknown}
    try {
        outcome = {ok: true, value: await body()}
    } catch (error) {
        outcome = {ok: false, error}
    }

    // A cleanup that fails leaves the probe's writes as the live state — the
    // exact opposite of what a dry run promises — so its result is checked.
    // (The engine's RPC was once named `cleanTempStatus` while the client
    // said `cleanupTempStatus`; on a host that forwards names verbatim every
    // dry run silently committed itself.)
    const cleaned =
        keep === undefined
            ? await client.cleanupTempStatus()
            : await client.rollbackTempStatus({keep})
    if (isErrorMessage(cleaned)) {
        // Of the two failures this is the one the user has to hear about: the
        // other merely didn't finish, this one changed the workbook.
        const also = outcome.ok
            ? ''
            : ` The run itself also failed: ${errorText(outcome.error)}`
        throw new Error(
            `${what} could not undo its scratch writes (${cleaned.msg}) — ` +
                `the workbook may now hold the values it wrote.${also}`
        )
    }

    if (!outcome.ok) throw outcome.error
    return outcome.value
}

function errorText(e: unknown): string {
    return e instanceof Error ? e.message : String(e)
}
