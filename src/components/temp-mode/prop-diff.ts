/**
 * What changed inside a block's settings, worked out from the before and
 * after the engine reports: which fields were added, removed, renamed or
 * redeclared, and which write policies moved. Pure, so it is tested apart
 * from the cards that show it.
 */

import type {
    BlockPermissions,
    ModifyPolicy,
    TempFieldFacets,
    TempPropChange,
} from 'logisheets-web'

/** The parts of a field a reviewer compares, in the order they are shown. */
export const FACETS = [
    'kind',
    'required',
    'unique',
    'valueFormula',
    'validationFormula',
    'defaultValue',
    'description',
    'writePolicy',
] as const

export type Facet = (typeof FACETS)[number]

export type FieldDiff =
    | {kind: 'added'; name: string; field: TempFieldFacets}
    | {kind: 'removed'; name: string; field: TempFieldFacets}
    | {
          kind: 'changed'
          name: string
          /** Set when the field was renamed: its name before. */
          from?: string
          facets: {facet: Facet; before: unknown; after: unknown}[]
      }

/**
 * Field by field, in the order of the fields after (removed ones last).
 * Fields are matched by id, so a rename is a change, not a remove and add.
 */
export function fieldDiff(
    before: readonly TempFieldFacets[],
    after: readonly TempFieldFacets[]
): FieldDiff[] {
    const was = new Map(before.map((f) => [f.id, f]))
    const out: FieldDiff[] = []
    for (const f of after) {
        const old = was.get(f.id)
        was.delete(f.id)
        if (!old) {
            out.push({kind: 'added', name: f.name, field: f})
            continue
        }
        const facets = FACETS.filter(
            (k) => (old[k] ?? null) !== (f[k] ?? null)
        ).map((facet) => ({facet, before: old[facet], after: f[facet]}))
        const renamed = old.name !== f.name
        if (renamed || facets.length > 0)
            out.push({
                kind: 'changed',
                name: f.name,
                ...(renamed ? {from: old.name} : {}),
                facets,
            })
    }
    for (const f of was.values())
        out.push({kind: 'removed', name: f.name, field: f})
    return out
}

/** The operations a block can set its own policy for, as the engine names them. */
export const BLOCK_OPS = [
    'insertDeleteLines',
    'removeBlock',
    'modifySchema',
    'cellInput',
    'sortByField',
    'modifyDescription',
    'overrideValidation',
] as const

export type BlockOpName = (typeof BLOCK_OPS)[number] | 'default'

export interface PolicyDiff {
    op: BlockOpName
    /** Absent: the operation follows the block's default. */
    before?: ModifyPolicy
    after?: ModifyPolicy
}

/** Which write policies moved: the default first, then each operation. */
export function policyDiff(p: TempPropChange): PolicyDiff[] {
    const out: PolicyDiff[] = []
    const same = (a?: ModifyPolicy, b?: ModifyPolicy) =>
        policyName(a) === policyName(b)
    if (!same(p.fromPolicy, p.toPolicy))
        out.push({op: 'default', before: p.fromPolicy, after: p.toPolicy})
    const from: Partial<BlockPermissions> = p.fromPermissions ?? {}
    const to: Partial<BlockPermissions> = p.toPermissions ?? {}
    for (const op of BLOCK_OPS)
        if (!same(from[op], to[op]))
            out.push({op, before: from[op], after: to[op]})
    return out
}

/**
 * A policy as a locale key's last part, `inherit` when none is set. The
 * wire form is a tagged object; read it by its tag.
 */
export function policyName(p: ModifyPolicy | undefined): string {
    if (p === undefined || p === null) return 'inherit'
    const tag = typeof p === 'string' ? p : (p as {type: string}).type
    return tag.charAt(0).toLowerCase() + tag.slice(1)
}
