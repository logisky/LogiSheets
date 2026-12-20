// Following an agent's session: replaying, read-only, the edits a
// logisheets-mcp server running elsewhere makes to its workbook.
//
// The MCP server (`--follow`) writes one directory per session:
//
//   session.json   who is working, and with which engine (FollowSessionInfo)
//   steps.jsonl    one record per line, appended as each tool call completes
//   base-<n>.xlsx  the file the agent opened, to start again from
//   snap-<n>.xlsx  a full copy every 50 steps
//
// This module is the follower's half: the record shapes, the replay of one
// step, the check that proves both ends still hold the same workbook, and a
// `Follower` that reads a session and keeps a workbook in step with it. It
// has no I/O of its own — the host says how to read a session file and how
// to open a workbook — so the desktop app and a Node test drive the same code.
//
// The followed workbook is the agent's: its owner sees it, never edits it.
// The follower holds the engine's write lock, so every write from the host's
// own UI is refused, and replays with the lock's key.
//
// The format must stay in step with logisheets-mcp's follow-replay.ts, which
// writes it (FOLLOW_PROTOCOL guards the shape).

/** Bumped when a record shape changes in a way an older follower misreads. */
export const FOLLOW_PROTOCOL = 1

/**
 * A transaction as the engine takes it. Payloads are passed through
 * untouched; the follower never needs to understand them, only to apply them
 * in order.
 */
export interface FollowTransaction {
    payloads: readonly unknown[]
    undoable: boolean
    temp: boolean
    meta?: {
        author?: string
        label?: string
        description?: string
        at?: number
    }
    amend?: boolean
}

/** One thing a tool call did to the workbook, in the order it did it. */
export type FollowOp =
    | {op: 'tx'; tx: FollowTransaction}
    | {op: 'undo'}
    | {op: 'redo'}
    /** A craft's opaque state, replaced whole. Not a transaction: craft
     *  state is a side channel the engine neither records nor undoes. */
    | {op: 'craftState'; craftId: string; json: string}

/**
 * What both ends compute after a step to prove they agree: a digest of what
 * the step changed, from the change records the engine keeps as it executes,
 * so the cost follows the size of the step, not of the workbook. Counters
 * (`getVersion`, the revision) are no use: one tool call may be several undo
 * steps for the agent and is one amended step here.
 */
export interface FollowCheck {
    /** Changed cells, lines, blocks and properties, in all. */
    changes: number
    /** FNV-1a over the canonical change list. */
    hash: string
}

/** One completed tool call that changed the workbook. */
export interface FollowStep {
    seq: number
    /** Milliseconds since the epoch, when the call finished. */
    at: number
    /** The tool's name as the agent called it. */
    tool: string
    /** The agent's one sentence on what the call was for. */
    intent?: string
    /** The call failed after some of its writes landed; they are replayed
     *  all the same, since the agent's workbook has them. */
    failed?: true
    ops: FollowOp[]
    /** Absent when the step undid or redid. */
    check?: FollowCheck
}

/** The agent opened another workbook: start again from `base`. */
export interface FollowReset {
    seq: number
    at: number
    op: 'reset'
    /** File name of the new starting point in the session directory. A new,
     *  empty workbook is a file too: a log always begins with a reset. */
    base: string
}

/** Nothing more will be written, and why. */
export interface FollowEnd {
    seq: number
    at: number
    op: 'end'
    reason: 'shutdown' | 'review'
}

/** A periodic full copy, to restart a follower that lost step. */
export interface FollowSnapshot {
    seq: number
    at: number
    op: 'snapshot'
    /** File name in the session directory. Taken after step `seq - 1`. */
    file: string
}

export type FollowRecord = FollowStep | FollowReset | FollowEnd | FollowSnapshot

export function isFollowStep(r: FollowRecord): r is FollowStep {
    return !('op' in r)
}

/** The `session.json` header. */
export interface FollowSessionInfo {
    protocol: number
    session: string
    /** Who the steps are signed by: `ai:<host name>`. */
    author: string
    /** The logisheets-runtime version that produced the transactions. */
    engine: string
    server: string
    pid: number
    startedAt: number
}

/**
 * The slice of the engine client following needs. Structural on purpose: the
 * browser worker's client and the Node runtime's both satisfy it.
 */
export interface FollowClient {
    handleTransactionWithKey(params: {
        key: string
        transaction: FollowTransaction
    }): Promise<unknown>
    undoWithKey(params: {key: string}): Promise<unknown>
    redoWithKey(params: {key: string}): Promise<unknown>
    setWriteLock(params: {key?: string}): Promise<unknown>
    getHistory(): Promise<unknown>
    getHistoryChanges(params: {from: number; to: number}): Promise<unknown>
}

// --- the check -------------------------------------------------------------

interface HistoryInfoLike {
    entries: ReadonlyArray<{step: {id: number}}>
    cursor: number
    head: number
    viewing?: number | null
}

function asHistory(v: unknown): HistoryInfoLike {
    if (
        typeof v !== 'object' ||
        v === null ||
        !Array.isArray((v as HistoryInfoLike).entries)
    ) {
        throw new Error(`could not read the history: ${JSON.stringify(v)}`)
    }
    return v as HistoryInfoLike
}

/**
 * The newest step id in effect: take it before a step, and the step's own
 * history entries are exactly those with a larger id afterwards.
 */
export async function historyMark(client: FollowClient): Promise<number> {
    const h = asHistory(await client.getHistory())
    let max = 0
    for (const e of h.entries.slice(0, h.cursor)) max = Math.max(max, e.step.id)
    return max
}

/** Whether an earlier version is on show, which refuses every write. */
export async function isViewingHistory(client: FollowClient): Promise<boolean> {
    const h = asHistory(await client.getHistory())
    return h.viewing !== undefined && h.viewing !== null
}

/**
 * The check for everything recorded since `mark` (see {@link historyMark}).
 * A step that recorded no history yields an empty check, which both ends
 * agree on.
 */
export async function stepCheck(
    client: FollowClient,
    mark: number
): Promise<FollowCheck> {
    const h = asHistory(await client.getHistory())
    const fresh = h.entries
        .slice(0, h.cursor)
        .map((e) => e.step.id)
        .filter((id) => id > mark)
    if (fresh.length === 0) return {changes: 0, hash: fnv1a('')}
    const diff = (await client.getHistoryChanges({
        from: Math.min(...fresh),
        to: Math.max(...fresh),
    })) as Record<string, unknown>
    if (typeof diff.msg === 'string') {
        throw new Error(`could not read the step's changes: ${diff.msg}`)
    }
    let changes = 0
    for (const k of ['cells', 'lines', 'blocks', 'props']) {
        const list = diff[k]
        if (Array.isArray(list)) changes += list.length
    }
    return {changes, hash: fnv1a(canonical(diff))}
}

/** Keys that number steps: local to each engine's history, so left out. */
const STEP_KEYS: ReadonlySet<string> = new Set([
    'step',
    'steps',
    'stepIds',
    'writes',
    'viewedStep',
])

/** JSON with sorted keys and step numbering removed. */
function canonical(v: unknown): string {
    if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
    if (typeof v === 'object' && v !== null) {
        const keys = Object.keys(v)
            .filter((k) => !STEP_KEYS.has(k))
            .sort()
        return `{${keys
            .map(
                (k) =>
                    `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`
            )
            .join(',')}}`
    }
    return JSON.stringify(v) ?? 'null'
}

/** 64-bit FNV-1a, as hex: a check, not a signature. */
function fnv1a(s: string): string {
    let h = 0xcbf29ce484222325n
    const prime = 0x100000001b3n
    const mask = 0xffffffffffffffffn
    for (let i = 0; i < s.length; i++) {
        h ^= BigInt(s.charCodeAt(i))
        h = (h * prime) & mask
    }
    return h.toString(16).padStart(16, '0')
}

// --- replay ----------------------------------------------------------------

export type ReplayOutcome =
    | {ok: true}
    /** The follower no longer holds what the agent holds. */
    | {ok: false; reason: string}

function rejected(effect: unknown): string | undefined {
    if (typeof effect !== 'object' || effect === null) return undefined
    const e = effect as {
        msg?: unknown
        status?: {type?: unknown}
        errorMessage?: unknown
    }
    if (typeof e.msg === 'string') return e.msg
    if (e.status?.type === 'err') {
        return typeof e.errorMessage === 'string'
            ? e.errorMessage
            : 'the engine refused the transaction'
    }
    return undefined
}

/**
 * Apply one step to the followed workbook, as one history step, past the
 * write lock with `key`.
 *
 * The first transaction is signed with the step's author, tool and intent —
 * the line the history shows. Every later one is amended into it, so one
 * tool call is one step to browse. A non-undoable write is never amended
 * (that would make it undoable). `craftState` ops go to `setCraftState`.
 */
export async function replayStep(
    client: FollowClient,
    step: FollowStep,
    opts: {
        author: string
        key: string
        setCraftState?: (craftId: string, json: string) => void | Promise<void>
    }
): Promise<ReplayOutcome> {
    const {author, key} = opts
    const mark = await historyMark(client)
    const meta: NonNullable<FollowTransaction['meta']> = {
        author,
        label: step.tool,
        ...(step.intent !== undefined ? {description: step.intent} : {}),
        at: step.at,
    }
    let signed = false
    for (const op of step.ops) {
        if (op.op === 'tx') {
            const transaction: FollowTransaction = !op.tx.undoable
                ? {
                      ...op.tx,
                      temp: false,
                      amend: false,
                      ...(signed ? {} : {meta}),
                  }
                : signed
                  ? {...op.tx, temp: false, amend: true}
                  : {...op.tx, temp: false, amend: false, meta}
            const why = rejected(
                await client.handleTransactionWithKey({key, transaction})
            )
            if (why !== undefined) {
                return {
                    ok: false,
                    reason: `step ${step.seq} (${step.tool}): ${why}`,
                }
            }
            if (op.tx.undoable) signed = true
        } else if (op.op === 'undo' || op.op === 'redo') {
            const done = await (op.op === 'undo'
                ? client.undoWithKey({key})
                : client.redoWithKey({key}))
            if (done !== true) {
                return {
                    ok: false,
                    reason: `step ${step.seq} (${step.tool}): ${op.op} had nothing to ${op.op}`,
                }
            }
            // A later write in the same step starts a step of its own.
            signed = false
        } else {
            await opts.setCraftState?.(op.craftId, op.json)
        }
    }
    if (step.check !== undefined) {
        const mine = await stepCheck(client, mark)
        if (mine.hash !== step.check.hash) {
            return {
                ok: false,
                reason: `step ${step.seq} (${step.tool}) changed ${mine.changes} things here and ${step.check.changes} in the agent's workbook`,
            }
        }
    }
    return {ok: true}
}

/**
 * Split newly read log text into complete records and the unfinished tail.
 * The writer appends whole lines, but a reader polling mid-write may see half
 * of one; that half is kept for the next read.
 */
export function parseFollowLog(text: string): {
    records: FollowRecord[]
    rest: string
} {
    const end = text.lastIndexOf('\n')
    if (end < 0) return {records: [], rest: text}
    const records = text
        .slice(0, end)
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l) as FollowRecord)
    return {records, rest: text.slice(end + 1)}
}

/**
 * Whether a follower on engine `mine` may replay transactions made by
 * engine `theirs`: same major and minor. Transactions are not promised to
 * mean the same thing across minor versions.
 */
export function enginesCompatible(mine: string, theirs: string): boolean {
    const mm = (v: string) => v.split('.').slice(0, 2).join('.')
    return mm(mine) === mm(theirs)
}

// --- the follower ----------------------------------------------------------

/** How the follower reads a session's files. Scoped to one session. */
export interface FollowSource {
    /** `file`'s bytes from `offset` on; empty when there are none yet. */
    read(file: string, offset: number): Promise<Uint8Array>
}

/** What the host does for the follower. */
export interface FollowHost {
    /**
     * Replace the followed workbook with `base` (an .xlsx); resolve with its
     * client. The follower locks it.
     *
     * The client comes wrapped: engine clients are often a Proxy that answers
     * every property, `then` included, and a promise resolved with one never
     * settles.
     */
    open(base: Uint8Array, name: string): Promise<{client: FollowClient}>
    /** A craft's state changed. */
    setCraftState?(craftId: string, json: string): void | Promise<void>
}

export type FollowerState =
    | {kind: 'following'}
    /** An earlier version is on show; `queued` steps wait for the latest. */
    | {kind: 'waiting'; queued: number}
    /** The session ended; everything it wrote is applied. */
    | {kind: 'ended'; reason: FollowEnd['reason']}
    /** Stopped: the workbook no longer matches the agent's, or the log
     *  cannot be replayed here. Nothing more is applied. */
    | {kind: 'stopped'; reason: string}

export interface FollowerStatus {
    state: FollowerState
    /** The last step applied, if any. */
    last?: FollowStep
    /** Steps applied since the follower last started over. */
    applied: number
}

/**
 * Keeps one workbook in step with one session. Call {@link start} once, then
 * {@link poll} on a timer; each poll reads what the log gained and applies
 * it. Polls must not overlap (await each).
 */
export class Follower {
    private client: FollowClient | undefined
    private info: FollowSessionInfo | undefined
    private offset = 0
    private decoder = new TextDecoder()
    private pendingText = ''
    private queue: FollowRecord[] = []
    private status: FollowerStatus = {state: {kind: 'following'}, applied: 0}

    constructor(
        private readonly source: FollowSource,
        private readonly host: FollowHost,
        private readonly opts: {
            /** This host's engine version, to refuse a log it cannot replay. */
            engine: string
            /** Opens the write lock; random per follower. */
            key: string
        }
    ) {}

    get current(): FollowerStatus {
        return this.status
    }

    get session(): FollowSessionInfo | undefined {
        return this.info
    }

    /**
     * Read the session header, then whatever the log holds: its first record
     * opens the starting workbook. A refusal (another protocol, another
     * engine) comes back as a stopped status, before anything is opened.
     */
    async start(): Promise<FollowerStatus> {
        const info = JSON.parse(
            new TextDecoder().decode(await this.source.read('session.json', 0))
        ) as FollowSessionInfo
        this.info = info
        if (info.protocol !== FOLLOW_PROTOCOL) {
            return this.stop(
                `the session was written in follow format ${info.protocol}; this app reads ${FOLLOW_PROTOCOL}`
            )
        }
        if (!enginesCompatible(this.opts.engine, info.engine)) {
            return this.stop(
                `the session runs engine ${info.engine} and this app runs ${this.opts.engine}; update one of them to follow it`
            )
        }
        return this.poll()
    }

    /** Read what the log gained and apply as much of it as may be applied now. */
    async poll(): Promise<FollowerStatus> {
        const kind = this.status.state.kind
        if (kind === 'stopped' || kind === 'ended') return this.status
        const bytes = await this.source.read('steps.jsonl', this.offset)
        if (bytes.length > 0) {
            this.offset += bytes.length
            // A chunk can end inside a character as well as inside a line.
            const text =
                this.pendingText + this.decoder.decode(bytes, {stream: true})
            const {records, rest} = parseFollowLog(text)
            this.pendingText = rest
            this.queue.push(...records)
        }
        return this.drain()
    }

    /** Release the workbook: lift the lock so it can be edited as a copy. */
    async release(): Promise<void> {
        await this.client?.setWriteLock({})
        this.client = undefined
        if (this.status.state.kind !== 'stopped') {
            this.status = {
                ...this.status,
                state: {kind: 'stopped', reason: 'released'},
            }
        }
    }

    private async drain(): Promise<FollowerStatus> {
        while (this.queue.length > 0) {
            const record = this.queue[0]!
            const client = this.client
            if (isFollowStep(record)) {
                if (client === undefined) {
                    return this.stop(
                        'the session log does not say which workbook it started from'
                    )
                }
                // Wait rather than fail: the person is looking at an earlier
                // version, and every write is refused until they come back.
                if (await isViewingHistory(client)) {
                    const queued = this.queue.filter(isFollowStep).length
                    this.status = {
                        ...this.status,
                        state: {kind: 'waiting', queued},
                    }
                    return this.status
                }
                const out = await replayStep(client, record, {
                    author: this.info?.author ?? 'ai',
                    key: this.opts.key,
                    ...(this.host.setCraftState
                        ? {
                              setCraftState: (id, json) =>
                                  this.host.setCraftState!(id, json),
                          }
                        : {}),
                })
                if (!out.ok) return this.stop(out.reason)
                this.status = {
                    state: {kind: 'following'},
                    last: record,
                    applied: this.status.applied + 1,
                }
            } else if (record.op === 'reset') {
                await this.openBase(record.base)
            } else if (record.op === 'end') {
                this.queue.shift()
                this.status = {
                    ...this.status,
                    state: {kind: 'ended', reason: record.reason},
                }
                return this.status
            }
            // Snapshots are for restarting a follower that lost step; one
            // that is in step has nothing to do with them.
            this.queue.shift()
        }
        if (this.status.state.kind === 'waiting') {
            this.status = {...this.status, state: {kind: 'following'}}
        }
        return this.status
    }

    private async openBase(base: string): Promise<void> {
        const bytes = await this.source.read(base, 0)
        const {client} = await this.host.open(bytes, base)
        this.client = client
        await this.client.setWriteLock({key: this.opts.key})
        this.status = {state: {kind: 'following'}, applied: 0}
    }

    private stop(reason: string): FollowerStatus {
        this.status = {...this.status, state: {kind: 'stopped', reason}}
        return this.status
    }
}
