import {beforeEach, describe, expect, it} from 'vitest'
import {WorkbookClient} from 'logisheets-engine'
import type {
    BlockModifyInfo,
    CheckFieldValidationParams,
    Transaction,
} from 'logisheets-engine'
import {callerRegistry} from 'logisheets-core'
import {queryLedger} from '@/core/data-connections'
import {
    attest,
    blockOpForPayload,
    isPersistedOwner,
    loadOpTable,
    resetOpTableForTest,
} from './patch'

/** A block's governance metadata, with everything unstated by default. */
const info = (over: Partial<BlockModifyInfo> = {}): BlockModifyInfo =>
    ({
        owner: '',
        modifyPolicy: 'all',
        permissions: {},
        description: '',
        ...over,
    }) as BlockModifyInfo

/**
 * `blockOpForPayload` and "does this block state a policy" used to be
 * reimplemented here, and the craft runtime and Watson each had their own
 * notion — which is how the same payload comes to be governed by different
 * rules depending on who sent it. Both are the engine's answers now, and the
 * rules themselves are tested there
 * (`the_engine_says_which_operation_a_payload_counts_as` and
 * `a_block_reports_whether_it_states_a_policy_at_all` in
 * crates/controller/src/api/test.rs).
 *
 * What is left to test here is the host's half: that it reads the engine's
 * table rather than carrying one, and that it can bridge a saved owner id back
 * to a session caller.
 */
describe('blockOpForPayload', () => {
    beforeEach(() => resetOpTableForTest())

    it('knows nothing until the engine has been asked', () => {
        // Deliberate: an empty answer means "not a governed payload", which
        // falls back to the owner check rather than to "anyone may".
        expect(blockOpForPayload('cellInput')).toBeUndefined()
    })

    it('answers from the table the engine gave it', async () => {
        const client = {
            getBlockOpForPayloads: async () => [
                {payloadType: 'cellInput', op: 'cellInput'},
                {payloadType: 'blockInput', op: 'cellInput'},
                {payloadType: 'removeBlock', op: 'removeBlock'},
            ],
        } as unknown as WorkbookClient

        await loadOpTable(client)
        expect(blockOpForPayload('cellInput')).toBe('cellInput')
        expect(blockOpForPayload('blockInput')).toBe('cellInput')
        expect(blockOpForPayload('removeBlock')).toBe('removeBlock')
        // Absent from the engine's table — not governed, not unguarded.
        expect(blockOpForPayload('moveBlock')).toBeUndefined()
    })

    it('asks once even when several payloads race for it', async () => {
        let calls = 0
        const client = {
            getBlockOpForPayloads: async () => {
                calls += 1
                return [{payloadType: 'cellInput', op: 'cellInput'}]
            },
        } as unknown as WorkbookClient

        await Promise.all([
            loadOpTable(client),
            loadOpTable(client),
            loadOpTable(client),
        ])
        expect(calls).toBe(1)
        expect(blockOpForPayload('cellInput')).toBe('cellInput')
    })

    it('leaves the table empty when the engine cannot answer', async () => {
        const client = {
            getBlockOpForPayloads: async () => ({msg: 'nope', ty: 0}),
        } as unknown as WorkbookClient
        await loadOpTable(client)
        expect(blockOpForPayload('cellInput')).toBeUndefined()
    })
})

describe('isPersistedOwner', () => {
    it('matches the craft the block was saved as owned by', () => {
        // The saved owner is a craft id; the uuid is session-scoped, so the
        // two have to be bridged before they can be compared. That bridge is
        // host state, which is why this one stays here.
        const uuid = callerRegistry.getCraftUuid('orders-craft')
        expect(isPersistedOwner(info({owner: 'orders-craft'}), uuid)).toBe(true)
        expect(isPersistedOwner(info({owner: 'other-craft'}), uuid)).toBe(false)
    })

    it('is never the user, whatever the block says', () => {
        const user = callerRegistry.getUserUuid()
        expect(isPersistedOwner(info({owner: 'orders-craft'}), user)).toBe(
            false
        )
    })

    it('is false for an unowned block', () => {
        const uuid = callerRegistry.getCraftUuid('orders-craft')
        expect(isPersistedOwner(info({owner: ''}), uuid)).toBe(false)
        expect(isPersistedOwner(undefined, uuid)).toBe(false)
    })
})

describe('validate: a transaction is judged in order', () => {
    beforeEach(() => resetOpTableForTest())

    /**
     * Two blocks, both cells in them guarded by a validation rule, and a
     * block whose `overrideValidation` refuses the caller. The rule on the
     * second write passes only once the first write has landed — a name
     * added to `staff` and then picked in `posts`, in one paste.
     */
    const client = (seen: CheckFieldValidationParams[]) =>
        ({
            getBlockOpForPayloads: async () => [
                {payloadType: 'cellInput', op: 'cellInput'},
            ],
            getCellId: async ({colIdx}: {colIdx: number}) => ({
                cellId: {
                    type: 'blockCell',
                    value:
                        colIdx < 2
                            ? {blockId: 1, row: 1, col: 0}
                            : {blockId: 2, row: 2, col: colIdx - 2},
                },
            }),
            getSheetId: async () => 0,
            getAllBlocks: async () => [
                {
                    blockId: 2,
                    rowStart: 0,
                    colStart: 2,
                    rowCnt: 20,
                    colCnt: 4,
                    schema: {
                        schemaType: 'row',
                        fields: [
                            {idx: 0, writePolicy: 'ownerOnly'},
                            {
                                idx: 1,
                                writePolicy: 'inherit',
                                validationFormula: '=x',
                            },
                            {
                                idx: 2,
                                writePolicy: 'ownerOnly',
                                valueFormula: '=1',
                            },
                            {idx: 3, writePolicy: 'anyone'},
                        ],
                    },
                },
            ],
            getBlockInfo: async () => ({schema: {fields: []}}),
            getBlockModifyInfo: async () => info(),
            getBlockOpPolicies: async () => [{op: 'cellInput', stated: true}],
            mayModifyBlock: async ({op}: {op: string}) =>
                op !== 'overrideValidation',
            checkDataValidation: async () => ({hasRule: false}),
            checkFieldValidation: async (p: CheckFieldValidationParams) => {
                seen.push(p)
                const named = (p.earlier ?? []).some(
                    (w) => w.col === 0 && w.content === p.proposed
                )
                return {
                    hasRule: true,
                    violates: p.col === 3 && !named,
                    rule: 'COUNTIF(staff, #PLACEHOLDER)>0',
                }
            },
        }) as unknown as WorkbookClient

    const input = (col: number, content: string) => ({
        type: 'cellInput' as const,
        value: {sheetIdx: 0, row: 2, col, content},
    })
    const validate = (c: WorkbookClient, payloads: unknown[]) =>
        (
            WorkbookClient.prototype as unknown as {
                validate: (tx: Transaction, uuid: string) => Promise<boolean>
            }
        ).validate.call(
            c,
            {payloads, undoable: true} as unknown as Transaction,
            callerRegistry.getUserUuid()
        )

    it('lets a later write rely on an earlier one in the same transaction', async () => {
        const seen: CheckFieldValidationParams[] = []
        const ok = await validate(client(seen), [
            input(0, 'Erin'),
            input(3, 'Erin'),
        ])
        expect(ok).toBe(true)
        expect(seen[0].earlier).toBeUndefined()
        expect(seen[1].earlier).toEqual([
            {sheetIdx: 0, row: 2, col: 0, content: 'Erin'},
        ])
    })

    it('still refuses the write when nothing earlier makes it valid', async () => {
        const seen: CheckFieldValidationParams[] = []
        expect(await validate(client(seen), [input(3, 'Erin')])).toBe(false)
    })

    /** One row of copied text landing at (2, col). */
    const paste = (col: number, ...texts: string[]) => ({
        type: 'reproduceCells' as const,
        value: {
            sheetIdx: 0,
            startRow: 2,
            startCol: col,
            // As copied from elsewhere: only the distances count.
            cells: texts.map((value, i) => ({
                coordinate: {row: 7, col: 5 + i},
                value: {type: 'str', value},
                appendix: [],
            })),
        },
    })

    it('holds pasted and cleared cells to the fields they land in', async () => {
        const ok = (...p: unknown[]) => validate(client([]), p)
        // Outside every block, and in a field anyone may write.
        expect(await ok(paste(10, 'a', 'b'))).toBe(true)
        expect(await ok(paste(5, 'a'))).toBe(true)
        // The owner's field, wherever in the paste it is.
        expect(await ok(paste(2, 'a'))).toBe(false)
        expect(await ok(paste(0, 'a', 'b', 'c'))).toBe(false)
        expect(
            await ok({type: 'cellClear', value: {sheetIdx: 0, row: 2, col: 2}})
        ).toBe(false)
        // A computed field is skipped by the engine, not written.
        expect(await ok(paste(4, 'a', 'b'))).toBe(true)
    })

    it('holds pasted values to the field’s validation rule', async () => {
        const seen: CheckFieldValidationParams[] = []
        expect(await validate(client(seen), [paste(3, 'Erin')])).toBe(false)
        expect(seen.map((p) => p.proposed)).toEqual(['Erin'])
        expect(
            await validate(client([]), [input(0, 'Erin'), paste(3, 'Erin')])
        ).toBe(true)
    })

    it('counts a cleared cell as an earlier write of nothing', async () => {
        const seen: CheckFieldValidationParams[] = []
        await validate(client(seen), [
            {type: 'cellClear', value: {sheetIdx: 0, row: 2, col: 0}},
            input(1, 'x'),
        ])
        expect(seen[0].earlier).toEqual([
            {sheetIdx: 0, row: 2, col: 0, content: ''},
        ])
    })
})

describe('attest', () => {
    const tx = (over: Partial<Transaction> = {}): Transaction => ({
        payloads: [],
        undoable: true,
        temp: false,
        ...over,
    })
    const user = () => callerRegistry.getUserUuid()

    it('signs an unsigned write as whoever sent it', () => {
        expect(attest(tx(), user()).meta?.author).toBe('user')
        const craft = callerRegistry.getCraftUuid('sql-query')
        expect(attest(tx(), craft).meta?.author).toBe('craft:sql-query')
    })

    it('keeps a signature, and names nobody for an unknown caller', () => {
        const signed = tx({meta: {author: 'ai', label: 'x'}})
        expect(attest(signed, user()).meta).toEqual({author: 'ai', label: 'x'})
        expect(attest(tx(), 'nobody').meta?.author).toBeUndefined()
    })

    it('records the statement the host ran, not the one it is told', () => {
        const queryId = queryLedger.record({kind: 'sql', statement: 'ran'})
        const source = {
            kind: 'sql',
            statement: 'claimed',
            observed: true,
        }
        const out = attest(
            tx({
                payloads: [
                    {
                        type: 'setBlockSources',
                        value: {
                            sheetIdx: 0,
                            blockId: 1,
                            sources: [
                                {...source, queryId},
                                {...source, queryId: 'forged'},
                                source,
                            ],
                        },
                    },
                ],
            }),
            user()
        )
        const p = out.payloads[0]
        if (p.type !== 'setBlockSources') throw new Error(p.type)
        expect(p.value.sources).toEqual([
            {kind: 'sql', statement: 'ran', observed: true},
            {kind: 'sql', statement: 'claimed'},
            {kind: 'sql', statement: 'claimed'},
        ])
    })
})
