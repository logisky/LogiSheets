import {describe, expect, it} from 'vitest'
import type {Client} from 'logisheets-web/pure'
import {
    INTENT_PARAM,
    takeIntent,
    toLlmTool,
    ToolRegistry,
    type Tool,
    type ToolContext,
} from '../tool.js'
import {Agent, type LlmClient, type LlmResponse} from '../agent/loop.js'
import {MemoryConversationStore} from '../storage.js'
import {setCells} from './cells.js'
import {previewChanges} from './edit.js'
import {createPivot} from './builder.js'
import {commitPayloads, reviewingClient, withTempBranch} from './temp-branch.js'

/**
 * Temp mode is a review workspace. These tests pin its two rules as the agent
 * sees them: a write made while the branch is open joins it as an `ai` step
 * (the engine refuses a plain write there), and the agent never ends the
 * branch — a probe that needs scratch space cuts back to where it found it.
 */

/** One two-cell block, enough for a tool to resolve (block, row_key, field). */
const ORDERS_BLOCK = {
    sheetIdx: 0,
    sheetId: 7,
    blockId: 3,
    rowStart: 0,
    colStart: 0,
    rowCnt: 1,
    colCnt: 1,
    description: '',
    owner: 'watson',
    modifyPolicy: 'all',
    permissions: {},
    fieldRenders: [],
    cells: [],
    analyzedBy: [],
    schema: {
        name: 'orders',
        schemaType: 'row',
        keys: [{key: 'k1', idx: 0}],
        fields: [{field: 'qty', idx: 0, renderId: 'r'}],
        randomEntries: [],
    },
}

interface Meta {
    author?: string
    label?: string
    description?: string
}

interface Sent {
    temp: boolean
    meta?: Meta
}

interface Recorded {
    sent: Sent[]
    cleaned: number
    rolledBackTo: number[]
}

/**
 * A fake workbook with an engine-like temp branch: a temp write opens it and
 * adds a step, cleanup closes it, rollback cuts it. A plain write while it is
 * open is refused, as the real engine does.
 */
function client(
    opts: {steps?: number; legacy?: boolean; block?: boolean} = {}
) {
    const {legacy = false, block = false} = opts
    let steps: number | undefined = opts.steps
    const rec: Recorded = {sent: [], cleaned: 0, rolledBackTo: []}
    const base: Record<string, unknown> = {
        getAllBlocks: async () => (block ? [ORDERS_BLOCK] : []),
        getAllSheetInfo: async () => [{name: 'Sheet1'}],
        getCells: async () => [],
        getTempStatusChanges: async () => ({cells: []}),
        getTempSteps: async () =>
            Array.from({length: steps ?? 0}, (_, idx) => ({idx})),
        handleTransaction: async ({transaction}: {transaction: Sent}) => {
            const {temp, meta} = transaction
            rec.sent.push({temp, meta})
            if (!temp && steps !== undefined) {
                return {
                    status: {type: 'err', value: 1},
                    errorMessage:
                        'temp mode is open: this write was not applied.',
                }
            }
            if (temp) steps = (steps ?? 0) + 1
            return {status: {type: 'ok'}, taskIdx: [], asyncTasks: []}
        },
        cleanupTempStatus: async () => {
            rec.cleaned += 1
            steps = undefined
            return undefined
        },
        rollbackTempStatus: async ({keep}: {keep: number}) => {
            rec.rolledBackTo.push(keep)
            steps = keep === 0 ? undefined : keep
            return true
        },
    }
    // A host built against a `logisheets-web` older than the isInTempMode RPC
    // has no such method at all — that case must still work, not throw.
    if (!legacy) base.isInTempMode = async () => steps !== undefined
    return {client: base as unknown as Client, rec, steps: () => steps}
}

function ctxFor(c: Client): ToolContext {
    return {
        workbook: c,
        signal: new AbortController().signal,
        confirm: async () => true,
        log: () => {},
    }
}

const ONE_CELL = {sheetIdx: 0, cells: [{row: 0, col: 0, content: 1}]}

describe('commitPayloads', () => {
    it('writes directly when no branch is open', async () => {
        const {client: c, rec} = client()
        await commitPayloads(c, [], 'set_cells')
        expect(rec.sent).toEqual([{temp: false, meta: {author: 'ai'}}])
    })

    it('joins an open branch as an ai step', async () => {
        const {client: c, rec} = client({steps: 2})
        await commitPayloads(c, [], 'set_cells')
        // The label names the write in errors only; the step's name is the
        // host's to give (reviewingClient), from the tool being run.
        expect(rec.sent).toEqual([{temp: true, meta: {author: 'ai'}}])
    })

    it('writes directly when the client cannot answer', async () => {
        const {client: c, rec} = client({legacy: true})
        await commitPayloads(c, [], 'set_cells')
        expect(rec.sent).toEqual([{temp: false, meta: {author: 'ai'}}])
    })
})

describe('cell__set_cells', () => {
    it('lands on the user’s temp branch instead of being refused', async () => {
        const {client: c, rec, steps} = client({steps: 1})
        await setCells.handler(ONE_CELL, ctxFor(c))
        expect(rec.sent).toEqual([{temp: true, meta: {author: 'ai'}}])
        expect(steps()).toBe(2)
        expect(rec.cleaned).toBe(0)
    })
})

describe('reviewingClient', () => {
    it('routes a plain write into temp mode when review is on', async () => {
        const {client: c, rec, steps} = client()
        const wrapped = reviewingClient(c, {
            review: () => true,
            label: 'cell__set_cells',
        })
        await setCells.handler(ONE_CELL, ctxFor(wrapped))
        expect(rec.sent).toEqual([
            {
                temp: true,
                meta: {
                    author: 'ai',
                    label: 'cell__set_cells',
                    description: undefined,
                },
            },
        ])
        expect(steps()).toBe(1)
    })

    it('names a step after the tool and the model’s intent', async () => {
        const {client: c, rec} = client()
        const wrapped = reviewingClient(c, {
            review: () => true,
            label: 'cell__set_cells',
            description: 'Fill in the Q3 totals',
        })
        await setCells.handler(ONE_CELL, ctxFor(wrapped))
        expect(rec.sent[0].meta).toEqual({
            author: 'ai',
            label: 'cell__set_cells',
            description: 'Fill in the Q3 totals',
        })
    })

    it('keeps the name and description the writer gave', async () => {
        // A craft tool names its own steps: one call may deal a hand and then
        // score the round, and each write says which it was.
        const {client: c, rec} = client({steps: 1})
        const wrapped = reviewingClient(c, {
            review: () => false,
            label: 'game__play',
            description: 'Play the user’s turn',
        })
        await wrapped.handleTransaction({
            transaction: {
                payloads: [],
                undoable: true,
                temp: true,
                meta: {label: 'Deal', description: 'Dealt 5 cards to each'},
            },
        })
        await wrapped.handleTransaction({
            transaction: {
                payloads: [],
                undoable: true,
                temp: true,
                meta: {label: 'Score'},
            },
        })
        expect(rec.sent.map((t) => t.meta)).toEqual([
            {author: 'ai', label: 'Deal', description: 'Dealt 5 cards to each'},
            {author: 'ai', label: 'Score', description: 'Play the user’s turn'},
        ])
    })

    it('only signs a write when review is off and no branch is open', async () => {
        const {client: c, rec} = client()
        const wrapped = reviewingClient(c, {review: () => false, label: 'x'})
        await setCells.handler(ONE_CELL, ctxFor(wrapped))
        expect(rec.sent).toEqual([
            {
                temp: false,
                meta: {author: 'ai', label: 'x', description: undefined},
            },
        ])
    })

    it('covers writes that bypass commitPayloads (WorkbookOps)', async () => {
        // create_pivot commits through logisheets-core's WorkbookOps. The
        // wrapper is the one place every agent write passes, so it must catch
        // these too.
        const {client: c, rec} = client({block: true})
        const wrapped = reviewingClient(c, {
            review: () => true,
            label: 'build__create_pivot',
        })
        await createPivot
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .handler({source: 'orders'} as any, ctxFor(wrapped))
            .catch(() => undefined) // the fake block is too thin to pivot
        for (const tx of rec.sent) expect(tx.temp).toBe(true)
    })

    it('forwards every other method to the real client', async () => {
        const {client: c} = client({steps: 3})
        const wrapped = reviewingClient(c, {review: () => false, label: 'x'})
        expect(await wrapped.isInTempMode()).toBe(true)
    })
})

describe('withTempBranch', () => {
    it('opens and discards its own branch', async () => {
        const {client: c, rec, steps} = client()
        const out = await withTempBranch(c, 'preview_changes', async () => {
            await commitPayloads(c, [], 'probe')
            return 42
        })
        expect(out).toBe(42)
        expect(rec.cleaned).toBe(1)
        expect(steps()).toBeUndefined()
    })

    it('discards the branch even when the body throws', async () => {
        const {client: c, rec} = client()
        await expect(
            withTempBranch(c, 'preview_changes', async () => {
                throw new Error('boom')
            })
        ).rejects.toThrow('boom')
        expect(rec.cleaned).toBe(1)
    })

    it('probes on the user’s branch and cuts back to where it was', async () => {
        const {client: c, rec, steps} = client({steps: 3})
        await withTempBranch(c, 'goal_seek', async () => {
            await commitPayloads(c, [], 'probe')
            await commitPayloads(c, [], 'probe')
        })
        // The user's three steps survive; the probe's two are gone; the
        // branch itself was never discarded.
        expect(rec.rolledBackTo).toEqual([3])
        expect(rec.cleaned).toBe(0)
        expect(steps()).toBe(3)
    })
})

describe('edit__preview_changes', () => {
    it('runs during temp mode without touching the user’s steps', async () => {
        const {client: c, rec, steps} = client({steps: 2, block: true})
        await previewChanges.handler(
            {
                changes: [
                    {block: 'orders', row_key: 'k1', field: 'qty', value: 1},
                ],
            },
            ctxFor(c)
        )
        expect(rec.cleaned).toBe(0)
        expect(rec.rolledBackTo).toEqual([2])
        expect(steps()).toBe(2)
    })
})

describe('Agent with reviewEdits', () => {
    /** An LLM that asks for one cell__set_cells call, then ends the turn. */
    function scriptedLlm(seen: unknown[][] = []): LlmClient {
        let call = 0
        return {
            createMessage: async (req) => {
                seen.push(req.tools ?? [])
                call += 1
                if (call === 1) {
                    return {
                        content: [
                            {
                                type: 'tool_use',
                                id: 'tu_1',
                                name: 'cell__set_cells',
                                input: {...ONE_CELL, intent: '  Fill A1  '},
                            },
                        ],
                        stop_reason: 'tool_use',
                    } as LlmResponse
                }
                return {
                    content: [{type: 'text', text: 'done'}],
                    stop_reason: 'end_turn',
                } as LlmResponse
            },
        }
    }

    async function run(review: boolean) {
        const {client: c, rec, steps} = client()
        const store = new MemoryConversationStore()
        const conv = await store.createConversation({title: 't', model: 'm'})
        const registry = new ToolRegistry()
        registry.register(setCells as unknown as Tool)
        const confirms: string[] = []
        const confirmed: unknown[] = []
        const tools: unknown[][] = []
        const agent = new Agent({
            store,
            registry,
            llm: scriptedLlm(tools),
            workbook: c,
            systemPrompt: '',
            confirm: async (name, input) => {
                confirms.push(name)
                confirmed.push(input)
                return {approved: true}
            },
            reviewEdits: () => review,
        })
        await agent.runTurn(conv.id, 'write A1')
        return {rec, confirms, confirmed, tools, steps: steps()}
    }

    it('opens temp mode for the write and skips the confirmation', async () => {
        const {rec, confirms, steps} = await run(true)
        expect(confirms).toEqual([])
        // The model's intent describes the step; the tool name names it.
        expect(rec.sent).toEqual([
            {
                temp: true,
                meta: {
                    author: 'ai',
                    label: 'cell__set_cells',
                    description: 'Fill A1',
                },
            },
        ])
        // The agent leaves the branch open for the user to review.
        expect(steps).toBe(1)
        expect(rec.cleaned).toBe(0)
    })

    it('asks and writes directly when review is off', async () => {
        const {rec, confirms, confirmed, tools, steps} = await run(false)
        expect(confirms).toEqual(['cell__set_cells'])
        // The user is asked about what the tool will do, not the model's note.
        expect(confirmed).toEqual([ONE_CELL])
        const offered = tools[0] as ReturnType<typeof toLlmTool>[]
        expect(offered[0].input_schema.required).toContain(INTENT_PARAM)
        // Not reviewed, but still signed: the history says who and why.
        expect(rec.sent).toEqual([
            {
                temp: false,
                meta: {
                    author: 'ai',
                    label: 'cell__set_cells',
                    description: 'Fill A1',
                },
            },
        ])
        expect(steps).toBeUndefined()
    })
})

describe('intent', () => {
    it('is offered on mutating tools, required, and never on reads', () => {
        const write = toLlmTool(setCells as unknown as Tool)
        expect(write.input_schema.properties).toHaveProperty(INTENT_PARAM)
        expect(write.input_schema.required).toContain(INTENT_PARAM)
        const read = toLlmTool({
            ...(setCells as unknown as Tool),
            mutates: false,
        })
        expect(read.input_schema.properties ?? {}).not.toHaveProperty(
            INTENT_PARAM
        )
    })

    it('is taken off the input the tool and the confirmation see', () => {
        expect(takeIntent({a: 1, intent: ' why '})).toEqual({
            input: {a: 1},
            intent: 'why',
        })
        expect(takeIntent({a: 1, intent: ''})).toEqual({input: {a: 1}})
        expect(takeIntent({a: 1, intent: 3})).toEqual({input: {a: 1}})
        expect(takeIntent({a: 1})).toEqual({input: {a: 1}})
        expect(takeIntent('x')).toEqual({input: 'x'})
    })
})
