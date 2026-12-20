/**
 * Following an agent's session: one Follower at a time, polled while it has
 * anything left to do, with the workbook locked against the app's own writes
 * until the user stops following.
 *
 * The first workbook it opens asks before replacing the user's, as any open
 * does; declining cancels the follow. After that the workbooks are the
 * agent's, so its restarts replace them without asking (`withoutLoadConfirm`).
 * Opening a file of one's own stops following first: replaying onto it would
 * edit the wrong workbook.
 */

import {useCallback, useEffect, useRef, useState} from 'react'
import {
    Follower,
    setCraftState,
    type FollowClient,
    type FollowerStatus,
    type FollowSessionInfo,
} from 'logisheets-core'
import {useEngine} from '@/core/engine/provider'
import {followSource, setFollowing} from '@/core/follow'
import {withoutLoadConfirm} from '@/components/workbook-load-confirm'
import {globalStore} from '@/store'

/** How often the log is read while following. */
const POLL_MS = 500

/** The user declined to replace their workbook: not an error, a cancel. */
class Declined extends Error {}

export interface FollowView {
    session: string
    info?: FollowSessionInfo
    status: FollowerStatus
}

export interface FollowControls {
    /** The session followed, or undefined when none is. */
    view: FollowView | undefined
    /** Follow `session`, replacing the open workbook. */
    start: (session: string) => Promise<void>
    /** Stop following and hand the workbook back for editing. */
    stop: () => Promise<void>
}

interface Running {
    follower: Follower
    session: string
    timer: number | undefined
    stopped: boolean
    busy: boolean
}

/**
 * @param openBytes opens `.xlsx` bytes as the app's workbook, with all of a
 * file-open's bookkeeping; false when it did not open.
 */
export function useFollow(
    openBytes: (bytes: Uint8Array, name: string) => Promise<boolean>
): FollowControls {
    const engine = useEngine()
    const [view, setView] = useState<FollowView | undefined>()
    const running = useRef<Running | undefined>(undefined)
    // The latest opener, without restarting the poll when it changes.
    const open = useRef(openBytes)
    open.current = openBytes

    const tick = useCallback(
        async (run: Running, first: boolean): Promise<void> => {
            if (run.stopped || run.busy) return
            run.busy = true
            window.clearTimeout(run.timer)
            const before = run.follower.current.applied
            let status: FollowerStatus
            try {
                status = first
                    ? await run.follower.start()
                    : await run.follower.poll()
            } catch (e) {
                if (e instanceof Declined) {
                    run.busy = false
                    if (running.current === run) await stopRef.current()
                    return
                }
                status = {
                    ...run.follower.current,
                    state: {
                        kind: 'stopped',
                        reason: e instanceof Error ? e.message : String(e),
                    },
                }
            } finally {
                run.busy = false
            }
            if (run.stopped) return
            if (status.applied !== before) {
                // Replayed writes are the engine's truth already; the canvas
                // and the History panel learn of them here.
                const grid = engine.getGrid()
                if (grid) await engine.render(grid.anchorX, grid.anchorY)
                globalStore.refreshHistory()
            }
            setView({
                session: run.session,
                info: run.follower.session,
                status,
            })
            const kind = status.state.kind
            if (kind === 'following' || kind === 'waiting') {
                run.timer = window.setTimeout(
                    () => void tick(run, false),
                    POLL_MS
                )
            }
        },
        [engine]
    )

    const stopRef = useRef<() => Promise<void>>(async () => {})
    const stop = useCallback(async () => {
        const run = running.current
        running.current = undefined
        setView(undefined)
        setFollowing(false)
        if (run === undefined) return
        run.stopped = true
        window.clearTimeout(run.timer)
        await run.follower.release()
    }, [])
    stopRef.current = stop

    const start = useCallback(
        async (session: string) => {
            await stop()
            // Whether the user's own workbook has been replaced yet.
            let replaced = false
            const follower = new Follower(
                followSource(session),
                {
                    open: async (bytes, name) => {
                        // Named for the agent: the log's own file names
                        // (base-1.xlsx) mean nothing to the user.
                        const who =
                            follower.session?.author
                                .replace(/^ai:/, '')
                                .trim() || 'agent'
                        const load = () => open.current(bytes, `${who}.xlsx`)
                        const opened = replaced
                            ? await withoutLoadConfirm(load)
                            : await load()
                        if (!opened) {
                            if (!replaced) throw new Declined()
                            throw new Error(
                                `could not open ${name}, where the session starts`
                            )
                        }
                        replaced = true
                        return {
                            client: engine
                                .getDataService()
                                .getWorkbook() as unknown as FollowClient,
                        }
                    },
                    setCraftState,
                },
                {engine: __ENGINE_VERSION__, key: crypto.randomUUID()}
            )
            const run: Running = {
                follower,
                session,
                timer: undefined,
                stopped: false,
                busy: false,
            }
            running.current = run
            setFollowing(true)
            await tick(run, true)
        },
        [engine, stop, tick]
    )

    // Leaving the app's view releases the lock with it.
    useEffect(() => () => void stop(), [stop])

    return {view, start, stop}
}
