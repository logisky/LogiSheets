/**
 * How a temp-mode step a craft made is named for people.
 *
 * A step stores only keys: its author (`craft:<id>` for a craft's own page)
 * and its label — for a tool Watson called, the tool id `<craft>__<tool>`.
 * Names are looked up here at render, because the language can change and a
 * craft names itself and its tools per language (package.json `label`, the
 * tool's `@title`).
 *
 * Installed crafts carry their manifest in the registry. A built-in's manifest
 * is fetched when Watson loads the craft, which is necessarily before any of
 * its tools ran; the craft store reports it here (`noteCraftManifest`).
 */

import type {CraftManifest, ManifestTool} from 'logisheets-logician'
import {getCraftRegistry} from './index'

const noted = new Map<string, CraftManifest>()

/** Remember a manifest the craft store fetched. */
export function noteCraftManifest(m: CraftManifest): void {
    noted.set(m.craftId, m)
}

function manifestOf(craftId: string): CraftManifest | undefined {
    return (
        noted.get(craftId) ??
        getCraftRegistry().find((e) => e.craftId === craftId)?.manifest
    )
}

function pick(
    byLang: Record<string, string> | undefined,
    locale: string
): string | undefined {
    return byLang?.[locale] ?? byLang?.en
}

/** A craft's name in `locale`; the id itself when nothing names it. */
export function craftName(craftId: string, locale: string): string {
    const entry = getCraftRegistry().find((e) => e.craftId === craftId)
    const m = manifestOf(craftId)
    return (
        pick(entry?.label, locale) ??
        pick(m?.labels, locale) ??
        m?.label ??
        craftId
    )
}

/** The namespace logician gives a craft's tools (see sanitizeNamespace). */
function namespaceOf(craftId: string): string {
    return craftId.replace(/[^a-zA-Z0-9_-]/g, '_')
}

function craftByNamespace(ns: string): CraftManifest | undefined {
    for (const m of noted.values()) if (namespaceOf(m.craftId) === ns) return m
    for (const e of getCraftRegistry())
        if (e.manifest && namespaceOf(e.craftId) === ns) return e.manifest
    return undefined
}

export interface CraftToolStep {
    /** The craft's name. */
    craft: string
    /** The tool's `@title`, else its name with spaces. */
    tool: string
    /** The function that ran, for a tooltip: `addItem`. */
    fn: string
}

/** Name a tool title for `locale`, falling back to the tool's own name. */
export function toolTitle(tool: ManifestTool, locale: string): string {
    return (
        pick(tool.titles, locale) ?? tool.title ?? tool.name.replace(/_/g, ' ')
    )
}

/**
 * A step label that is a craft tool's id, named for people; `undefined` for
 * any other label (Watson's own tools, a label a writer chose).
 */
export function craftToolStep(
    label: string | undefined,
    locale: string
): CraftToolStep | undefined {
    if (!label) return undefined
    const at = label.indexOf('__')
    if (at <= 0) return undefined
    const m = craftByNamespace(label.slice(0, at))
    const tool = m?.tools?.find((t) => t.name === label.slice(at + 2))
    if (!m || !tool) return undefined
    return {
        craft: craftName(m.craftId, locale),
        tool: toolTitle(tool, locale),
        fn: tool.export,
    }
}
