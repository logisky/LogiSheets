<script lang="ts">
    import type { Grid } from '$types/index'
    import { hiddenLineGaps, hostWindow, toA1notation } from './utils'
    import UnhideHandle from './UnhideHandle.svelte'
    import HeaderResizer from './HeaderResizer.svelte'

    interface Props {
        grid: Grid | null
        selectedColumnRange?: [number, number]
        leftTopWidth?: number
        leftTopHeight?: number
        onSelectColumn?: (col: number) => void
        onSelectColumnRange?: (startCol: number, endCol: number) => void
        onContextMenu?: (col: number, e: MouseEvent) => void
        onResizeCol?: (colIdx: number, deltaPx: number) => void
        onAutoFitCol?: (colIdx: number) => void
        /** Show hidden columns `from..=to` again */
        onUnhideCols?: (from: number, to: number) => void
    }

    let {
        grid = null,
        selectedColumnRange = undefined,
        leftTopWidth = 32,
        leftTopHeight = 24,
        onSelectColumn,
        onSelectColumnRange,
        onContextMenu,
        onResizeCol,
        onAutoFitCol,
        onUnhideCols,
    }: Props = $props()

    let hostEl: HTMLDivElement | undefined = $state()

    function isSelected(colIdx: number): boolean {
        if (!selectedColumnRange) return false
        return colIdx >= selectedColumnRange[0] && colIdx <= selectedColumnRange[1]
    }

    function findColIdxAt(x: number): number | undefined {
        if (!grid) return undefined
        let acc = -grid.subOffsetX
        for (const c of grid.columns) {
            acc += c.width
            if (x < acc) return c.idx
        }
        return grid.columns.at(-1)?.idx
    }

    function handleMouseDown(downIdx: number, e: MouseEvent) {
        const win = hostWindow(e.target)
        if (e.button !== 0) return // left-click only
        e.preventDefault()
        e.stopPropagation()
        if (!grid) return

        // Initial single selection
        onSelectColumn?.(downIdx)

        const handleMouseMove = (me: MouseEvent) => {
            const r = hostEl?.getBoundingClientRect()
            const x = me.clientX - (r?.left ?? 0)
            const currIdx = findColIdxAt(x) ?? downIdx
            const start = Math.min(downIdx, currIdx)
            const end = Math.max(downIdx, currIdx)
            onSelectColumnRange?.(start, end)
        }

        const handleMouseUp = (ue: MouseEvent) => {
            win.removeEventListener('mousemove', handleMouseMove)
            win.removeEventListener('mouseup', handleMouseUp)
            const r = hostEl?.getBoundingClientRect()
            const x = ue.clientX - (r?.left ?? 0)
            const upIdx = findColIdxAt(x) ?? downIdx
            const start = Math.min(downIdx, upIdx)
            const end = Math.max(downIdx, upIdx)
            onSelectColumnRange?.(start, end)
        }

        win.addEventListener('mousemove', handleMouseMove)
        win.addEventListener('mouseup', handleMouseUp)
    }

    function handleContextMenu(colIdx: number, e: MouseEvent) {
        e.preventDefault()
        e.stopPropagation()
        
        // Select the column if not already selected
        if (!selectedColumnRange || colIdx < selectedColumnRange[0] || colIdx > selectedColumnRange[1]) {
            onSelectColumn?.(colIdx)
        }
        
        onContextMenu?.(colIdx, e)
    }

    // Compute positions using reduce pattern like the original React code
    function getColumnPositions(columns: Grid['columns'], subOffsetX: number) {
        const result: { col: Grid['columns'][0]; x: number; rightEdge: number }[] = []
        let x = -subOffsetX
        for (const col of columns) {
            result.push({ col, x, rightEdge: x + col.width })
            x += col.width
        }
        return result
    }

    const gaps = $derived(
        grid
            ? hiddenLineGaps(
                  grid.columns.map((c) => ({ idx: c.idx, size: c.width })),
                  grid.anchorX, grid.subOffsetX,
              )
            : [],
    )

    // Double-clicking a boundary fits the line before it — unless lines are
    // hidden there: then, as in Excel, it shows them again.
    function onBoundaryDoubleClick(idx: number) {
        const gap = gaps.find((g) => g.from === idx + 1)
        if (gap) onUnhideCols?.(gap.from, gap.to)
        else onAutoFitCol?.(idx)
    }
</script>

<div
    class="column-headers"
    style="left: {leftTopWidth}px; top: 0; height: {leftTopHeight}px;"
    bind:this={hostEl}
>
    {#if grid?.columns}
        {#each getColumnPositions(grid.columns, grid.subOffsetX) as { col, x, rightEdge }}
            <button
                class="column-header"
                class:selected={isSelected(col.idx)}
                style="left: {x}px; width: {col.width}px;"
                onmousedown={(e) => handleMouseDown(col.idx, e)}
                oncontextmenu={(e) => handleContextMenu(col.idx, e)}
            >
                {toA1notation(col.idx)}
            </button>
            <!-- Resize handle at right edge of each column -->
            <HeaderResizer
                orientation="col"
                x={rightEdge}
                y={0}
                length={leftTopHeight}
                onResizeEnd={(deltaPx) => onResizeCol?.(col.idx, deltaPx)}
                onAutoFit={() => onBoundaryDoubleClick(col.idx)}
            />
        {/each}
        {#each gaps as gap (gap.from)}
            <UnhideHandle
                orientation="col"
                pos={gap.pos}
                onUnhide={() => onUnhideCols?.(gap.from, gap.to)}
            />
        {/each}
    {/if}
</div>

<style>
    .column-headers {
        position: absolute;
        right: 0;
        /* `clip`, not just `hidden`: a hidden overflow is still a scroll
           container, and focusing a header button that pokes past the edge
           (MUI hands focus back after a menu closes) scrolled it — sliding
           the headers off the grid they label. `hidden` stays as fallback. */
        overflow: hidden;
        overflow: clip;
        z-index: 1;
        background: var(--logisheets-header-bg, #fafafa);
        border-bottom: 1px solid var(--logisheets-line, #e0e0e0);
    }

    .column-header {
        position: absolute;
        top: 0;
        height: 100%;
        display: flex;
        align-items: center;
        justify-content: center;
        background: transparent;
        border: none;
        border-right: 1px solid var(--logisheets-line, #eee);
        cursor: pointer;
        font-family: var(--logisheets-font, inherit);
        font-size: 12px;
        color: var(--logisheets-header-text, #333);
        padding: 0;
        box-sizing: border-box;
        user-select: none;
    }

    .column-header:hover {
        background: var(--logisheets-header-hover, #e8e8e8);
    }

    .column-header.selected {
        background: var(--logisheets-header-selected-bg, #e3f2fd);
        color: var(--logisheets-header-selected-text, #0d47a1);
        font-weight: 600;
    }
</style>
