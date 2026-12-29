import {describe, expect, it} from 'vitest'
import type {Client} from 'logisheets-web/pure'
import type {ToolContext} from '../tool.js'
import {filterBlock} from './block-ops.js'

function stub(sharesRows: boolean, filtered = false) {
    const sent: unknown[] = []
    let filter: object | undefined = filtered ? {shown: 1, total: 9} : undefined
    const client = {
        getAllBlocks: async () => [
            {sheetIdx: 0, blockId: 3, schema: {name: 'orders'}, filter},
        ],
        getBlockFilterValues: async () => ({values: [], sharesRows}),
        handleTransaction: async (p: {
            transaction: {payloads: {value: {conditions: unknown[]}}[]}
        }) => {
            const [payload] = p.transaction.payloads
            sent.push(payload)
            filter = payload.value.conditions.length
                ? {shown: 2, total: 9}
                : undefined
            return {status: {type: 'ok', value: 'cell'}, asyncTasks: []}
        },
    } as unknown as Client
    return {sent, ctx: {workbook: client} as unknown as ToolContext}
}

const conditions = [{field: 'diff', op: 'absGt' as const, values: ['0.005']}]

describe('filter_block', () => {
    it('filters by name and says how much is left', async () => {
        const {sent, ctx} = stub(false)
        const r = await filterBlock.handler({name: 'orders', conditions}, ctx)
        expect(r.data).toEqual({applied: true, shown: 2, total: 9})
        expect(sent).toEqual([
            {
                type: 'setBlockFilter',
                value: {sheetIdx: 0, blockId: 3, conditions},
            },
        ])
    })

    it('leaves the neighbours alone until the user agrees', async () => {
        const {sent, ctx} = stub(true)
        const input = {name: 'orders', conditions}
        const r = await filterBlock.handler(input, ctx)
        expect(r.data.applied).toBe(false)
        expect(sent).toEqual([])
        await filterBlock.handler({...input, hide_neighbours: true}, ctx)
        expect(sent).toHaveLength(1)
    })

    it('needs no agreement to change or clear a filter', async () => {
        const {ctx} = stub(true, true)
        const r = await filterBlock.handler(
            {name: 'orders', conditions: []},
            ctx
        )
        expect(r.data).toEqual({
            applied: true,
            shown: undefined,
            total: undefined,
        })
    })
})
