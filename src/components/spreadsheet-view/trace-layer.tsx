import {useEffect, useId, useRef, useState, type ReactNode} from 'react'
import {observer} from 'mobx-react-lite'
import {useTranslation} from 'react-i18next'
import TableChartOutlinedIcon from '@mui/icons-material/TableChartOutlined'
import type {Grid} from 'logisheets-engine'
import {xForColEnd, yForRowEnd} from 'logisheets-engine'
import {isErrorMessage} from 'logisheets-web'
import {useWorkbook} from '@/core/engine/provider'
import {globalStore, type TraceRect, type TraceResult} from '@/store'
import {useHostWindow} from '@/ui/popout-window'
import {ContextMenu, ContextMenuItem} from '@/ui/context-menu'
import {LeftTop, visible, type Rect, type Sides} from '../diff-layer/geometry'
import {
    arrow,
    cellCentre,
    nearestCell,
    rangeRef,
    tagBeside,
    tagRightOf,
    traceBox,
    type Point,
} from './trace-geometry'

export interface TraceLayerProps {
    grid: Grid
    activeSheet: number
    /** Select a cell, switching sheets first; follows a sheet tag. */
    goToCell?: (sheetIdx: number, row: number, col: number) => void
}

/**
 * Formula auditing overlay — Excel-style "trace precedents / dependents".
 *
 * Two jobs:
 *  1. Fulfill a pending trace request (raised by the right-click menu). It has
 *     workbook access, so it calls the engine's get_precedents / get_dependents
 *     and publishes the result to the store.
 *  2. Draw it on THIS view's active sheet, as Excel does: the origin cell
 *     boxed amber, every traced range boxed blue, and an arrow between each
 *     range and the origin — from a precedent to the origin, from the origin
 *     to a dependent, with a dot at the arrow's tail. A range partly in view
 *     is drawn as far as it shows; an arrow to a range out of view leads off
 *     the edge towards it. Ranges on other sheets meet the origin at a sheet
 *     tag (a dashed arrow); on those sheets, a tag names the origin instead.
 *
 * Esc clears the trace.
 */
export const TraceLayer = observer(
    ({grid, activeSheet, goToCell}: TraceLayerProps) => {
        const hostWin = useHostWindow()
        const workbook = useWorkbook()
        const req = globalStore.traceRequest

        // Resolve a pending request → store result.
        useEffect(() => {
            if (!req) return
            let cancelled = false
            ;(async () => {
                const rects: TraceRect[] = []
                if (req.kind === 'precedents') {
                    const res = await workbook.getPrecedents({
                        sheetIdx: req.sheetIdx,
                        row: req.row,
                        col: req.col,
                    })
                    if (isErrorMessage(res)) return
                    res.forEach((r) => {
                        rects.push({
                            sheetIdx: r.sheetIdx,
                            startRow: r.startRow,
                            startCol: r.startCol,
                            endRow: r.endRow,
                            endCol: r.endCol,
                            allRows: r.allRows,
                            allCols: r.allCols,
                        })
                    })
                } else {
                    const res = await workbook.getDependents({
                        sheetIdx: req.sheetIdx,
                        startRow: req.row,
                        startCol: req.col,
                        endRow: req.row,
                        endCol: req.col,
                    })
                    if (isErrorMessage(res)) return
                    res.forEach((d) => {
                        rects.push({
                            sheetIdx: d.sheetIdx,
                            startRow: d.row,
                            startCol: d.col,
                            endRow: d.row,
                            endCol: d.col,
                        })
                    })
                }
                const sheets = await workbook.getAllSheetInfo()
                const sheetNames = isErrorMessage(sheets)
                    ? []
                    : sheets.map((x) => x.name)
                if (cancelled) return
                globalStore.setTraceResult({
                    origin: {
                        sheetIdx: req.sheetIdx,
                        row: req.row,
                        col: req.col,
                    },
                    kind: req.kind,
                    rects,
                    sheetNames,
                })
            })()
            return () => {
                cancelled = true
            }
            // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [req?.nonce])

        // Esc clears the active trace.
        useEffect(() => {
            const onKey = (e: KeyboardEvent) => {
                if (e.key === 'Escape' && globalStore.traceResult)
                    globalStore.clearTrace()
            }
            hostWin.addEventListener('keydown', onKey)
            return () => hostWin.removeEventListener('keydown', onKey)
        }, [hostWin])

        const result = globalStore.traceResult
        if (!result) return null
        return (
            <TraceMarks
                grid={grid}
                activeSheet={activeSheet}
                result={result}
                goToCell={goToCell}
            />
        )
    }
)

const BLUE = '#2563eb'
const AMBER = '#d97706'
/** Rough size of a sheet tag, to place it before it has rendered. */
const tagSize = (label: string) => ({w: label.length * 6.5 + 30, h: 22})

interface Ends {
    from: Point
    to: Point
    /** To or from a sheet tag rather than a cell. */
    dashed: boolean
}

interface Tag {
    at: ReturnType<typeof tagBeside>
    label: string
    /** Where clicking goes; several make a menu. */
    targets: {ref: string; sheetIdx: number; row: number; col: number}[]
}

/**
 * Everything one trace draws on one sheet. Laid out fresh on every render:
 * the grid changes as it scrolls, and a trace has a handful of ranges.
 */
const TraceMarks = ({
    grid,
    activeSheet,
    result,
    goToCell,
}: {
    grid: Grid
    activeSheet: number
    result: TraceResult
    goToCell?: (sheetIdx: number, row: number, col: number) => void
}) => {
    const {t} = useTranslation()
    const markerId = `trace-head-${useId().replace(/:/g, '')}`
    const {origin, kind, sheetNames} = result
    const here = (r: {sheetIdx: number}) => r.sheetIdx === activeSheet
    const originHere = here(origin)
    const local = result.rects.filter(here)
    const remote = result.rects.filter((r) => !here(r))
    const lastCol = grid.columns[grid.columns.length - 1]?.idx ?? 0
    const lastRow = grid.rows[grid.rows.length - 1]?.idx ?? 0
    const view = {
        w: LeftTop.width + xForColEnd(lastCol, grid),
        h: LeftTop.height + yForRowEnd(lastRow, grid),
    }
    // Precedents flow into the origin; the origin flows into dependents.
    const towardsOrigin = kind === 'precedents'
    const ends: Ends[] = []
    const link = (target: Point, originAt: Point, dashed: boolean) => {
        const a = towardsOrigin
            ? arrow(target, originAt)
            : arrow(originAt, target)
        ends.push({...a, dashed})
    }

    const boxes: ReactNode[] = []
    local.forEach((rect, i) => {
        const b = traceBox(grid, rect)
        if (b)
            boxes.push(
                <Box
                    key={`t${i}`}
                    box={b}
                    color={BLUE}
                    testId="trace-highlight"
                />
            )
    })

    let tag: Tag | null = null
    const originCell = {row: origin.row, col: origin.col}
    const originRef = rangeRef(
        {
            sheetIdx: origin.sheetIdx,
            startRow: origin.row,
            startCol: origin.col,
            endRow: origin.row,
            endCol: origin.col,
        },
        sheetNames[origin.sheetIdx]
    )
    if (originHere) {
        const o = traceBox(grid, {
            sheetIdx: origin.sheetIdx,
            startRow: origin.row,
            startCol: origin.col,
            endRow: origin.row,
            endCol: origin.col,
        })
        if (o)
            boxes.push(
                <Box key="origin" box={o} color={AMBER} testId="trace-origin" />
            )
        const at = cellCentre(grid, origin.row, origin.col)
        for (const r of local) {
            const c = nearestCell(r, originCell)
            if (c.row === origin.row && c.col === origin.col) continue
            link(cellCentre(grid, c.row, c.col), at, false)
        }
        // Ranges on other sheets meet the origin at one tag beside it —
        // only while the origin is in view, or the tag points at nothing.
        if (remote.length > 0 && visible(grid, originCell)) {
            const targets = remote.map((r) => ({
                ref: rangeRef(r, sheetNames[r.sheetIdx]),
                sheetIdx: r.sheetIdx,
                row: r.allRows ? 0 : r.startRow,
                col: r.allCols ? 0 : r.startCol,
            }))
            const label =
                targets.length > 1
                    ? `${targets[0].ref} +${targets.length - 1}`
                    : targets[0].ref
            const place = tagBeside(at, view, tagSize(label))
            tag = {at: place, label, targets}
            link(place, at, true)
        }
    } else if (local.length > 0) {
        // On a sheet the origin is not on, a tag stands in for it, beside the
        // first range in view.
        const first = local
            .map((r) => traceBox(grid, r))
            .find((b) => b !== null)
        if (first) {
            const label = originRef
            const place = tagRightOf(first.r, view, tagSize(label))
            tag = {
                at: place,
                label,
                targets: [{ref: originRef, ...origin}],
            }
            const topLeft = {
                row: grid.rows[0]?.idx ?? 0,
                col: grid.columns[0]?.idx ?? 0,
            }
            for (const r of local) {
                if (!traceBox(grid, r)) continue
                const c = nearestCell(r, topLeft)
                link(cellCentre(grid, c.row, c.col), place.end, true)
            }
        }
    }

    return (
        <>
            {boxes}
            <svg
                data-testid="trace-arrows"
                style={{
                    position: 'absolute',
                    left: 0,
                    top: 0,
                    width: '100%',
                    height: '100%',
                    pointerEvents: 'none',
                    overflow: 'hidden',
                }}
            >
                <defs>
                    <marker
                        id={markerId}
                        viewBox="0 0 10 10"
                        refX="9"
                        refY="5"
                        markerWidth="7"
                        markerHeight="7"
                        orient="auto-start-reverse"
                    >
                        <path d="M0,0 L10,5 L0,10 z" fill={BLUE} />
                    </marker>
                    <clipPath id={`${markerId}-cells`}>
                        <rect
                            x={LeftTop.width}
                            y={LeftTop.height}
                            width="100000"
                            height="100000"
                        />
                    </clipPath>
                </defs>
                <g clipPath={`url(#${markerId}-cells)`}>
                    {ends.map((e, i) => (
                        <g key={i} data-testid="trace-arrow">
                            <line
                                x1={e.from.x}
                                y1={e.from.y}
                                x2={e.to.x}
                                y2={e.to.y}
                                stroke={BLUE}
                                strokeWidth={1.5}
                                strokeDasharray={e.dashed ? '5 3' : undefined}
                                markerEnd={`url(#${markerId})`}
                            />
                            <circle
                                cx={e.from.x}
                                cy={e.from.y}
                                r={3}
                                fill={BLUE}
                            />
                        </g>
                    ))}
                </g>
            </svg>
            {tag && <SheetTag tag={tag} goToCell={goToCell} t={t} />}
        </>
    )
}

/** A traced range's box; a side cut off by the view (or a whole column's
 * missing ends) is left open. */
const Box = ({
    box,
    color,
    testId,
}: {
    box: {r: Rect; sides: Sides}
    color: string
    testId: string
}) => {
    const edge = (on: boolean) => (on ? `2px solid ${color}` : 'none')
    return (
        <div
            data-testid={testId}
            style={{
                position: 'absolute',
                left: box.r.x,
                top: box.r.y,
                width: box.r.w,
                height: box.r.h,
                boxSizing: 'border-box',
                borderTop: edge(box.sides.top),
                borderRight: edge(box.sides.right),
                borderBottom: edge(box.sides.bottom),
                borderLeft: edge(box.sides.left),
                background: `${color}1f`,
                pointerEvents: 'none',
            }}
        />
    )
}

/** The tag for the other end of a trace on another sheet; click to go. */
const SheetTag = ({
    tag,
    goToCell,
    t,
}: {
    tag: Tag
    goToCell?: (sheetIdx: number, row: number, col: number) => void
    t: ReturnType<typeof useTranslation>['t']
}) => {
    const ref = useRef<HTMLButtonElement>(null)
    const [open, setOpen] = useState(false)
    const go = (x: Tag['targets'][number]) => {
        setOpen(false)
        goToCell?.(x.sheetIdx, x.row, x.col)
    }
    const many = tag.targets.length > 1
    const tip = many
        ? t('ui.trace.otherSheetsTip', {count: tag.targets.length})
        : t('ui.trace.goToTip', {ref: tag.targets[0].ref})
    return (
        <>
            <button
                ref={ref}
                type="button"
                data-testid="trace-sheet-tag"
                title={String(tip)}
                aria-label={String(tip)}
                onClick={() => (many ? setOpen(true) : go(tag.targets[0]))}
                style={{
                    position: 'absolute',
                    left: tag.at.x,
                    top: tag.at.y,
                    transform: `translate(${tag.at.flipX ? '0' : '-100%'}, ${
                        tag.at.flipY ? '0' : '-100%'
                    })`,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    height: 22,
                    padding: '0 6px',
                    border: `1px solid ${BLUE}`,
                    borderRadius: 4,
                    background: '#fff',
                    color: BLUE,
                    font: '11px/1 system-ui, sans-serif',
                    whiteSpace: 'nowrap',
                    cursor: 'pointer',
                    pointerEvents: 'auto',
                    boxShadow: '0 1px 2px rgba(16, 24, 40, 0.08)',
                }}
            >
                <TableChartOutlinedIcon sx={{fontSize: 13}} />
                {tag.label}
            </button>
            {many && (
                <ContextMenu
                    open={open}
                    anchorEl={ref.current}
                    onClose={() => setOpen(false)}
                >
                    {tag.targets.map((x, i) => (
                        <ContextMenuItem
                            key={i}
                            icon={<TableChartOutlinedIcon fontSize="small" />}
                            onClick={() => go(x)}
                        >
                            {x.ref}
                        </ContextMenuItem>
                    ))}
                </ContextMenu>
            )}
        </>
    )
}
