/**
 * The follower against two real engines: an "agent" workbook writes a
 * session log the way logisheets-mcp does, and a Follower keeps a second
 * workbook in step with it, read-only.
 */

import {describe, expect, it} from 'vitest'
import {
    Follower,
    FOLLOW_PROTOCOL,
    historyMark,
    stepCheck,
    type FollowClient,
    type FollowRecord,
    type FollowSessionInfo,
    type FollowSource,
    type FollowStep,
    type FollowTransaction,
} from 'logisheets-core'
import {SpreadsheetRuntime, type Workbook} from './index.js'

const ENGINE = '1.20.0'

const input = (row: number, col: number, content: string) => ({
    type: 'cellInput',
    value: {sheetIdx: 0, row, col, content},
})

const tx = (...payloads: unknown[]): FollowTransaction => ({
    payloads,
    undoable: true,
    temp: false,
})

const client = (wb: Workbook) => wb.client as unknown as FollowClient

/** A session directory in memory, written the way the MCP server writes one. */
class Session implements FollowSource {
    readonly files = new Map<string, Uint8Array>()
    private log = ''
    private seq = 0

    /** Begins, as the MCP's log does, with the workbook it starts from. */
    constructor(agent: Workbook, info: Partial<FollowSessionInfo> = {}) {
        const header: FollowSessionInfo = {
            protocol: FOLLOW_PROTOCOL,
            session: 's1',
            author: 'ai:test-agent',
            engine: ENGINE,
            server: '0.0.0',
            pid: 1,
            startedAt: 0,
            ...info,
        }
        this.files.set(
            'session.json',
            new TextEncoder().encode(JSON.stringify(header))
        )
        this.files.set('base-1.xlsx', agent.save())
        this.append({op: 'reset', base: 'base-1.xlsx'} as FollowRecord)
    }

    async read(file: string, offset: number): Promise<Uint8Array> {
        return (this.files.get(file) ?? new Uint8Array()).slice(offset)
    }

    /** The agent runs one tool call: its transactions, then the check. */
    async step(
        agent: Workbook,
        tool: string,
        intent: string,
        txs: FollowTransaction[]
    ): Promise<void> {
        const c = client(agent)
        const mark = await historyMark(c)
        for (const t of txs)
            await c.handleTransactionWithKey({key: '-', transaction: t})
        const step: FollowStep = {
            seq: ++this.seq,
            at: 1000 + this.seq,
            tool,
            intent,
            ops: txs.map((t) => ({op: 'tx' as const, tx: t})),
            check: await stepCheck(c, mark),
        }
        this.append(step)
    }

    append(r: FollowRecord | Omit<FollowRecord, 'seq' | 'at'>): void {
        const full =
            'seq' in r ? r : {...r, seq: ++this.seq, at: 1000 + this.seq}
        this.log += JSON.stringify(full) + '\n'
        this.flush()
    }

    /** Write half a line, as a reader polling mid-append would see. */
    appendPartial(text: string): void {
        this.log += text
        this.flush()
    }

    /** Forget every record, the starting reset included. */
    dropLog(): void {
        this.log = ''
        this.flush()
    }

    private flush(): void {
        this.files.set('steps.jsonl', new TextEncoder().encode(this.log))
    }
}

function follower(
    session: Session,
    runtime: SpreadsheetRuntime,
    engine = ENGINE
) {
    let wb: Workbook | undefined
    const states = new Map<string, string>()
    const f = new Follower(
        session,
        {
            open: async (base, name) => {
                if (wb !== undefined) runtime.close(wb)
                wb = runtime.loadWorkbookFromBytes(base, name)
                return {client: client(wb)}
            },
            setCraftState: (id, json) => void states.set(id, json),
        },
        {engine, key: 'follower-key'}
    )
    return {f, wb: () => wb!, states}
}

describe('Follower', () => {
    it('replays a session into an identical workbook, one history step per call', async () => {
        const runtime = new SpreadsheetRuntime()
        const agent = runtime.createWorkbook()
        const session = new Session(agent)
        const {f, wb} = follower(session, runtime)
        expect((await f.start()).state).toEqual({kind: 'following'})

        await session.step(agent, 'set_cells', 'Lay out the inputs', [
            tx(input(0, 0, '2')),
            tx(input(1, 0, '3')),
        ])
        await session.step(agent, 'set_cells', 'Multiply them', [
            tx(input(2, 0, '=A1*A2')),
        ])
        session.append({
            seq: 99,
            at: 0,
            tool: 'remember',
            ops: [{op: 'craftState', craftId: 'demo', json: '{"n":1}'}],
        } as FollowStep)

        const status = await f.poll()
        expect(status.state).toEqual({kind: 'following'})
        expect(status.applied).toBe(3)
        expect(wb().getValue(0, 2, 0)).toEqual({type: 'number', value: 6})
        expect(Buffer.from(wb().save())).toEqual(Buffer.from(agent.save()))

        const h = (await wb().client.getHistory()) as unknown as {
            entries: Array<{
                step: {
                    meta: {author: string; label: string; description?: string}
                }
            }>
        }
        expect(h.entries.map((e) => e.step.meta.label)).toEqual([
            'set_cells',
            'set_cells',
        ])
        expect(h.entries[0]!.step.meta).toMatchObject({
            author: 'ai:test-agent',
            description: 'Lay out the inputs',
        })
        runtime.closeAll()
    })

    it('keeps the followed workbook read-only to everyone but itself', async () => {
        const runtime = new SpreadsheetRuntime()
        const agent = runtime.createWorkbook()
        const session = new Session(agent)
        const {f, wb} = follower(session, runtime)
        await f.start()
        await session.step(agent, 'set_cells', 'One', [tx(input(0, 0, '1'))])
        await f.poll()

        // The host's own, un-keyed client: what the app's UI writes through.
        const c = wb().client as unknown as {
            handleTransaction(p: {
                transaction: FollowTransaction
            }): Promise<unknown>
            undo(): Promise<unknown>
        }
        const refused = (await c.handleTransaction({
            transaction: tx(input(0, 0, 'mine')),
        })) as {
            status: {type: string}
            errorMessage?: string
        }
        expect(refused.status.type).toBe('err')
        expect(refused.errorMessage).toMatch(/read-only while it follows/)
        expect(await c.undo()).toBe(false)
        expect(wb().getValue(0, 0, 0)).toEqual({type: 'number', value: 1})

        // Stopping hands the workbook back as an ordinary one.
        await f.release()
        const ok = (await c.handleTransaction({
            transaction: tx(input(0, 0, 'mine')),
        })) as {
            status: {type: string}
        }
        expect(ok.status.type).toBe('ok')
        runtime.closeAll()
    })

    it('waits while an earlier version is on show, then catches up', async () => {
        const runtime = new SpreadsheetRuntime()
        const agent = runtime.createWorkbook()
        const session = new Session(agent)
        const {f, wb} = follower(session, runtime)
        await f.start()
        await session.step(agent, 'set_cells', 'One', [tx(input(0, 0, '1'))])
        await f.poll()

        await wb().client.viewVersion({step: 0})
        await session.step(agent, 'set_cells', 'Two', [tx(input(1, 0, '2'))])
        await session.step(agent, 'set_cells', 'Three', [tx(input(2, 0, '3'))])
        expect((await f.poll()).state).toEqual({kind: 'waiting', queued: 2})
        const history = async () =>
            (
                (await wb().client.getHistory()) as unknown as {
                    entries: unknown[]
                }
            ).entries.length
        expect(await history()).toBe(1)

        await wb().client.viewVersion({})
        expect((await f.poll()).state).toEqual({kind: 'following'})
        expect(await history()).toBe(3)
        expect(Buffer.from(wb().save())).toEqual(Buffer.from(agent.save()))
        runtime.closeAll()
    })

    it('reads only whole lines, and starts over when the agent opens a file', async () => {
        const runtime = new SpreadsheetRuntime()
        const agent = runtime.createWorkbook()
        const session = new Session(agent)
        const {f, wb} = follower(session, runtime)
        await f.start()
        await session.step(agent, 'set_cells', 'Scratch', [
            tx(input(0, 0, 'x')),
        ])

        // The agent opens a file it made elsewhere.
        const other = runtime.createWorkbook()
        await client(other).handleTransactionWithKey({
            key: '-',
            transaction: tx(input(5, 5, 'base')),
        })
        session.files.set('base-2.xlsx', other.save())
        session.append({op: 'reset', base: 'base-2.xlsx'} as FollowRecord)
        await session.step(other, 'set_cells', 'After opening', [
            tx(input(6, 5, 'next')),
        ])
        session.appendPartial('{"seq": 50, "at"')

        const status = await f.poll()
        expect(status.state).toEqual({kind: 'following'})
        expect(status.applied).toBe(1)
        expect(Buffer.from(wb().save())).toEqual(Buffer.from(other.save()))
        runtime.closeAll()
    })

    it('stops when the workbook no longer matches the agent’s', async () => {
        const runtime = new SpreadsheetRuntime()
        const agent = runtime.createWorkbook()
        const session = new Session(agent)
        const {f} = follower(session, runtime)
        await f.start()
        await session.step(agent, 'set_cells', 'Real', [tx(input(0, 0, '5'))])
        const text = new TextDecoder().decode(session.files.get('steps.jsonl'))
        session.files.set(
            'steps.jsonl',
            new TextEncoder().encode(
                text.replace('"content":"5"', '"content":"6"')
            )
        )
        const status = await f.poll()
        expect(status.state.kind).toBe('stopped')
        runtime.closeAll()
    })

    it('stops on a log that does not say where it started', async () => {
        const runtime = new SpreadsheetRuntime()
        const session = new Session(runtime.createWorkbook())
        session.dropLog()
        session.append({
            seq: 9,
            at: 0,
            tool: 'set_cells',
            ops: [{op: 'tx', tx: tx(input(0, 0, '1'))}],
        } as FollowStep)
        const {f} = follower(session, runtime)
        const status = await f.start()
        expect(status.state).toMatchObject({kind: 'stopped'})
        runtime.closeAll()
    })

    it('refuses a session from another engine, and notices the end', async () => {
        const runtime = new SpreadsheetRuntime()
        const old = follower(
            new Session(runtime.createWorkbook(), {engine: '1.19.4'}),
            runtime
        )
        const refused = await old.f.start()
        expect(refused.state.kind).toBe('stopped')
        if (refused.state.kind === 'stopped')
            expect(refused.state.reason).toMatch(/1\.19\.4/)

        const session = new Session(runtime.createWorkbook())
        const {f} = follower(session, runtime)
        await f.start()
        session.append({op: 'end', reason: 'shutdown'} as FollowRecord)
        expect((await f.poll()).state).toEqual({
            kind: 'ended',
            reason: 'shutdown',
        })
        runtime.closeAll()
    })
})
