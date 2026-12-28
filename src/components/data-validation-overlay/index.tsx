import {AlertIcon} from '@/ui/icons'
import {tokens} from '@/ui/theme'
import {useCallback, useEffect, useState} from 'react'
import {observer} from 'mobx-react-lite'
import {Box, Tooltip} from '@mui/material'
import type {Grid} from 'logisheets-engine'
import {visibleRuns, xForColStart, yForRowStart} from 'logisheets-engine'
import type {CellInfo} from 'logisheets-web'
import {isErrorMessage} from 'logisheets-web'
import {interpretValidation} from 'logisheets-core'
import {useEngine, useWorkbook} from '@/core/engine/provider'
import {LeftTop} from '@/core/settings'

interface InvalidCell {
    row: number
    col: number
    message: string
}

export interface DataValidationOverlayProps {
    grid: Grid
    /** This view's active sheet index. */
    activeSheet: number
}

/**
 * Flags cells whose value violates an Excel data-validation rule. It reuses the
 * per-cell validation shadow (`CellInfo.validationShadow`, the rule's boolean
 * result) surfaced by the engine and the shared `interpretValidation` logic —
 * the same mechanism the block interface uses for its cells, generalized to
 * normal grid cells.
 *
 * No input-time enforcement: we only mark. The set of invalid cells is fetched
 * for the visible window (one `getCells` call) and refreshed when the window
 * changes or the workbook signals a cell change; badge positions recompute from
 * the current `grid` on every render, so they track scrolling.
 */
export const DataValidationOverlay = observer(function DataValidationOverlay({
    grid,
    activeSheet,
}: DataValidationOverlayProps) {
    const engine = useEngine()
    const workbook = useWorkbook()
    const [invalid, setInvalid] = useState<readonly InvalidCell[]>([])

    const rows = grid.rows
    const cols = grid.columns
    const hasWindow = rows.length > 0 && cols.length > 0
    // Frozen lines and the scrolled ones are read apart: the rows between them
    // are scrolled past, and there can be hundreds of thousands.
    const rowRuns = visibleRuns(rows, grid.freeze?.rowCount)
    const colRuns = visibleRuns(cols, grid.freeze?.colCount)
    // Re-fetch only when the visible window (not every scroll pixel) changes.
    const boundsKey = JSON.stringify([rowRuns, colRuns])

    const refresh = useCallback(async () => {
        if (!hasWindow) {
            setInvalid([])
            return
        }
        const windows = rowRuns.flatMap(([r0, r1]) =>
            colRuns.map(([c0, c1]) => ({r0, r1, c0, c1}))
        )
        const read = await Promise.all(
            windows.map(({r0, r1, c0, c1}) =>
                workbook.getCells({
                    sheetIdx: activeSheet,
                    startRow: r0,
                    startCol: c0,
                    endRow: r1,
                    endCol: c1,
                })
            )
        )
        const out: InvalidCell[] = []
        read.forEach((cells, i) => {
            if (isErrorMessage(cells)) return
            const {r0, c0, c1} = windows[i]
            const width = c1 - c0 + 1
            cells.forEach((ci: CellInfo, idx: number) => {
                const shadow = ci.validationShadow
                if (shadow === undefined) return
                const violation = interpretValidation(
                    {sheetIdx: activeSheet, row: 0, col: 0, formula: ''},
                    shadow as never
                )
                if (!violation) return
                out.push({
                    row: r0 + Math.floor(idx / width),
                    col: c0 + (idx % width),
                    message: violation.message,
                })
            })
        })
        setInvalid(out)
        // boundsKey captures the runs and hasWindow.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [workbook, activeSheet, boundsKey])

    useEffect(() => {
        refresh()
        const cb = () => refresh()
        engine.on('cellChange', cb)
        return () => engine.off('cellChange', cb)
    }, [engine, refresh])

    return (
        <>
            {invalid.map(({row, col, message}) => {
                const colInfo = cols.find(
                    (c: {idx: number; width: number}) => c.idx === col
                )
                const rowInfo = rows.find(
                    (r: {idx: number; height: number}) => r.idx === row
                )
                if (!colInfo || !rowInfo) return null // scrolled out of view
                // Offset by the frozen row/column headers so positions are
                // relative to the overlay root (which covers the headers too).
                const x = xForColStart(col, grid) + LeftTop.width
                const y = yForRowStart(row, grid) + LeftTop.height
                return (
                    <Box
                        key={`${row}-${col}`}
                        sx={{
                            position: 'absolute',
                            left: `${x}px`,
                            top: `${y}px`,
                            width: `${colInfo.width}px`,
                            height: `${rowInfo.height}px`,
                            display: 'flex',
                            alignItems: 'flex-start',
                            justifyContent: 'flex-end',
                            pointerEvents: 'none',
                        }}
                    >
                        <Tooltip title={message}>
                            <Box
                                sx={{
                                    pointerEvents: 'auto',
                                    display: 'flex',
                                    px: '2px',
                                    backgroundColor: tokens.color.warningTint,
                                    color: tokens.color.warning,
                                    borderBottomLeftRadius: '3px',
                                    cursor: 'default',
                                }}
                            >
                                <AlertIcon sx={{fontSize: 12}} />
                            </Box>
                        </Tooltip>
                    </Box>
                )
            })}
        </>
    )
})
