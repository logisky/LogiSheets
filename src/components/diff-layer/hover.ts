/**
 * The hover card: which mark the pointer rests on, after a short delay so
 * the card does not chase the mouse across the grid. The layer takes no
 * pointer events, so this is a document-level hit test.
 */

import {useEffect, useState} from 'react'
import type {Grid} from 'logisheets-engine'
import type {
    TempBlockChange,
    TempCellChange,
    TempPropChange,
} from 'logisheets-web'
import {globalStore} from '@/store'
import type {LineMark} from '@/components/temp-mode/review-model'
import {hitTest, type HitTarget, type Rect} from './geometry'
import {TAG_ATTR, type TagTargets} from './tags'

const HOVER_DELAY_MS = 300
/** How far around a tag still counts as on it. */
const TAG_PAD = 2

export type CardState = HitTarget & {
    /** Width of the layer, to flip the card left near the right edge. */
    hostWidth: number
}

/**
 * The tag under the pointer, by its drawn size: tags hold text of any
 * length and language, so no fixed box fits them.
 */
function tagAt(
    container: Element,
    clientX: number,
    clientY: number,
    origin: DOMRect,
    targets: TagTargets
): HitTarget | null {
    for (const el of container.querySelectorAll<HTMLElement>(
        `:scope > [${TAG_ATTR}]`
    )) {
        const b = el.getBoundingClientRect()
        if (
            clientX < b.left - TAG_PAD ||
            clientX > b.right + TAG_PAD ||
            clientY < b.top - TAG_PAD ||
            clientY > b.bottom + TAG_PAD
        )
            continue
        const target = targets.get(el.getAttribute(TAG_ATTR)!)
        if (!target) continue
        const rect: Rect = {
            x: b.left - origin.left,
            y: b.top - origin.top,
            w: b.width,
            h: b.height,
        }
        return {...target, rect}
    }
    return null
}

export function useHoverCard(
    rootRef: React.RefObject<HTMLDivElement | null>,
    grid: Grid | null,
    changes: readonly TempCellChange[],
    lines: readonly LineMark[],
    blocks: readonly TempBlockChange[],
    props: readonly TempPropChange[],
    tags: TagTargets,
    hostWin: Window
): CardState | null {
    const [card, setCard] = useState<CardState | null>(null)

    useEffect(() => {
        // New data or a scrolled grid: whatever the card showed may be gone
        // or elsewhere. The next mouse move opens it again. (The pointed step
        // this layer set was released by the previous run's cleanup.)
        setCard(null)
        if (
            !grid ||
            (changes.length === 0 &&
                lines.length === 0 &&
                blocks.length === 0 &&
                props.length === 0)
        )
            return
        let timer: ReturnType<typeof setTimeout> | undefined
        let pending: unknown = null
        // Whether this layer set the pointed step. Each view has a layer of
        // its own, all listening to the same window: one the pointer is not
        // over must not clear what another one is showing.
        let owned = false
        const clear = () => {
            if (timer) clearTimeout(timer)
            timer = undefined
            pending = null
        }
        const release = () => {
            clear()
            setCard(null)
            if (owned) globalStore.setPointedTempStep(null)
            owned = false
        }
        const onMove = (e: MouseEvent) => {
            const root = rootRef.current
            if (!root) return
            const box = root.getBoundingClientRect()
            const x = e.clientX - box.left
            const y = e.clientY - box.top
            if (x < 0 || y < 0 || x >= box.width || y >= box.height) {
                release()
                return
            }
            const host = {w: box.width, h: box.height}
            const hit =
                (root.parentElement &&
                    tagAt(
                        root.parentElement,
                        e.clientX,
                        e.clientY,
                        box,
                        tags
                    )) ||
                hitTest(grid, x, y, host, {changes, lines, blocks, props})
            if (!hit) {
                release()
                return
            }
            // A prop hit is a fresh array each move: compare what it holds.
            const target = hit.change ?? hit.line ?? hit.block ?? hit.props?.[0]
            if (target === pending) return
            clear()
            pending = target
            const found: CardState = {...hit, hostWidth: box.width}
            // A seam's card sits by the pointer, not at the layer's edge (a
            // seam has no thickness; its tag does).
            if (found.line?.kind === 'removed' && hit.rect.w * hit.rect.h === 0)
                found.rect = found.line.isRow
                    ? {x, y: found.rect.y, w: 0, h: 0}
                    : {x: found.rect.x, y, w: 0, h: 0}
            const step = found.change
                ? found.change.step
                : found.line
                  ? found.line.parts[0].step
                  : found.block
                    ? found.block.step
                    : Math.max(...found.props!.flatMap((p) => p.steps))
            timer = setTimeout(() => {
                setCard(found)
                globalStore.setPointedTempStep(step)
                owned = true
            }, HOVER_DELAY_MS)
        }
        const doc = hostWin.document
        doc.addEventListener('mousemove', onMove)
        return () => {
            clear()
            if (owned) globalStore.setPointedTempStep(null)
            doc.removeEventListener('mousemove', onMove)
        }
    }, [rootRef, grid, changes, lines, blocks, props, tags, hostWin])

    return card
}
