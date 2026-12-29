import {describe, expect, it} from 'vitest'
import type {Client} from '../port.js'
import {WorkbookOps} from './index.js'

const opsWith = (effect: object, sent: unknown[] = []) =>
    new WorkbookOps({
        handleTransaction: async (p: {
            transaction: {payloads: unknown[]; undoable: boolean}
        }) => {
            sent.push([p.transaction.payloads, p.transaction.undoable])
            return effect
        },
    } as unknown as Client)

describe('WorkbookOps.setBlockFilter', () => {
    it('is one undoable payload', async () => {
        const sent: unknown[] = []
        const ops = opsWith({status: {type: 'ok'}}, sent)
        const conditions = [{field: 'diff', op: 'absGt', values: ['0.005']}]
        await ops.setBlockFilter(0, 3, conditions as never)
        expect(sent).toEqual([
            [
                [
                    {
                        type: 'setBlockFilter',
                        value: {sheetIdx: 0, blockId: 3, conditions},
                    },
                ],
                true,
            ],
        ])
    })

    it('sends plain values, whatever it was handed', async () => {
        const sent: unknown[] = []
        const ops = opsWith({status: {type: 'ok'}}, sent)
        const proxy = new Proxy(
            [{field: 'a', op: 'in', values: new Proxy(['x'], {})}],
            {}
        )
        await ops.setBlockFilter(0, 3, proxy as never)
        expect(() => structuredClone(sent)).not.toThrow()
    })

    it('throws a refusal with its reason', async () => {
        const ops = opsWith({
            status: {type: 'err', value: 1},
            errorMessage: 'unknown field "dif"',
        })
        await expect(ops.setBlockFilter(0, 3, [])).rejects.toThrow(
            'unknown field "dif"'
        )
    })
})
