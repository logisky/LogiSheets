import {describe, expect, it} from 'vitest'
import type {CraftManifest, ManifestTool} from 'logisheets-logician'
import {craftName, craftToolStep, noteCraftManifest} from './step-names'

const tool = (name: string, extra: Partial<ManifestTool> = {}) =>
    ({
        name,
        description: 'For the model.',
        inputSchema: {type: 'object'},
        paramOrder: [],
        entry: 'tools.js',
        export: name.replace(/_(\w)/g, (_, c: string) => c.toUpperCase()),
        mutates: true,
        confirmation: 'always',
        ...extra,
    }) as ManifestTool

noteCraftManifest({
    schemaVersion: 1,
    craftId: 'stock-keeper',
    version: '1.0.0',
    label: 'Stock keeper',
    labels: {en: 'Stock keeper', 'zh-CN': '库存'},
    tools: [
        tool('add_item', {
            title: 'Add item',
            titles: {en: 'Add item', 'zh-CN': '添加商品'},
        }),
        tool('recount_all'),
    ],
} as CraftManifest)

describe('craftToolStep', () => {
    it('names a craft tool by the craft and its @title, per language', () => {
        expect(craftToolStep('stock-keeper__add_item', 'en')).toEqual({
            craft: 'Stock keeper',
            tool: 'Add item',
            fn: 'addItem',
        })
        expect(craftToolStep('stock-keeper__add_item', 'zh-CN')).toEqual({
            craft: '库存',
            tool: '添加商品',
            fn: 'addItem',
        })
    })

    it('falls back to the tool name when there is no @title', () => {
        expect(craftToolStep('stock-keeper__recount_all', 'en')?.tool).toBe(
            'recount all'
        )
    })

    it('leaves other labels alone', () => {
        expect(craftToolStep('cell__set_cells', 'en')).toBeUndefined()
        expect(craftToolStep('stock-keeper__gone', 'en')).toBeUndefined()
        expect(craftToolStep('Deal a hand', 'en')).toBeUndefined()
        expect(craftToolStep(undefined, 'en')).toBeUndefined()
    })
})

describe('craftName', () => {
    it('uses the language, then English, then the id', () => {
        expect(craftName('stock-keeper', 'zh-CN')).toBe('库存')
        expect(craftName('stock-keeper', 'fr')).toBe('Stock keeper')
        expect(craftName('unknown-craft', 'en')).toBe('unknown-craft')
    })
})
