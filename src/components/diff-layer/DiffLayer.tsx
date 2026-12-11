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
 * Rows and columns get two more, kept off the cells so they cover no data:
 *
 *   - inserted:     the run's row numbers / column letters tinted amber.
 *   - removed:      a red seam where the run was, across headers and grid,
 *                   with a small "N rows deleted" tag on it. The engine
 *                   places a gap after the nearest line before it that still
 *                   exists, so it does not drift as lines shift; removals
 *                   that meet at one gap are one seam (see `LineMark`).
 *
 * Blocks the branch created, removed or moved get an outline of their own,
 * with a tag on its top edge naming what happened:
 *
 *   - created:      a dashed amber outline round the block.
 *   - moved:        the same where it is now, and a grey dashed outline
 *                   where it was.
 *   - removed:      a dashed red outline, faintly tinted, where it was.
 *
 * Other changes on the sheet:
 *
 *   - merged:       amber dashes round the merged area; split: red dashes
 *                   round where the merge was.
 *   - row height / column width: an amber bar on the header's moving edge.
 *   - block fields, description, permissions: a tag at the right end of
 *                   the block's top edge naming what changed.
 *
 * While a step is singled out in the review panel, every other step's marks
 * fade. Hovering a mark opens a card with before/after, the formula and the
 * step that made it. The layer never takes a pointer event: hover is a
 * document-level hit test, so clicks and drags reach the grid untouched.
 */

import {FC, useEffect, useMemo, useRef, useState} from 'react'
import {observer} from 'mobx-react-lite'
import type {Grid} from 'logisheets-engine'
import {globalStore} from '@/store'
import {useHostWindow} from '@/ui/popout-window'
import {paintAll, prepare} from './paint'
import {isBlockProp, isSheetProp} from '@/components/temp-mode/prop-text'
import {
    BlockTags,
    blockSettings,
    SeamTags,
    SettingsTags,
    tagTargets,
    HiddenTags,
} from './tags'
import {useHoverCard} from './hover'
import {ChangeCard} from './cards'
import styles from './diff-layer.module.scss'

export interface DiffLayerProps {
    grid: Grid | null
    sheetIdx: number
}

export const DiffLayer: FC<DiffLayerProps> = observer(function DiffLayer({
    grid,
    sheetIdx,
}) {
    const hostWin = useHostWindow()
    const rootRef = useRef<HTMLDivElement>(null)
    const cellsCanvasRef = useRef<HTMLCanvasElement>(null)
    const headersCanvasRef = useRef<HTMLCanvasElement>(null)
    const [size, setSize] = useState({w: 0, h: 0})

    // Marks while reviewing, and while an earlier version is on show.
    const show =
        (globalStore.isTempMode || globalStore.historyViewing !== null) &&
        globalStore.showTempChanges
    const all = globalStore.tempChanges
    const allLines = globalStore.tempLineMarks
    const allBlocks = globalStore.tempBlocks
    const changes = useMemo(
        () => (show ? all.filter((c) => c.sheetIdx === sheetIdx) : []),
        [show, all, sheetIdx]
    )
    const lines = useMemo(
        () => (show ? allLines.filter((l) => l.sheetIdx === sheetIdx) : []),
        [show, allLines, sheetIdx]
    )
    const blocks = useMemo(
        () => (show ? allBlocks.filter((b) => b.sheetIdx === sheetIdx) : []),
        [show, allBlocks, sheetIdx]
    )
    const allProps = globalStore.tempProps
    // What sits on this sheet: merges, sizes, block settings. A sheet's own
    // changes are its tab's business, not the grid's.
    const props = useMemo(
        () =>
            show
                ? allProps.filter(
                      (p) => p.sheetIdx === sheetIdx && !isSheetProp(p)
                  )
                : [],
        [show, allProps, sheetIdx]
    )
    const settings = useMemo(
        () => blockSettings(props.filter(isBlockProp)),
        [props]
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
        const cells = prepare(cellsCanvasRef.current, size, hostWin)
        const headers = prepare(headersCanvasRef.current, size, hostWin)
        if (!cells || !headers) return
        if (
            !grid ||
            (changes.length === 0 &&
                lines.length === 0 &&
                blocks.length === 0 &&
                props.length === 0)
        )
            return
        paintAll(
            cells,
            headers,
            grid,
            {changes, lines, blocks, props},
            focus,
            size
        )
    }, [grid, changes, lines, blocks, props, focus, size, hostWin])

    const tags = useMemo(
        () => tagTargets(lines, blocks, settings, props),
        [lines, blocks, settings, props]
    )
    const card = useHoverCard(
        rootRef,
        grid,
        changes,
        lines,
        blocks,
        props,
        tags,
        hostWin
    )

    // The card is a sibling, not a child: the root multiplies onto the grid,
    // and a card inside it would let the cells show through. The headers are
    // DOM strips stacked above the grid canvas, so their marks need a layer
    // of their own above them; the cell marks stay below charts.
    //
    // The canvases exist only while there is something to paint. They come
    // before the grid's own canvas in the DOM (the stacking above depends on
    // it), so anything that finds the grid as "the first canvas" — tests,
    // and code measuring where the grid is — would find one of these
    // instead, offset by the headers. `data-overlay` marks them for the
    // lookups that run while they are up.
    return (
        <>
            <div ref={rootRef} className={styles['diff-root']}>
                {show && (
                    <canvas
                        ref={cellsCanvasRef}
                        data-overlay=""
                        className={styles['diff-canvas']}
                        style={{width: size.w, height: size.h}}
                    />
                )}
            </div>
            <div className={`${styles['diff-root']} ${styles['diff-headers']}`}>
                {show && (
                    <canvas
                        ref={headersCanvasRef}
                        data-overlay=""
                        className={styles['diff-canvas']}
                        style={{width: size.w, height: size.h}}
                    />
                )}
            </div>
            {grid && (
                <SeamTags grid={grid} lines={lines} focus={focus} host={size} />
            )}
            {grid && (
                <HiddenTags
                    grid={grid}
                    changes={props}
                    focus={focus}
                    host={size}
                />
            )}
            {grid && <BlockTags grid={grid} blocks={blocks} focus={focus} />}
            {grid && (
                <SettingsTags
                    grid={grid}
                    settings={settings}
                    blocks={blocks}
                    focus={focus}
                />
            )}
            {card && <ChangeCard {...card} />}
        </>
    )
})

export default DiffLayer
