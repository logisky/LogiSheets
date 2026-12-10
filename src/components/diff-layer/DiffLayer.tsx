/**
 * DiffLayer — marks what the open review changed, on the grid.
 *
 * One canvas over the engine's, painted with `mix-blend-mode: multiply` so
 * a tint darkens the cell beneath it instead of covering its text. Four
 * marks, one per kind of change (see `TempChangeKind`):
 *
 *   - written:      amber fill; touching cells merge into one region with a
 *                   single hairline round the outside and none inside.
 *   - cleared:      the same fill, plus the old value in grey, struck through,
 *                   so an emptied cell does not look untouched.
 *   - recalculated: no fill, a small amber corner at the bottom right (Excel
 *                   puts comments top right; this keeps clear of them).
 *   - styleOnly:    a dashed hairline only.
 *
 * While a step is singled out in the review panel, every other step's marks
 * fade. Hovering a mark opens a card with before/after, the formula and the
 * step that made it. The layer never takes a pointer event: hover is a
 * document-level hit test, so clicks and drags reach the grid untouched.
 */

import {FC, useEffect, useMemo, useRef, useState} from 'react'
import {observer} from 'mobx-react-lite'
import {useTranslation} from 'react-i18next'
import type {Grid} from 'logisheets-engine'
import {
    toA1notation,
    xForColEnd,
    xForColStart,
    yForRowEnd,
    yForRowStart,
} from 'logisheets-engine'
import type {TempCellChange} from 'logisheets-web'
import {globalStore} from '@/store'
import {outlineEdges, stepMadeChange} from '@/components/temp-mode/review-model'
import {
    authorKind,
    authorText,
    stepLabel,
} from '@/components/temp-mode/step-text'
import {valueToString} from './types'
import styles from './diff-layer.module.scss'

/** Matches LeftTop in EngineCanvas: the row/column header sizes. */
const LeftTop = {width: 32, height: 24}

/** Temp mode's amber (see temp-mode.module.scss). */
const FILL = '#fcefd4'
const EDGE = '#e9b44c'
const GHOST = '#98a2b3'
/** How far the marks of steps not in focus fade. */
const FADED = 0.3
const CORNER = 6
const HOVER_DELAY_MS = 300

export interface DiffLayerProps {
    grid: Grid | null
    sheetIdx: number
}

interface Rect {
    x: number
    y: number
    w: number
    h: number
}

function cellRect(grid: Grid, row: number, col: number): Rect {
    const x = LeftTop.width + xForColStart(col, grid)
    const y = LeftTop.height + yForRowStart(row, grid)
    return {
        x,
        y,
        w: Math.max(0, LeftTop.width + xForColEnd(col, grid) - x),
        h: Math.max(0, LeftTop.height + yForRowEnd(row, grid) - y),
    }
}

function visible(grid: Grid, c: {row: number; col: number}): boolean {
    const r0 = grid.rows[0]?.idx
    const r1 = grid.rows[grid.rows.length - 1]?.idx
    const c0 = grid.columns[0]?.idx
    const c1 = grid.columns[grid.columns.length - 1]?.idx
    if (r0 === undefined || c0 === undefined) return false
    return c.row >= r0 && c.row <= r1! && c.col >= c0 && c.col <= c1!
}

function paint(
    ctx: CanvasRenderingContext2D,
    grid: Grid,
    changes: readonly TempCellChange[],
    focus: number | null
) {
    const alphaOf = (c: TempCellChange) =>
        focus === null || stepMadeChange(c, focus) ? 1 : FADED

    // Cells, then the outline over them, then the corners on top.
    for (const c of changes) {
        if (c.kind !== 'written' && c.kind !== 'cleared') continue
        const r = cellRect(grid, c.row, c.col)
        ctx.globalAlpha = alphaOf(c)
        ctx.fillStyle = FILL
        ctx.fillRect(r.x, r.y, r.w, r.h)
        if (c.kind === 'cleared') ghostText(ctx, r, valueToString(c.oldValue))
    }

    const outline = (
        group: readonly TempCellChange[],
        dash: number[]
    ): void => {
        const byPlace = new Map(group.map((c) => [`${c.row}:${c.col}`, c]))
        ctx.strokeStyle = EDGE
        ctx.lineWidth = 1
        ctx.setLineDash(dash)
        for (const e of outlineEdges(group)) {
            const c = byPlace.get(`${e.row}:${e.col}`)!
            const r = cellRect(grid, e.row, e.col)
            // Half-pixel offsets keep a 1px line crisp.
            const x0 = Math.round(r.x) + 0.5
            const y0 = Math.round(r.y) + 0.5
            const x1 = Math.round(r.x + r.w) - 0.5
            const y1 = Math.round(r.y + r.h) - 0.5
            ctx.globalAlpha = alphaOf(c)
            ctx.beginPath()
            if (e.side === 'top') line(ctx, x0, y0, x1 + 1, y0)
            if (e.side === 'bottom') line(ctx, x0, y1, x1 + 1, y1)
            if (e.side === 'left') line(ctx, x0, y0, x0, y1 + 1)
            if (e.side === 'right') line(ctx, x1, y0, x1, y1 + 1)
            ctx.stroke()
        }
        ctx.setLineDash([])
    }
    outline(
        changes.filter((c) => c.kind === 'written' || c.kind === 'cleared'),
        []
    )
    outline(
        changes.filter((c) => c.kind === 'styleOnly'),
        [3, 2]
    )

    ctx.fillStyle = EDGE
    for (const c of changes) {
        if (c.kind !== 'recalculated') continue
        const r = cellRect(grid, c.row, c.col)
        const size = Math.min(CORNER, r.w / 2, r.h / 2)
        ctx.globalAlpha = alphaOf(c)
        ctx.beginPath()
        ctx.moveTo(r.x + r.w - 1, r.y + r.h - 1 - size)
        ctx.lineTo(r.x + r.w - 1, r.y + r.h - 1)
        ctx.lineTo(r.x + r.w - 1 - size, r.y + r.h - 1)
        ctx.closePath()
        ctx.fill()
    }
    ctx.globalAlpha = 1
}

function line(
    ctx: CanvasRenderingContext2D,
    x0: number,
    y0: number,
    x1: number,
    y1: number
) {
    ctx.moveTo(x0, y0)
    ctx.lineTo(x1, y1)
}

/** The old value of a cleared cell, grey and struck through. */
function ghostText(ctx: CanvasRenderingContext2D, r: Rect, text: string) {
    if (!text) return
    const size = Math.max(9, Math.min(12, r.h - 6))
    ctx.save()
    ctx.beginPath()
    ctx.rect(r.x, r.y, r.w, r.h)
    ctx.clip()
    ctx.font = `${size}px system-ui, sans-serif`
    ctx.fillStyle = GHOST
    ctx.textBaseline = 'middle'
    const x = r.x + 3
    const y = r.y + r.h / 2
    ctx.fillText(text, x, y)
    const w = Math.min(ctx.measureText(text).width, r.w - 6)
    ctx.fillRect(x, Math.round(y), w, 1)
    ctx.restore()
}

export const DiffLayer: FC<DiffLayerProps> = observer(function DiffLayer({
    grid,
    sheetIdx,
}) {
    const rootRef = useRef<HTMLDivElement>(null)
    const canvasRef = useRef<HTMLCanvasElement>(null)
    const [size, setSize] = useState({w: 0, h: 0})

    const show = globalStore.isTempMode && globalStore.showTempChanges
    const all = globalStore.tempChanges
    const changes = useMemo(
        () => (show ? all.filter((c) => c.sheetIdx === sheetIdx) : []),
        [show, all, sheetIdx]
    )
    const focus = globalStore.focusedTempStep

    useEffect(() => {
        const root = rootRef.current
        if (!root) return
        const measure = () =>
            setSize((prev) =>
                prev.w === root.clientWidth && prev.h === root.clientHeight
                    ? prev
                    : {w: root.clientWidth, h: root.clientHeight}
            )
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(root)
        return () => observer.disconnect()
    }, [])

    useEffect(() => {
        const canvas = canvasRef.current
        if (!canvas) return
        const dpr = window.devicePixelRatio || 1
        canvas.width = Math.round(size.w * dpr)
        canvas.height = Math.round(size.h * dpr)
        const ctx = canvas.getContext('2d')
        if (!ctx) return
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        ctx.clearRect(0, 0, size.w, size.h)
        if (!grid || changes.length === 0) return
        const inView = changes.filter((c) => visible(grid, c))
        ctx.save()
        // Never over the row/column headers.
        ctx.beginPath()
        ctx.rect(LeftTop.width, LeftTop.height, size.w, size.h)
        ctx.clip()
        paint(ctx, grid, inView, focus)
        ctx.restore()
    }, [grid, changes, focus, size])

    const card = useHoverCard(rootRef, grid, changes)

    // The card is a sibling, not a child: the root multiplies onto the grid,
    // and a card inside it would let the cells show through.
    return (
        <>
            <div ref={rootRef} className={styles['diff-root']}>
                <canvas
                    ref={canvasRef}
                    className={styles['diff-canvas']}
                    style={{width: size.w, height: size.h}}
                />
            </div>
            {card && <ChangeCard {...card} />}
        </>
    )
})

interface CardState {
    change: TempCellChange
    rect: Rect
    /** Width of the layer, to flip the card left near the right edge. */
    hostWidth: number
}

/**
 * Which change the pointer rests on, after a short delay so the card does
 * not chase the mouse across the grid.
 */
function useHoverCard(
    rootRef: React.RefObject<HTMLDivElement | null>,
    grid: Grid | null,
    changes: readonly TempCellChange[]
): CardState | null {
    const [card, setCard] = useState<CardState | null>(null)

    useEffect(() => {
        if (!grid || changes.length === 0) {
            setCard(null)
            globalStore.setPointedTempStep(null)
            return
        }
        let timer: ReturnType<typeof setTimeout> | undefined
        let pending: TempCellChange | null = null
        const clear = () => {
            if (timer) clearTimeout(timer)
            timer = undefined
            pending = null
        }
        const onMove = (e: MouseEvent) => {
            const root = rootRef.current
            if (!root) return
            const box = root.getBoundingClientRect()
            const x = e.clientX - box.left
            const y = e.clientY - box.top
            const inCells =
                x >= LeftTop.width &&
                y >= LeftTop.height &&
                x < box.width &&
                y < box.height
            const hit = inCells
                ? changes.find((c) => {
                      if (!visible(grid, c)) return false
                      const r = cellRect(grid, c.row, c.col)
                      return (
                          x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h
                      )
                  })
                : undefined
            if (!hit) {
                clear()
                setCard(null)
                globalStore.setPointedTempStep(null)
                return
            }
            if (hit === pending) return
            clear()
            pending = hit
            timer = setTimeout(() => {
                setCard({
                    change: hit,
                    rect: cellRect(grid, hit.row, hit.col),
                    hostWidth: box.width,
                })
                globalStore.setPointedTempStep(hit.step)
            }, HOVER_DELAY_MS)
        }
        document.addEventListener('mousemove', onMove)
        return () => {
            clear()
            document.removeEventListener('mousemove', onMove)
        }
    }, [rootRef, grid, changes])

    useEffect(() => () => globalStore.setPointedTempStep(null), [])

    return card
}

const CARD_WIDTH = 240

const ChangeCard = observer(function ChangeCard({
    change,
    rect,
    hostWidth,
}: CardState) {
    const {t} = useTranslation()
    const step = globalStore.tempSteps[change.step]
    const right = rect.x + rect.w + 8
    const left =
        right + CARD_WIDTH > hostWidth ? rect.x - CARD_WIDTH - 8 : right
    const where = `${toA1notation(change.col)}${change.row + 1}`
    const valueText = (v: TempCellChange['oldValue']) =>
        valueToString(v) || String(t('ui.tempMode.card.blank'))
    const formulaChanged = change.oldFormula !== change.newFormula

    return (
        <div
            className={styles['diff-card']}
            style={{left: Math.max(LeftTop.width, left), top: rect.y}}
            data-testid="temp-change-card"
        >
            <div className={styles['card-head']}>
                <b>{where}</b> · {t(`ui.tempMode.kind.${change.kind}`)}
            </div>
            {change.kind !== 'styleOnly' && (
                <div className={styles['card-values']}>
                    <span className={styles['card-key']}>
                        {t('ui.tempMode.card.before')}
                    </span>
                    <span className={styles['card-old']}>
                        {valueText(change.oldValue)}
                    </span>
                    <span className={styles['card-key']}>
                        {t('ui.tempMode.card.after')}
                    </span>
                    <span>{valueText(change.newValue)}</span>
                </div>
            )}
            {formulaChanged ? (
                <>
                    {change.oldFormula !== undefined && (
                        <div
                            className={`${styles['card-formula']} ${styles['card-old']}`}
                        >
                            ={change.oldFormula}
                        </div>
                    )}
                    {change.newFormula !== undefined && (
                        <div className={styles['card-formula']}>
                            ={change.newFormula}
                        </div>
                    )}
                </>
            ) : (
                change.newFormula !== undefined && (
                    <div className={styles['card-formula']}>
                        ={change.newFormula}
                    </div>
                )
            )}
            {step && (
                <div className={styles['card-step']}>
                    {t(
                        change.kind === 'recalculated'
                            ? 'ui.tempMode.card.causedBy'
                            : 'ui.tempMode.card.madeBy',
                        {n: step.idx + 1}
                    )}
                    <span
                        className={`${styles['card-author']} ${
                            styles[`author-${authorKind(step.author)}`]
                        }`}
                    >
                        {authorText(step.author, t)}
                    </span>
                    <span className={styles['card-label']}>
                        {stepLabel(step.label, t)}
                    </span>
                </div>
            )}
        </div>
    )
})

export default DiffLayer
