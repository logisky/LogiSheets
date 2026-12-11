/**
 * How a review step is named on screen — its author chip, its label and a
 * one-line summary of what it touched. Shared by the review panel and the
 * hover card so a step reads the same in both.
 */

import type {TFunction} from 'i18next'
import type {TempStepInfo} from 'logisheets-web'

export type AuthorKind = 'user' | 'ai' | 'craft'

export function authorKind(author: string | undefined): AuthorKind {
    if (author === 'ai') return 'ai'
    if (author?.startsWith('craft:')) return 'craft'
    return 'user'
}

export function authorText(author: string | undefined, t: TFunction): string {
    const kind = authorKind(author)
    if (kind === 'craft') {
        // `craft:<id>` — the id is the craft's own name and is shown as is.
        return `${String(t('ui.tempMode.author.craft'))} · ${author!.slice(6)}`
    }
    return String(t(`ui.tempMode.author.${kind}`))
}

/**
 * A step's label as the writer gave it. Agent steps carry the tool's id
 * (`cell__set_cells`), shown the way the Watson transcript shows tools.
 */
export function stepLabel(label: string | undefined, t: TFunction): string {
    if (!label) return String(t('ui.tempMode.untitled'))
    const name = label.includes('__') ? label.split('__').pop()! : label
    return name.replace(/_/g, ' ')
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
    add('blockSettings', step.blockSettingsChanged)
    return parts.join(' · ')
}
