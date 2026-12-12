import {describe, expect, it, vi} from 'vitest'
import {applyHostAppData} from './app-data'

function sinks() {
    return {
        parseBlockManager: vi.fn((data: string) => {
            JSON.parse(data)
        }),
        loadInteractions: vi.fn(),
        loadCraftStates: vi.fn(),
    }
}

describe('applyHostAppData', () => {
    it("treats an empty entry (headless save('')) as no host data", () => {
        const s = sinks()
        for (const data of ['', '   \n']) {
            const r = applyHostAppData([{name: 'logisheets', data}], s)
            expect(r.unreadable).toBe(false)
        }
        expect(s.parseBlockManager).not.toHaveBeenCalled()
        expect(s.loadInteractions).not.toHaveBeenCalled()
        expect(s.loadCraftStates).not.toHaveBeenCalled()
    })

    it('reads the envelope', () => {
        const s = sinks()
        const r = applyHostAppData(
            [
                {
                    name: 'logisheets',
                    data: JSON.stringify({
                        version: 1,
                        blockManager: '{"variantColors":{}}',
                        craftInteractions: {a: 1},
                        craftStates: {b: 2},
                    }),
                },
            ],
            s
        )
        expect(r.unreadable).toBe(false)
        expect(s.parseBlockManager).toHaveBeenCalledWith('{"variantColors":{}}')
        expect(s.loadInteractions).toHaveBeenCalledWith({a: 1})
        expect(s.loadCraftStates).toHaveBeenCalledWith({b: 2})
    })

    it('reads the legacy raw BlockManager string', () => {
        const s = sinks()
        const data = '{"variantColors":{}}'
        applyHostAppData([{name: 'logisheets', data}], s)
        expect(s.parseBlockManager).toHaveBeenCalledWith(data)
    })

    it('ignores other entries', () => {
        const s = sinks()
        applyHostAppData([{name: 'other', data: 'not json'}], s)
        expect(s.parseBlockManager).not.toHaveBeenCalled()
    })

    it('reports a malformed entry instead of throwing', () => {
        const s = sinks()
        const r = applyHostAppData([{name: 'logisheets', data: '{oops'}], s)
        expect(r.unreadable).toBe(true)
    })

    it('reports a sink that throws instead of throwing', () => {
        const s = sinks()
        s.parseBlockManager.mockImplementation(() => {
            throw new Error('bad')
        })
        const r = applyHostAppData(
            [{name: 'logisheets', data: '{"variantColors":{}}'}],
            s
        )
        expect(r.unreadable).toBe(true)
    })
})
