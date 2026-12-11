/**
 * Ending (or cutting back) a temp-mode review — the one implementation of
 * commit, roll back and discard.
 *
 * Temp mode is the workbook's review workspace: every edit made while it is
 * on is a step on the engine's single temp branch, and nothing reaches the
 * workbook until the user decides. There are exactly three decisions — keep
 * every step as one undo step, keep the first N, or keep none — and several
 * surfaces offer them (the bar over the grid, the Watson panel, the toolbar),
 * so they must all mean the same thing: hence one hook, not a copy each.
 *
 * Each decision is reported to the store (`reportTempReview`) with the steps
 * it kept and dropped, which is how Watson learns which of its edits are
 * really in the workbook.
 *
 * Discarding and rolling back need a re-render the commit path doesn't:
 * committing leaves the values on screen where they were, while the other two
 * rewind them underneath a canvas that has no idea.
 */

import {useCallback, useEffect} from 'react'
import {autorun} from 'mobx'
import type {TempStepInfo} from 'logisheets-web'
import {isErrorMessage} from 'logisheets-engine'
import {useEngine, useOps} from '@/core/engine/provider'
import {globalStore} from '@/store'

export interface TempModeControls {
    /** Keep every step, as a single undo step, and leave temp mode. */
    commit: () => Promise<void>
    /** Keep the first `keep` steps and drop the rest; temp mode stays on. */
    rollback: (keep: number) => Promise<void>
    /** Throw every step away and leave temp mode. */
    discard: () => Promise<void>
    /**
     * Show the workbook as it was right after step `step`, read-only; `null`
     * (or the last step) returns to the latest version. Nothing is dropped.
     */
    view: (step: number | null) => Promise<void>
}

export function useTempModeControls(): TempModeControls {
    const engine = useEngine()
    const ops = useOps()

    const stepsNow = useCallback(async (): Promise<readonly TempStepInfo[]> => {
        try {
            return await ops.getTempSteps()
        } catch {
            return []
        }
    }, [ops])

    const repaint = useCallback(async () => {
        // The rewound values are already the engine's truth; the canvas
        // still shows the dropped ones until it is told to paint again.
        const grid = engine.getGrid()
        if (grid) await engine.render(grid.anchorX, grid.anchorY)
    }, [engine])

    const commit = useCallback(async () => {
        const steps = await stepsNow()
        await ops.commitTempStatus()
        globalStore.setTempMode(false) // observers clear their diff state
        globalStore.reportTempReview({kind: 'commit', kept: steps, dropped: []})
    }, [ops, stepsNow])

    const rollback = useCallback(
        async (keep: number) => {
            const steps = await stepsNow()
            if (keep >= steps.length) return
            await ops.rollbackTempStatus(keep)
            await repaint()
            globalStore.reportTempReview({
                kind: 'rollback',
                kept: steps.slice(0, keep),
                dropped: steps.slice(keep),
            })
        },
        [ops, stepsNow, repaint]
    )

    const discard = useCallback(async () => {
        const steps = await stepsNow()
        await ops.cleanupTempStatus()
        await repaint()
        globalStore.setTempMode(false)
        globalStore.reportTempReview({
            kind: 'discard',
            kept: [],
            dropped: steps,
        })
    }, [ops, stepsNow, repaint])

    const view = useCallback(
        async (step: number | null) => {
            if (await ops.viewTempStep(step)) await repaint()
        },
        [ops, repaint]
    )

    return {commit, rollback, discard, view}
}

/**
 * Keeps the store's picture of the open review current: its steps and every
 * changed cell, re-read whenever a cell or sheet changes (every step, undo
 * and rollback produces one of those) and cleared when temp mode turns off.
 * Mount it once; everything else reads `globalStore.tempSteps` /
 * `globalStore.tempChanges`.
 */
export function useTempReviewSync(): void {
    const engine = useEngine()
    const ops = useOps()

    useEffect(() => {
        let alive = true
        // Replies can arrive out of order; only the latest ask may land.
        let seq = 0
        const refresh = () => {
            const mine = ++seq
            if (!globalStore.isTempMode) {
                globalStore.setTempReviewData([], [])
                return
            }
            const workbook = engine.getWorkbook()
            Promise.all([
                ops.getTempSteps().catch(() => [] as const),
                workbook.getTempStatusChanges(),
            ])
                .then(([steps, diff]) => {
                    if (!alive || mine !== seq || !globalStore.isTempMode)
                        return
                    if (isErrorMessage(diff))
                        globalStore.setTempReviewData(steps, [], [])
                    else
                        globalStore.setTempReviewData(
                            steps,
                            diff.cells,
                            diff.lines,
                            diff.viewedStep ?? null,
                            diff.blocks
                        )
                })
                .catch(() => undefined)
        }
        const dispose = autorun(refresh)
        const onChange = () => queueMicrotask(refresh)
        engine.on('cellChange', onChange)
        engine.on('sheetChange', onChange)
        return () => {
            alive = false
            dispose()
            engine.off('cellChange', onChange)
            engine.off('sheetChange', onChange)
        }
    }, [engine, ops])
}
