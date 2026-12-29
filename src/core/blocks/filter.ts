/**
 * Building a block filter's conditions from what a person picks. Judging them
 * is the engine's job (`setBlockFilter`); here is only how the dialog, the
 * right-click items and the engine agree on what a condition says.
 */

import type {BlockFilterCondition, FilterOp} from 'logisheets-web'

type Conditions = readonly BlockFilterCondition[]

/** Every way to compare, in the order offered. */
export const FILTER_OPS: readonly FilterOp[] = [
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

const NUMERIC = new Set<FilterOp>([
    'gt',
    'gte',
    'lt',
    'lte',
    'between',
    'absGt',
])

/** How many values an operator is typed with. */
export function operandCount(op: FilterOp): 0 | 1 | 2 {
    if (op === 'isBlank' || op === 'notBlank') return 0
    return op === 'between' ? 2 : 1
}

/** A number or a `YYYY-MM-DD` date, the two the engine compares by size. */
function isNumeric(v: string): boolean {
    const s = v.trim()
    if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(s)) return !isNaN(Date.parse(s))
    return s !== '' && Number.isFinite(Number(s))
}

/** What is wrong with a typed condition, if anything. */
export function operandProblem(
    c: Pick<BlockFilterCondition, 'op' | 'values'>
): 'empty' | 'notNumeric' | null {
    const typed = c.values.slice(0, operandCount(c.op))
    if (typed.length < operandCount(c.op) || typed.some((v) => !v.trim()))
        return 'empty'
    return NUMERIC.has(c.op) && !typed.every(isNumeric) ? 'notNumeric' : null
}

/** `conditions` with those on `field` replaced; the other fields' stay. */
export function withFieldConditions(
    conditions: Conditions,
    field: string,
    next: readonly Omit<BlockFilterCondition, 'field'>[]
): BlockFilterCondition[] {
    return [
        ...conditions.filter((c) => c.field !== field),
        ...next.map((c) => ({...c, field})),
    ]
}

/** One spelling per value, as the engine's equality sees it. */
export function valueKey(v: string): string {
    const s = v.trim()
    return s !== '' && Number.isFinite(Number(s))
        ? String(Number(s))
        : v.toLowerCase()
}

/**
 * Which values are ticked: everything but `except`, or only `except`. Kept
 * this way round because the list shown can be cut short — "all but these"
 * has to cover values that are not on it.
 */
export interface Ticks {
    all: boolean
    except: ReadonlyMap<string, string>
}

export const ALL_TICKED: Ticks = {all: true, except: new Map()}
export const NONE_TICKED: Ticks = {all: false, except: new Map()}

export const isTicked = (t: Ticks, v: string) =>
    t.all !== t.except.has(valueKey(v))

export function tick(
    t: Ticks,
    values: readonly string[],
    ticked: boolean
): Ticks {
    const except = new Map(t.except)
    for (const v of values) {
        if (ticked === t.all) except.delete(valueKey(v))
        else except.set(valueKey(v), v)
    }
    return {all: t.all, except}
}

/** The ticks that stand for a field's conditions; null when none can. */
export function ticksOf(own: Conditions): Ticks | null {
    if (own.length === 0) return ALL_TICKED
    const [c] = own
    if (own.length > 1 || (c.op !== 'in' && c.op !== 'notIn')) return null
    return {
        all: c.op === 'notIn',
        except: new Map(c.values.map((v) => [valueKey(v), v])),
    }
}

/** The condition ticks stand for: none when everything is ticked. */
export function conditionsOf(t: Ticks): Omit<BlockFilterCondition, 'field'>[] {
    if (t.all && t.except.size === 0) return []
    return [{op: t.all ? 'notIn' : 'in', values: [...t.except.values()]}]
}

/** "Show only this value": replaces whatever the field had. */
export const onlyValue = (conditions: Conditions, field: string, v: string) =>
    withFieldConditions(conditions, field, [{op: 'in', values: [v]}])

/** "Leave this value out", on top of what the field already filters by. */
export function withoutValue(
    conditions: Conditions,
    field: string,
    v: string
): BlockFilterCondition[] {
    const own = conditions.filter((c) => c.field === field)
    const ticks = ticksOf(own)
    if (ticks) {
        const next = conditionsOf(tick(ticks, [v], false))
        // Taking the last ticked value away would leave an empty list, which
        // is no condition at all; say "not this" instead and show nothing.
        if (next.every((c) => c.values.length > 0))
            return withFieldConditions(conditions, field, next)
    }
    return withFieldConditions(conditions, field, [
        ...own,
        {op: 'notIn', values: [v]},
    ])
}

/** A cell's value the way a condition spells it. */
export function filterValueOf(value: unknown): string {
    const v = value as {type?: string; value?: unknown} | 'empty' | undefined
    if (!v || typeof v !== 'object' || v.value === undefined) return ''
    if (typeof v.value === 'boolean') return v.value ? 'TRUE' : 'FALSE'
    return String(v.value)
}
