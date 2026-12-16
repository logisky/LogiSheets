/**
 * Following an agent's session from the desktop app: where the sessions are
 * and how their files are read. The replay itself is logisheets-core's
 * `Follower`; the logs are written by a logisheets-mcp server started with
 * `--follow`, into the app's data directory (see src-tauri/src/follow.rs).
 *
 * Desktop only: a browser page cannot read another process's files.
 */

import type {FollowSessionInfo, FollowSource} from 'logisheets-core'
import {isTauri, tauriInvoke} from '@/core/tauri'

export interface FollowSessionEntry {
    info: FollowSessionInfo
    /** Milliseconds since the epoch the log last grew. */
    updatedAt: number
    /** Bytes in the log: 0 for a session that has not changed anything. */
    logBytes: number
}

export function canFollow(): boolean {
    return isTauri()
}

let following = false

/** True while a session is followed: the workbook takes no writes of ours. */
export function isFollowing(): boolean {
    return following
}

export function setFollowing(on: boolean): void {
    following = on
}

/** Every session on this machine, most recently active first. */
export function listFollowSessions(): Promise<FollowSessionEntry[]> {
    return tauriInvoke<FollowSessionEntry[]>('follow_list')
}

function fromBase64(b64: string): Uint8Array {
    const bin = atob(b64)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
}

/** Reads one session's files through the desktop shell. */
export function followSource(session: string): FollowSource {
    return {
        read: async (file, offset) =>
            fromBase64(
                await tauriInvoke<string>('follow_read', {
                    session,
                    file,
                    offset,
                })
            ),
    }
}
