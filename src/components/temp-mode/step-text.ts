/**
 * How a review step is named on screen — its author chip, its label and a
 * one-line summary of what it touched. Shared by the review panel and the
 * hover card so a step reads the same in both.
 */

import type {TFunction} from 'i18next'
import type {TempStepInfo} from 'logisheets-web'
import {getLocale} from '@/core/i18n/i18n'
import {craftName, craftToolStep} from '@/core/craft-packages/step-names'

export type AuthorKind = 'user' | 'ai' | 'craft'

/**
 * Step authors as writers sign them:
 *
 *   - `ai` — Watson, the app's own assistant.
 *   - `ai:<name>` — an AI agent from outside the app, named by itself (an MCP
 *     client proposing through `logisheets-mcp --review` signs with the name
 *     its host gave in the handshake). Shown under that name, not Watson's.
 *   - `craft:<id>` — a craft.
 *   - anything else — a person.
 */
export function authorKind(author: string | undefined): AuthorKind {
    if (author === 'ai' || author?.startsWith('ai:')) return 'ai'
    if (author?.startsWith('craft:')) return 'craft'
    return 'user'
}

export function authorText(author: string | undefined, t: TFunction): string {
    const kind = authorKind(author)
    const agent = author?.startsWith('ai:') ? author.slice(3).trim() : ''
    if (agent) return agent
    if (kind === 'craft') {
        // `craft:<id>`: named the way the craft panel names it.
        const name = craftName(author!.slice(6), getLocale())
        return `${String(t('ui.tempMode.author.craft'))} · ${name}`
    }
    return String(t(`ui.tempMode.author.${kind}`))
}

/**
 * A step's label as the writer gave it. Agent steps carry the tool's id
 * (`cell__set_cells`): a craft's tool is named by the craft and the tool's
 * `@title` ("Inventory · Add item"), Watson's own tools the way the Watson
 * transcript shows them.
 */
export function stepLabel(label: string | undefined, t: TFunction): string {
    if (!label) return String(t('ui.tempMode.untitled'))
    const craftTool = craftToolStep(label, getLocale())
    if (craftTool) return `${craftTool.craft} · ${craftTool.tool}`
    const name = label.includes('__') ? label.split('__').pop()! : label
    return name.replace(/_/g, ' ')
}

/** What a step's label hides, for its tooltip: the craft function that ran. */
export function stepLabelTip(label: string | undefined): string | undefined {
    const craftTool = craftToolStep(label, getLocale())
    return craftTool ? `${craftTool.fn}()` : undefined
}

export function stepSummary(step: TempStepInfo, t: TFunction): string {
    const parts: string[] = []
    const add = (key: string, count: number) => {
        if (count > 0)
            parts.push(String(t(`ui.tempMode.summary.${key}`, {count})))
    }
    add('cells', step.cellCount)
    add('recalculated', step.recalculatedCount)
    add('styles', step.styleCount)
    add('rowsInserted', step.rowsInserted)
    add('rowsRemoved', step.rowsRemoved)
    add('colsInserted', step.colsInserted)
    add('colsRemoved', step.colsRemoved)
    add('blockRowsInserted', step.blockRowsInserted)
    add('blockRowsRemoved', step.blockRowsRemoved)
    add('blockColsInserted', step.blockColsInserted)
    add('blockColsRemoved', step.blockColsRemoved)
    add('blocksCreated', step.blocksCreated)
    add('blocksRemoved', step.blocksRemoved)
    add('blocksMoved', step.blocksMoved)
    add('sheets', step.sheetsChanged)
    add('merges', step.mergesChanged)
    add('sizes', step.sizesChanged)
    add('visibility', step.visibilityChanged)
    add('names', step.namesChanged)
    add('blockSettings', step.blockSettingsChanged)
    return parts.join(' · ')
}
