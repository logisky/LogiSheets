/** The system clipboard, through whichever door the browser leaves open. */

import type {ClipboardContent} from './index'

/**
 * WebKit forgets that a key was pressed while the cells are being fetched, but
 * takes a promise of the content; Chromium remembers, and its promise form
 * would strip the number formats out of the HTML.
 */
function takesPromises(nav: Navigator): boolean {
    return (
        /AppleWebKit/.test(nav.userAgent) &&
        !/Chrome|Chromium|Edg/.test(nav.userAgent) &&
        typeof nav.clipboard?.write === 'function'
    )
}

/**
 * Put `content` on the system clipboard. Call it straight from the key press
 * or click. `false` when the browser refused; content that settles to null
 * leaves the clipboard alone.
 */
export async function writeClipboard(
    win: Window & typeof globalThis,
    content: Promise<ClipboardContent | null>
): Promise<boolean> {
    const nav = win.navigator
    if (takesPromises(nav)) {
        const part = (type: string, key: keyof ClipboardContent) =>
            content.then((c) => {
                if (!c) throw new Error('nothing to copy')
                return new Blob([c[key]], {type})
            })
        try {
            await nav.clipboard.write([
                new win.ClipboardItem({
                    'text/html': part('text/html', 'html'),
                    'text/plain': part('text/plain', 'text'),
                }),
            ])
            return true
        } catch {
            return (await content) === null
        }
    }

    const c = await content
    if (!c) return true
    let done = false
    const fill = (e: ClipboardEvent) => {
        if (!e.clipboardData) return
        e.clipboardData.setData('text/html', c.html)
        e.clipboardData.setData('text/plain', c.text)
        e.preventDefault()
        e.stopImmediatePropagation()
        done = true
    }
    win.document.addEventListener('copy', fill, true)
    try {
        win.document.execCommand('copy')
    } catch {
        // Refused; the async API below is the other way in.
    } finally {
        win.document.removeEventListener('copy', fill, true)
    }
    if (done) return true
    try {
        await nav.clipboard.write([
            new win.ClipboardItem({
                'text/html': new Blob([c.html], {type: 'text/html'}),
                'text/plain': new Blob([c.text], {type: 'text/plain'}),
            }),
        ])
        return true
    } catch {
        return false
    }
}

/**
 * Read the system clipboard outside a paste event, for a menu's Paste. The
 * browser may ask the user first; null when it does not allow it.
 */
export async function readClipboard(
    win: Window & typeof globalThis
): Promise<ClipboardContent | null> {
    const {clipboard} = win.navigator
    if (!clipboard) return null
    try {
        // Unsanitized, or Chromium drops the number formats.
        const read = clipboard.read as (o?: {
            unsanitized: string[]
        }) => Promise<ClipboardItems>
        const items = await read.call(clipboard, {unsanitized: ['text/html']})
        const get = async (type: string) => {
            for (const item of items)
                if (item.types.includes(type))
                    return (await item.getType(type)).text()
            return ''
        }
        return {html: await get('text/html'), text: await get('text/plain')}
    } catch {
        try {
            return {html: '', text: await clipboard.readText()}
        } catch {
            return null
        }
    }
}
