import {describe, expect, it, vi} from 'vitest'
import type {TFunction} from 'i18next'

vi.mock('@/core/i18n/i18n', () => ({getLocale: () => 'en'}))
vi.mock('@/core/craft-packages/step-names', () => ({
    craftName: (id: string) => `craft ${id}`,
    craftToolStep: () => undefined,
}))

const {authorKind, authorText} = await import('./step-text')
const t = ((k: string) => k) as unknown as TFunction

describe('step authors', () => {
    it('names an outside agent by its own name, as an AI step', () => {
        expect(authorKind('ai:Claude Desktop')).toBe('ai')
        expect(authorText('ai:Claude Desktop', t)).toBe('Claude Desktop')
    })

    it('keeps Watson, crafts and people as they were', () => {
        expect(authorKind('ai')).toBe('ai')
        expect(authorText('ai', t)).toBe('ui.tempMode.author.ai')
        expect(authorKind('craft:dice')).toBe('craft')
        expect(authorKind(undefined)).toBe('user')
        expect(authorText(undefined, t)).toBe('ui.tempMode.author.user')
    })

    it('falls back to the AI chip when an agent gives no name', () => {
        expect(authorText('ai:', t)).toBe('ui.tempMode.author.ai')
    })
})
