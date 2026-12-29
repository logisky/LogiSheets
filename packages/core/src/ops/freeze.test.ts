import {describe, expect, it} from 'vitest'
import type {Client} from '../port.js'
import {WorkbookOps} from './index.js'

describe('WorkbookOps.setFreeze', () => {
    const sent: unknown[] = []
    const ops = new WorkbookOps({
        handleTransaction: async (p: {
            transaction: {payloads: unknown[]; undoable: boolean}
        }) => {
            sent.push([p.transaction.payloads, p.transaction.undoable])
            return {status: {type: 'ok'}, taskIdx: [], asyncTasks: []}
        },
    } as unknown as Client)

    it('sends what to freeze, and nothing at all to unfreeze', async () => {
        const freeze = {startRow: 2, rowCount: 1, startCol: 0, colCount: 3}
        await ops.setFreeze(1, freeze)
        await ops.setFreeze(1, null)
        expect(sent).toEqual([
            [[{type: 'setFreezePanes', value: {sheetIdx: 1, ...freeze}}], true],
            [
                [
                    {
                        type: 'setFreezePanes',
                        value: {
                            sheetIdx: 1,
                            startRow: 0,
                            rowCount: 0,
                            startCol: 0,
                            colCount: 0,
                        },
                    },
                ],
                true,
            ],
        ])
    })
})
