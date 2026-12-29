/**
 * Advanced block ops — move, resize, and remove whole blocks. Blocks are
 * addressed by numeric blockId (from create_block's result or list_blocks'
 * block_id field). Row/column edits inside a block live in the build tools
 * (add_block_rows / delete_block_rows).
 */

import {isErrorMessage} from 'logisheets-web/pure'
import type {Client, EditPayload, Transaction} from 'logisheets-web/pure'
import type {Tool, ToolContext} from '../tool.js'
import {transactionFailure} from './effect.js'
import {commitPayloads} from './temp-branch.js'
import type {BlockFilterCondition, FilterOp} from 'logisheets-web/pure'

function asClient(ctx: ToolContext): Client {
    return ctx.workbook as Client
}
async function commit(
    client: Client,
    payload: EditPayload,
    label: string
): Promise<void> {
    await commitPayloads(client, [payload], label)
}

export const moveBlock: Tool<
    {
        sheetIdx: number
        blockId: number
        newMasterRow: number
        newMasterCol: number
    },
    {ok: true}
> = {
    namespace: 'build',
    name: 'move_block',
    description:
        'Move a whole block so its top-left (master) cell lands at a new zero-based (row, col). Get blockId from list_blocks or create_block.',
    mutates: true,
    confirmation: 'always',
    inputSchema: {
        properties: {
            sheetIdx: {type: 'integer'},
            blockId: {type: 'integer'},
            newMasterRow: {
                type: 'integer',
                description: 'New top-left row (zero-based).',
            },
            newMasterCol: {
                type: 'integer',
                description: 'New top-left column (zero-based).',
            },
        },
        required: ['sheetIdx', 'blockId', 'newMasterRow', 'newMasterCol'],
    },
    handler: async (input, ctx) => {
        await commit(
            asClient(ctx),
            {
                type: 'moveBlock',
                value: {
                    sheetIdx: input.sheetIdx,
                    id: input.blockId,
                    newMasterRow: input.newMasterRow,
                    newMasterCol: input.newMasterCol,
                },
            },
            'move_block'
        )
        return {data: {ok: true}, display: `Moved block ${input.blockId}`}
    },
}

export const resizeBlock: Tool<
    {sheetIdx: number; blockId: number; newRowCnt?: number; newColCnt?: number},
    {ok: true}
> = {
    namespace: 'build',
    name: 'resize_block',
    description:
        'Resize a block to a new row and/or column count (omit one to leave that dimension unchanged). Get blockId from list_blocks.',
    mutates: true,
    confirmation: 'always',
    inputSchema: {
        properties: {
            sheetIdx: {type: 'integer'},
            blockId: {type: 'integer'},
            newRowCnt: {type: 'integer', description: 'New number of rows.'},
            newColCnt: {type: 'integer', description: 'New number of columns.'},
        },
        required: ['sheetIdx', 'blockId'],
    },
    handler: async (input, ctx) => {
        await commit(
            asClient(ctx),
            {
                type: 'resizeBlock',
                value: {
                    sheetIdx: input.sheetIdx,
                    id: input.blockId,
                    newRowCnt: input.newRowCnt,
                    newColCnt: input.newColCnt,
                },
            },
            'resize_block'
        )
        return {data: {ok: true}, display: `Resized block ${input.blockId}`}
    },
}

export const removeBlock: Tool<
    {sheetIdx: number; blockId: number},
    {ok: true}
> = {
    namespace: 'build',
    name: 'remove_block',
    description:
        'Remove a whole block (its schema and cells) by blockId. Get blockId from list_blocks.',
    mutates: true,
    confirmation: 'destructive',
    inputSchema: {
        properties: {
            sheetIdx: {type: 'integer'},
            blockId: {type: 'integer'},
        },
        required: ['sheetIdx', 'blockId'],
    },
    handler: async (input, ctx) => {
        await commit(
            asClient(ctx),
            {
                type: 'removeBlock',
                value: {sheetIdx: input.sheetIdx, id: input.blockId},
            },
            'remove_block'
        )
        return {data: {ok: true}, display: `Removed block ${input.blockId}`}
    },
}

const FILTER_OPS: readonly FilterOp[] = [
    'in',
    'notIn',
    'gt',
    'gte',
    'lt',
    'lte',
    'between',
    'absGt',
    'contains',
    'notContains',
    'beginsWith',
    'endsWith',
    'isBlank',
    'notBlank',
]

export const filterBlock: Tool<
    {
        name: string
        conditions: BlockFilterCondition[]
        hide_neighbours?: boolean
    },
    {applied: boolean; shown?: number; total?: number; reason?: string}
> = {
    namespace: 'build',
    name: 'filter_block',
    description: [
        "Show only the block's records that meet EVERY condition; the other records' sheet rows are hidden, not deleted, and still count in formulas (except SUBTOTAL and AGGREGATE). This changes what the user sees, so use it when they ask to see part of a table, not to look something up yourself: describe_block reads every record either way. An empty `conditions` shows everything again.",
        '',
        'The conditions REPLACE the current ones, and a filter is judged once: to refresh a stale one, send the same conditions again. `describe_block` reports the filter in force.',
        '',
        'For "only the rows that differ", use `absGt` with the rounding tolerance (e.g. "0.005") on the difference field: a computed difference is rarely exactly 0. It keeps error values and text too, since those are not known to match.',
        '',
        'Only for a block whose records are rows. Filtering hides whole sheet rows; when something else stands on them, nothing is applied and `applied` is false. Tell the user, and pass `hide_neighbours: true` only once they agree.',
    ].join('\n'),
    mutates: true,
    confirmation: 'never',
    inputSchema: {
        properties: {
            name: {type: 'string', description: 'Block ref name.'},
            conditions: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        field: {type: 'string', description: 'Field name.'},
                        op: {type: 'string', enum: [...FILTER_OPS]},
                        values: {
                            type: 'array',
                            items: {type: 'string'},
                            description:
                                'What to compare with, as text: numbers as "12.5", dates as "2025-01-31", an enum field by variant id. Any number of values for in/notIn ("" is a blank cell), two for between, none for isBlank/notBlank, one otherwise.',
                        },
                    },
                    required: ['field', 'op', 'values'],
                },
            },
            hide_neighbours: {
                type: 'boolean',
                description:
                    'The user agreed to hide what else stands on the rows.',
            },
        },
        required: ['name', 'conditions'],
    },
    handler: async (input, ctx) => {
        const client = asClient(ctx)
        const find = async () => {
            const blocks = await client.getAllBlocks({})
            if (isErrorMessage(blocks))
                throw new Error(`getAllBlocks failed: ${blocks.msg}`)
            const block = blocks.find((b) => b.schema?.name === input.name)
            if (!block)
                throw new Error(`No block with ref name "${input.name}"`)
            return block
        }
        const {sheetIdx, blockId, filter} = await find()
        // A block that is already filtered hides its neighbours already.
        if (input.conditions.length && !filter && !input.hide_neighbours) {
            const found = await client.getBlockFilterValues({
                sheetIdx,
                blockId,
                field: input.conditions[0].field,
                limit: 1,
            })
            if (isErrorMessage(found)) throw new Error(found.msg)
            if (found.sharesRows)
                return {
                    data: {
                        applied: false,
                        reason: `Other content stands on the rows of "${input.name}" and would be hidden with them. Ask the user before passing hide_neighbours: true.`,
                    },
                    display: `Did not filter ${input.name}: its rows hold other content`,
                }
        }
        await commit(
            client,
            {
                type: 'setBlockFilter',
                value: {sheetIdx, blockId, conditions: input.conditions},
            },
            'filter_block'
        )
        const now = (await find()).filter
        return {
            data: {applied: true, shown: now?.shown, total: now?.total},
            display: now
                ? `Filtered ${input.name}: ${now.shown} of ${now.total} records shown`
                : `Showing every record of ${input.name}`,
        }
    },
}

export const BLOCK_OPS_TOOLS: Tool[] = [
    moveBlock as Tool,
    resizeBlock as Tool,
    removeBlock as Tool,
    filterBlock as Tool,
]
