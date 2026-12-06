import {useEffect, useState} from 'react'
import {useTranslation} from 'react-i18next'
import {Box, MenuItem} from '@mui/material'
import {isErrorMessage} from 'logisheets-engine'
import {useEngine} from '@/core/engine/provider'

/**
 * Which dropdown options would break the cell's validation rule if picked.
 *
 * Asked of the engine one option at a time through `checkFieldValidation`,
 * which evaluates the cell's real validation shadow against a proposed value
 * and restores the cell — so the answer is exactly what the marker would say
 * after the pick, including rules that look at other rows (a deputy who
 * already holds a conflicting post).
 *
 * A violating option is SHOWN AS SUCH, NOT REMOVED: it stays selectable. The
 * rule judges the workbook as it is now, and the user may be about to fix the
 * other side of the conflict elsewhere — refusing the pick would force them to
 * do the edits in an order the rule happens to like.
 *
 * `null` until every verdict is back, so the menu never reorders under the
 * pointer. A cell with no rule resolves to an empty set.
 */
export function useOptionViolations(
    enabled: boolean,
    sheetIdx: number,
    row: number,
    col: number,
    options: readonly string[] | null
): ReadonlySet<string> | null {
    const engine = useEngine()
    const [violating, setViolating] = useState<ReadonlySet<string> | null>(null)

    useEffect(() => {
        setViolating(null)
        if (!enabled || options === null) return
        let cancelled = false
        const wb = engine.getDataService().getWorkbook()
        ;(async () => {
            const out = new Set<string>()
            for (const opt of options) {
                const verdict = await wb.checkFieldValidation({
                    sheetIdx,
                    row,
                    col,
                    proposed: opt,
                })
                if (cancelled) return
                if (isErrorMessage(verdict)) continue
                // No rule on this cell: nothing to judge any option by.
                if (!verdict.hasRule) break
                if (verdict.violates) out.add(opt)
            }
            if (!cancelled) setViolating(out)
        })()
        return () => {
            cancelled = true
        }
    }, [enabled, engine, sheetIdx, row, col, options])

    return violating
}

/** Options that satisfy the rule first, violating ones after, order kept. */
export function partitionOptions<T>(
    options: readonly T[],
    key: (o: T) => string,
    violating: ReadonlySet<string>
): T[] {
    const ok = options.filter((o) => !violating.has(key(o)))
    const bad = options.filter((o) => violating.has(key(o)))
    return [...ok, ...bad]
}

/**
 * Body of a menu item for an option that breaks the rule: dimmed, with the
 * reason on a second line. Still a normal, clickable item.
 *
 * The reason is the field's description when it has one — the only
 * human-written account of what the column expects; the rule itself is a
 * formula nobody should have to read in a dropdown.
 */
export const ViolatingOption = (props: {
    label: React.ReactNode
    reason?: string
}) => {
    const {t} = useTranslation()
    return (
        <Box sx={{display: 'flex', flexDirection: 'column', minWidth: 0}}>
            <Box sx={{color: 'text.disabled'}}>{props.label}</Box>
            <Box
                sx={{
                    color: 'warning.main',
                    fontSize: '0.65rem',
                    whiteSpace: 'normal',
                    maxWidth: 260,
                }}
            >
                {props.reason || t('block.common.optionViolates')}
            </Box>
        </Box>
    )
}

/** Placeholder row while verdicts are still being computed. */
export const CheckingOptions = () => {
    const {t} = useTranslation()
    return (
        <MenuItem disabled value="">
            <em>{t('block.common.loading')}</em>
        </MenuItem>
    )
}
