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
import type {
    HistoryInfo,
    StepMeta,
    TempStatusDiff,
    TempStepInfo,
} from 'logisheets-web'
import {isErrorMessage} from 'logisheets-engine'
import {useEngine, useOps} from '@/core/engine/provider'
import {globalStore} from '@/store'

export interface TempModeControls {
    /**
     * Keep every step, as a single undo step named by `meta` (any field may
     * be empty), and leave temp mode.
     */
    /** `separate`: keep each step a version of its own (`meta` unused). */
    commit: (meta?: StepMeta, separate?: boolean) => Promise<void>
    /** Keep the first `keep` steps and drop the rest; temp mode stays on. */
    rollback: (keep: number) => Promise<void>
    /** Throw every step away and leave temp mode. */
    discard: () => Promise<void>
    /**
     * Take pending step `id` out and replay the steps after it; see
     * {@link DropRefusal} for when that cannot be done. `null` when done.
     */
    drop: (id: number) => Promise<DropRefusal | null>
    /**
     * Show the workbook as it was right after step `id` (any step of the
     * history; `0` is the start), read-only; `null` (or the latest step)
     * returns to the latest version. Nothing is dropped.
     */
    view: (id: number | null) => Promise<void>
}

/**
 * Why a step was not dropped. Steps are recorded by position, so a later one
 * that relied on it (rows added after rows it added) no longer fits:
 * `dependent` is that step's id. Anything else is `failed`.
 */
export type DropRefusal = {dependent: number} | {failed: string}

/** `Error::StepDependsOnDropped`'s code in the engine's ErrorMessage. */
const STEP_DEPENDS_ON_DROPPED = 10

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

    const commit = useCallback(
        async (meta?: StepMeta, separate = false) => {
            const steps = await stepsNow()
            await ops.commitTempStatusWith(meta ?? {}, separate)
            globalStore.setTempMode(false) // observers clear their diff state
            globalStore.reportTempReview({
                kind: 'commit',
                kept: steps,
                dropped: [],
            })
        },
        [ops, stepsNow]
    )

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

    const drop = useCallback(
        async (id: number): Promise<DropRefusal | null> => {
            const steps = await stepsNow()
            const res = await engine.getWorkbook().dropTempStep({id})
            if (isErrorMessage(res)) {
                // The engine names the step that relied on it first thing:
                // "step 7 depends on step 6, …".
                const dependent = /^step (\d+) depends on/.exec(res.msg)
                return res.ty === STEP_DEPENDS_ON_DROPPED && dependent
                    ? {dependent: Number(dependent[1])}
                    : {failed: res.msg}
            }
            await repaint()
            // Dropping the only step closes the review.
            if (steps.length === 1) globalStore.setTempMode(false)
            globalStore.reportTempReview({
                kind: 'rollback',
                kept: steps.filter((s) => s.id !== id),
                dropped: steps.filter((s) => s.id === id),
            })
            return null
        },
        [engine, stepsNow, repaint]
    )

    const view = useCallback(
        async (id: number | null) => {
            if (await ops.viewVersion(id)) await repaint()
            globalStore.refreshHistory()
        },
        [ops, repaint]
    )

    return {commit, rollback, discard, drop, view}
}

/** Where step `id` is listed: its list's key and steps. */
export function listOf(
    h: HistoryInfo,
    id: number
): {key: string; steps: readonly TempStepInfo[]} | null {
    if (h.pending.some((s) => s.id === id))
        return {key: 'pending', steps: h.pending}
    const main = h.entries.map((e) => e.step)
    if (main.some((s) => s.id === id)) return {key: 'main', steps: main}
    for (const e of h.entries) {
        if (e.children.some((c) => c.id === id))
            return {key: `g:${e.step.id}`, steps: e.children}
    }
    return null
}

/**
 * Keeps the store's picture of the history current: its steps, and the
 * changes the grid marks — those of the section up to the version on show,
 * or, on the latest, of the whole temp branch. Re-read whenever a cell or
 * sheet changes (every step, undo and view switch produces one of those).
 * Idle — nothing read — while temp mode is off, the history panel is closed
 * and no version is on show. Mount it once.
 */
export function useTempReviewSync(): void {
    const engine = useEngine()
    const ops = useOps()

    useEffect(() => {
        let alive = true
        // Replies can arrive out of order; only the latest ask may land.
        let seq = 0
        const refresh = async () => {
            const mine = ++seq
            const wanted =
                globalStore.isTempMode ||
                globalStore.tempReviewPanelOpen ||
                globalStore.historyViewing !== null
            if (!wanted) {
                globalStore.setTempReviewData(null, null, null, null)
                return
            }
            const h = await ops.getHistory()
            const viewing = h.viewing ?? null
            let span: {key: string; steps: readonly TempStepInfo[]} | null =
                null
            let to: number | null = null
            let viewedIdx: number | null = null
            if (viewing !== null) {
                span = listOf(h, viewing)
                if (span) {
                    to = viewing
                    viewedIdx = span.steps.findIndex((s) => s.id === viewing)
                }
            } else if (h.pending.length > 0) {
                span = {key: 'pending', steps: h.pending}
                to = h.pending[h.pending.length - 1].id
            } else if (h.cursor > 0) {
                // Plain browsing: the main history up to the version on show
                // (undone steps have made nothing there). The panel lists
                // what each step changed; the grid stays unmarked — the diff
                // layer only draws in temp mode or while a version is viewed.
                const made = h.entries.slice(0, h.cursor).map((e) => e.step)
                span = {key: 'main', steps: made}
                to = made[made.length - 1].id
            }
            const diff =
                span && to !== null && span.steps.length > 0
                    ? await ops
                          .getHistoryChanges(span.steps[0].id, to)
                          .catch(() => null)
                    : null
            // The panel's lists, each read whole (see `historyDetails`);
            // the marks' diff serves when it already covers the list.
            const lists: [string, readonly TempStepInfo[]][] = []
            if (globalStore.tempReviewPanelOpen) {
                lists.push(['main', h.entries.map((e) => e.step)])
                for (const e of h.entries)
                    if (globalStore.historyExpanded.has(e.step.id))
                        lists.push([`g:${e.step.id}`, e.children])
                lists.push(['pending', h.pending])
            }
            const details = new Map<string, TempStatusDiff>()
            for (const [key, steps] of lists) {
                if (steps.length === 0) continue
                const last = steps[steps.length - 1].id
                const d =
                    span?.key === key && to === last && diff
                        ? diff
                        : await ops
                              .getHistoryChanges(steps[0].id, last)
                              .catch(() => null)
                if (d) details.set(key, d)
            }
            if (!alive || mine !== seq) return
            globalStore.setTempReviewData(h, span, diff, viewedIdx, details)
        }
        const run = () => void refresh().catch(() => undefined)
        const dispose = autorun(() => {
            // Re-read when any of these change.
            void globalStore.isTempMode
            void globalStore.tempReviewPanelOpen
            void globalStore.historyRefreshes
            void globalStore.historyExpanded
            run()
        })
        const onChange = () => queueMicrotask(run)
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
