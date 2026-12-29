/**
 * Filtering a block: the dialog a field header opens, the question asked
 * before a filter hides what stands beside the block, and the badge that says
 * records are hidden.
 */

import {useEffect, useMemo, useState} from 'react'
import {useTranslation} from 'react-i18next'
import Alert from '@mui/material/Alert'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import Checkbox from '@mui/material/Checkbox'
import FormControlLabel from '@mui/material/FormControlLabel'
import IconButton from '@mui/material/IconButton'
import MenuItem from '@mui/material/MenuItem'
import TextField from '@mui/material/TextField'
import ToggleButton from '@mui/material/ToggleButton'
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup'
import Tooltip from '@mui/material/Tooltip'
import Typography from '@mui/material/Typography'
import {isErrorMessage} from 'logisheets-engine'
import type {
    BlockFilterCondition,
    BlockFilterValues,
    FilterOp,
} from 'logisheets-web'
import {
    Dialog,
    DialogActions,
    DialogContent,
    DialogContentText,
    DialogTitle,
} from '@/ui/dialog'
import {AddIcon, CloseIcon, FilterIcon, RefreshIcon} from '@/ui/icons'
import {useDataService, useEngine} from '@/core/engine/provider'
import {
    ALL_TICKED,
    FILTER_OPS,
    NONE_TICKED,
    conditionsOf,
    isTicked,
    operandCount,
    operandProblem,
    tick,
    ticksOf,
    withFieldConditions,
    type Ticks,
} from '@/core/blocks/filter'
import styles from './block-filter.module.scss'

/** How many distinct values the list offers before it says to use a condition. */
const LIST_LIMIT = 500

type Draft = Omit<BlockFilterCondition, 'field'>

export interface BlockFilterDialogProps {
    sheetIdx: number
    blockId: number
    field: string
    /** The set an enum field's values are labelled from. */
    enumSetId?: string
    /** The block's whole filter as it stands. */
    conditions: readonly BlockFilterCondition[]
    onApply: (conditions: BlockFilterCondition[]) => void
    onClose: () => void
}

/** What one field is filtered by: values ticked in a list, or conditions. */
export const BlockFilterDialog = ({
    sheetIdx,
    blockId,
    field,
    enumSetId,
    conditions,
    onApply,
    onClose,
}: BlockFilterDialogProps) => {
    const {t} = useTranslation()
    const engine = useEngine()
    const dataSvc = useDataService()
    const own = conditions.filter((c) => c.field === field)
    const initial = ticksOf(own)
    const [byValue, setByValue] = useState(initial !== null)
    const [ticks, setTicks] = useState<Ticks>(initial ?? ALL_TICKED)
    const [drafts, setDrafts] = useState<Draft[]>(
        initial === null
            ? own.map(({op, values}) => ({op, values}))
            : [{op: 'in', values: ['']}]
    )
    const [list, setList] = useState<BlockFilterValues | null>(null)
    const [failed, setFailed] = useState<string | null>(null)
    const [search, setSearch] = useState('')

    useEffect(() => {
        let gone = false
        void dataSvc
            .getWorkbook()
            .getBlockFilterValues({sheetIdx, blockId, field, limit: LIST_LIMIT})
            .then((r) => {
                if (gone) return
                if (isErrorMessage(r)) setFailed(r.msg)
                else setList(r)
            })
        return () => {
            gone = true
        }
    }, [dataSvc, sheetIdx, blockId, field])

    // A field of options stores ids; a person picks by label.
    const rows = useMemo(() => {
        const variants = enumSetId
            ? engine.getBlockManager().enumSetManager.get(enumSetId)?.variants
            : undefined
        const labels = new Map(variants?.map((v) => [v.id, v.value || v.id]))
        return (list?.values ?? []).map((v) => ({
            value: v.value,
            count: v.count,
            text: labels.get(v.value) ?? v.text,
        }))
    }, [list, enumSetId, engine])
    const needle = search.trim().toLowerCase()
    const shown = needle
        ? rows.filter((r) => r.text.toLowerCase().includes(needle))
        : rows
    const tickedShown = shown.filter((r) => isTicked(ticks, r.value)).length

    const problems = drafts.map(operandProblem)
    const next = byValue
        ? conditionsOf(ticks)
        : drafts.map((d) => ({
              op: d.op,
              // `in` keeps the whole list it came with; see the row below.
              values:
                  operandCount(d.op) === 1 && d.values.length > 1
                      ? d.values
                      : d.values.slice(0, operandCount(d.op)),
          }))
    const ready = byValue
        ? list !== null && next.every((c) => c.values.length > 0)
        : problems.every((p) => p === null)

    const setDraft = (i: number, d: Draft) =>
        setDrafts((all) => all.map((x, j) => (j === i ? d : x)))
    const setOperand = (i: number, at: number, text: string) => {
        const values = [...drafts[i].values]
        values[at] = text
        setDraft(i, {op: drafts[i].op, values})
    }

    return (
        <Dialog open onClose={onClose} maxWidth="xs" fullWidth>
            <DialogTitle>{t('block.filter.title', {field})}</DialogTitle>
            <DialogContent>
                {/* Conditions compare what is stored, and a field of options
                    stores ids nobody has seen — so only ticks for those. */}
                {(!enumSetId || initial === null) && (
                    <ToggleButtonGroup
                        exclusive
                        fullWidth
                        size="small"
                        value={byValue}
                        onChange={(_, v: boolean | null) =>
                            v !== null && setByValue(v)
                        }
                        sx={{mb: 1.5}}
                    >
                        <ToggleButton value={true}>
                            {t('block.filter.byValue')}
                        </ToggleButton>
                        <ToggleButton value={false}>
                            {t('block.filter.byCondition')}
                        </ToggleButton>
                    </ToggleButtonGroup>
                )}
                {failed && <Alert severity="error">{failed}</Alert>}
                {byValue ? (
                    <>
                        <TextField
                            fullWidth
                            size="small"
                            autoFocus
                            value={search}
                            onChange={(e) => setSearch(e.target.value)}
                            placeholder={String(t('block.filter.search'))}
                        />
                        <div className={styles.list}>
                            <FormControlLabel
                                className={styles.row}
                                control={
                                    <Checkbox
                                        size="small"
                                        checked={
                                            shown.length > 0 &&
                                            tickedShown === shown.length
                                        }
                                        indeterminate={
                                            tickedShown > 0 &&
                                            tickedShown < shown.length
                                        }
                                        onChange={(e) =>
                                            setTicks(
                                                needle
                                                    ? tick(
                                                          ticks,
                                                          shown.map(
                                                              (r) => r.value
                                                          ),
                                                          e.target.checked
                                                      )
                                                    : e.target.checked
                                                      ? ALL_TICKED
                                                      : NONE_TICKED
                                            )
                                        }
                                    />
                                }
                                label={t(
                                    needle
                                        ? 'block.filter.allFound'
                                        : 'block.filter.all'
                                )}
                            />
                            {shown.map((r) => (
                                <FormControlLabel
                                    key={r.value}
                                    className={styles.row}
                                    control={
                                        <Checkbox
                                            size="small"
                                            checked={isTicked(ticks, r.value)}
                                            onChange={(e) =>
                                                setTicks(
                                                    tick(
                                                        ticks,
                                                        [r.value],
                                                        e.target.checked
                                                    )
                                                )
                                            }
                                        />
                                    }
                                    label={
                                        <>
                                            <span className={styles.text}>
                                                {r.text ||
                                                    t('block.filter.blank')}
                                            </span>
                                            <span className={styles.count}>
                                                {r.count}
                                            </span>
                                        </>
                                    }
                                />
                            ))}
                        </div>
                        {list?.truncated && (
                            <Typography variant="body2" color="text.secondary">
                                {t('block.filter.truncated', {
                                    count: LIST_LIMIT,
                                })}
                            </Typography>
                        )}
                    </>
                ) : (
                    <>
                        {drafts.map((d, i) => (
                            <Box key={i} className={styles.condition}>
                                <TextField
                                    select
                                    size="small"
                                    value={d.op}
                                    onChange={(e) =>
                                        setDraft(i, {
                                            op: e.target.value as FilterOp,
                                            values: d.values.length
                                                ? d.values
                                                : [''],
                                        })
                                    }
                                    slotProps={{
                                        htmlInput: {
                                            'aria-label': t('block.filter.op'),
                                        },
                                    }}
                                    sx={{width: 150, flexShrink: 0}}
                                >
                                    {FILTER_OPS.map((op) => (
                                        <MenuItem key={op} value={op}>
                                            {t(`block.filter.ops.${op}`)}
                                        </MenuItem>
                                    ))}
                                </TextField>
                                {(d.op === 'in' || d.op === 'notIn') &&
                                d.values.length > 1 ? (
                                    // A list somebody else wrote, next to
                                    // another condition: shown, not retyped.
                                    <Typography
                                        variant="body2"
                                        className={styles.text}
                                    >
                                        {d.values.join(', ')}
                                    </Typography>
                                ) : (
                                    Array.from(
                                        {length: operandCount(d.op)},
                                        (_, at) => (
                                            <TextField
                                                key={at}
                                                size="small"
                                                fullWidth
                                                value={d.values[at] ?? ''}
                                                error={
                                                    problems[i] === 'notNumeric'
                                                }
                                                onChange={(e) =>
                                                    setOperand(
                                                        i,
                                                        at,
                                                        e.target.value
                                                    )
                                                }
                                                slotProps={{
                                                    htmlInput: {
                                                        'aria-label':
                                                            t(
                                                                'block.filter.value'
                                                            ),
                                                    },
                                                }}
                                            />
                                        )
                                    )
                                )}
                                {drafts.length > 1 && (
                                    <IconButton
                                        size="small"
                                        aria-label={String(
                                            t('block.filter.removeCondition')
                                        )}
                                        onClick={() =>
                                            setDrafts(
                                                drafts.filter((_, j) => j !== i)
                                            )
                                        }
                                    >
                                        <CloseIcon fontSize="small" />
                                    </IconButton>
                                )}
                            </Box>
                        ))}
                        {problems.includes('notNumeric') && (
                            <Typography variant="body2" color="error">
                                {t('block.filter.notNumeric')}
                            </Typography>
                        )}
                        <Button
                            size="small"
                            startIcon={<AddIcon />}
                            onClick={() =>
                                setDrafts([...drafts, {op: 'in', values: ['']}])
                            }
                        >
                            {t('block.filter.addCondition')}
                        </Button>
                    </>
                )}
                {list?.sharesRows && (
                    <Alert severity="warning" sx={{mt: 1.5}}>
                        {t('block.filter.sharesRows')}
                    </Alert>
                )}
            </DialogContent>
            <DialogActions>
                {own.length > 0 && (
                    <Button
                        onClick={() =>
                            onApply(withFieldConditions(conditions, field, []))
                        }
                        sx={{mr: 'auto'}}
                    >
                        {t('block.filter.clearField')}
                    </Button>
                )}
                <Button onClick={onClose}>{t('block.common.cancel')}</Button>
                <Button
                    variant="contained"
                    disabled={!ready}
                    onClick={() =>
                        onApply(withFieldConditions(conditions, field, next))
                    }
                >
                    {t('block.filter.apply')}
                </Button>
            </DialogActions>
        </Dialog>
    )
}

/** Asked before a one-click filter hides what stands beside the block. */
export const SharedRowsDialog = ({
    onConfirm,
    onClose,
}: {
    onConfirm: () => void
    onClose: () => void
}) => {
    const {t} = useTranslation()
    return (
        <Dialog open onClose={onClose} maxWidth="xs" fullWidth>
            <DialogTitle>{t('block.filter.sharesRowsTitle')}</DialogTitle>
            <DialogContent>
                <DialogContentText>
                    {t('block.filter.sharesRows')}
                </DialogContentText>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{t('block.common.cancel')}</Button>
                <Button variant="contained" onClick={onConfirm}>
                    {t('block.filter.filterAnyway')}
                </Button>
            </DialogActions>
        </Dialog>
    )
}

/** "12 / 3,000 rows": says records are hidden, and brings them back. */
export const FilterBadge = ({
    name,
    shown,
    total,
    stale,
    onReapply,
    onClear,
}: {
    /** The block's name, where the badge is not on the block itself. */
    name?: string
    shown: number
    total: number
    stale?: boolean
    onReapply?: () => void
    onClear: () => void
}) => {
    const {t, i18n} = useTranslation()
    const n = (v: number) => v.toLocaleString(i18n.language)
    return (
        <span
            className={`${styles.badge} ${stale ? styles.stale : ''}`}
            data-testid="filter-badge"
            // The block underneath is dragged by its edge.
            onMouseDown={(e) => e.stopPropagation()}
        >
            <FilterIcon sx={{fontSize: 13}} />
            {name && <span className={styles.name}>{name}</span>}
            {t('block.filter.shown', {shown: n(shown), total: n(total)})}
            {stale && onReapply && (
                <Tooltip title={t('block.filter.staleTip')} arrow>
                    <button
                        type="button"
                        className={styles.action}
                        onClick={onReapply}
                    >
                        <RefreshIcon sx={{fontSize: 13}} />
                        {t('block.filter.reapply')}
                    </button>
                </Tooltip>
            )}
            <Tooltip title={t('block.filter.clear')} arrow>
                <button
                    type="button"
                    className={styles.action}
                    aria-label={String(t('block.filter.clear'))}
                    onClick={onClear}
                >
                    <CloseIcon sx={{fontSize: 13}} />
                </button>
            </Tooltip>
        </span>
    )
}
