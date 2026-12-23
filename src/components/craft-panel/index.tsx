import {useTranslation} from 'react-i18next'
import {
    Box,
    Button,
    FormControl,
    IconButton,
    MenuItem,
    Select,
    Tooltip,
} from '@mui/material'
import CloseIcon from '@mui/icons-material/Close'
import AutoAwesomeIcon from '@mui/icons-material/AutoAwesomeOutlined'
import ManageIcon from '@mui/icons-material/SettingsOutlined'
import {Selection, SelectedData, CellLayout} from 'logisheets-engine'
import {useEffect, useMemo, useRef, useState} from 'react'
import {useEngine} from '@/core/engine/provider'
import {hydrateEnumSetsFromWorkbook} from '@/core/blocks/enum-hydrate'
import {buildSelectedDataFromCell, isErrorMessage} from 'logisheets-engine'
import {
    callerRegistry,
    getCraftState,
    setCraftState,
    makeCraftStorage,
    makeDataConnections,
    registerCraftInputHandler,
    setActiveCraft,
    type CraftInputHandler,
} from 'logisheets-core'
import {CALLER_UUID_PARAM_KEY} from '@/core/permissions/patch'
import {makeCraftAi, craftIdFromSrc} from '@/core/craft-ai'
import {createAppCraftStore} from '@/components/watson/lib/craft-store-web'
import {
    findCraftEntry,
    getCraftPackageStore,
    getCraftRegistry,
} from '@/core/craft-packages'
import {loadInstalledCraftPage} from '@/core/craft-packages/loader'
import {CraftManager, type CraftManagerTab} from './craft-manager'
import {getDataConnectionsBackend, queryLedger} from '@/core/data-connections'
import type {AiRole} from 'logisheets-logician'
import {injectCraftInteractionAPIs} from '@/components/craft-interaction'
import {blockEditBus} from '@/components/block-interface/edit-bus'
import {createCraftEventHub, createWorkbookChangeEmitter} from './events'
import {globalStore} from '@/store'
import {getLocale} from '@/core/i18n/i18n'
import {toast} from 'react-toastify'
import {
    Dialog,
    DialogActions,
    DialogContent,
    DialogContentText,
    DialogTitle,
} from '@/ui/dialog'

/**
 * `/lights-out/index.html` → `/lights-out/index.html?lang=zh-CN`.
 *
 * The parameter is the craft's earliest notice of the host's language; the
 * name matches the one the app itself takes (see core/i18n). A craft that does
 * not speak the language simply ignores it.
 */
function withLocaleParam(src: string, locale: string): string {
    const sep = src.includes('?') ? '&' : '?'
    return `${src}${sep}lang=${encodeURIComponent(locale)}`
}

type CraftPanelProps = {
    open: boolean
    selectedData?: SelectedData
    setSelectedData: (data: SelectedData) => void
    setActiveSheet: (index: number) => void
    setCellLayouts: (data: CellLayout[]) => void
    // Lets the active craft suppress the cell selection entirely (see
    // `win.setSelectionSuppressed`). Reset whenever the active craft changes.
    setSelectionSuppressed: (suppressed: boolean) => void
    onClose: () => void
    // Deep-link entry: craft to show initially (see core/craft-deeplink.ts).
    initialCraftSrc?: string
}

export const CraftPanel = ({
    open,
    onClose,
    selectedData,
    setSelectedData,
    setActiveSheet,
    setCellLayouts,
    setSelectionSuppressed,
    initialCraftSrc,
}: CraftPanelProps) => {
    const {t, i18n} = useTranslation()
    // A craft's panel label in the language the host is speaking, falling back
    // to English and then to the craft's path — a registry entry with one name
    // for every language stores it under `en`.
    const craftLabel = (label: Record<string, string>) =>
        label[getLocale()] ?? label.en ?? Object.values(label)[0] ?? ''
    // The craft registry, fixed at startup: this distribution's built-ins
    // (crafts.config.json, selected by CRAFT_DIST — add crafts there, not
    // here) followed by the crafts the user installed. Tools-only crafts have
    // no page, so the panel does not offer them.
    const tools = useMemo(() => getCraftRegistry().filter((e) => e.hasUi), [])
    // `iframeSrc` is the craft's KEY (`/<craftId>/index.html`), the string the
    // host keys craft state, block ownership and canvas input by. For a
    // built-in it is also the page's URL; an installed craft's page is built
    // by the loader (see `iframeUrl`).
    const [iframeSrc, setIframeSrc] = useState(() => {
        const wanted = initialCraftSrc ?? __DEFAULT_CRAFT__
        return tools.some((e) => e.key === wanted)
            ? wanted
            : (tools[0]?.key ?? wanted)
    })
    const [managerOpen, setManagerOpen] = useState(false)
    const [managerTab, setManagerTab] = useState<CraftManagerTab>('installed')
    // One store over every craft, so a craft's manifest and tool module are
    // fetched (or read from the package store) and cached once.
    const craftStore = useMemo(() => createAppCraftStore(), [])
    // A craft is asking the AI right now; the header shows it.
    const [aiBusy, setAiBusy] = useState(false)
    // Pending consent request, if a craft has asked and the user has not
    // answered yet. Asked once per craft, and it shows what the craft will say.
    const [aiConsent, setAiConsent] = useState<{
        craftId: string
        roles: readonly AiRole[]
        resolve: (ok: boolean) => void
    } | null>(null)
    /**
     * The URL the iframe actually loads: the craft's path plus the language
     * the host is speaking.
     *
     * A craft learns the language twice. `window.locale` (injected below) is
     * authoritative and follows a live switch, but it only lands once the
     * iframe has loaded and `inject()` has run — a paint or two after the
     * craft's own markup is on screen. Its markup is written in one language,
     * so on a host speaking the other one the craft visibly flashed the wrong
     * language before correcting itself. `?lang=` is readable while the page
     * is still parsing, so the craft can paint right the first time.
     *
     * Frozen per craft (deps: `iframeSrc` only). Recomputing it on a language
     * change would change `src` and RELOAD the running craft, throwing away
     * its state — a switch is already delivered live through `win.locale` and
     * the onLocaleChange listeners.
     *
     * An installed craft has no server path: the loader builds its page from
     * the package store as a blob URL (same-origin, so `inject()` still
     * reaches its window) with `window.locale` preset in place of `?lang=`.
     * Undefined while that is being built; the blob URLs are revoked when the
     * panel switches craft.
     */
    const [iframeUrl, setIframeUrl] = useState<string | undefined>(undefined)
    useEffect(() => {
        const entry = findCraftEntry(iframeSrc)
        if (entry?.source !== 'installed' || !entry.manifest) {
            setIframeUrl(withLocaleParam(iframeSrc, getLocale()))
            return
        }
        setIframeUrl(undefined)
        let cancelled = false
        let dispose: (() => void) | undefined
        loadInstalledCraftPage(
            getCraftPackageStore(),
            entry.manifest,
            getLocale()
        ).then(
            (page) => {
                if (cancelled) {
                    page.dispose()
                    return
                }
                dispose = page.dispose
                setIframeUrl(page.url)
            },
            (e) => {
                if (cancelled) return
                toast.error(
                    String(
                        t('ui.craft.pageLoadFailed', {
                            message: e instanceof Error ? e.message : String(e),
                        })
                    )
                )
            }
        )
        return () => {
            cancelled = true
            dispose?.()
        }
    }, [iframeSrc])
    const iframeRef = useRef<HTMLIFrameElement | null>(null)
    // Every `window.on<Event>` the craft subscribes through. It outlives
    // `inject()` re-runs (one per selection change) and is cleared only when
    // the panel switches craft — see ./events for why not on close.
    const hub = useMemo(() => createCraftEventHub(), [])
    const engine = useEngine()
    const DATA_SERVICE = engine.getDataService()
    const BLOCK_MANAGER = engine.getBlockManager()

    // Installs the host API (`window.workbook`, `window.onCanvasInput`, …) on
    // the craft's window. It runs from the iframe's load event, AFTER the
    // craft's own scripts have started, so a craft must wait for these globals
    // (poll until present) rather than read them at module top level.
    const inject = () => {
        const iframe = iframeRef.current
        if (!iframe) return

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const win = iframe.contentWindow as any
        if (!win) return

        const craftId = iframeSrc
        // Registered under the bare craft id, NOT the src key: the registry
        // hands this id back as the engine actor, and a block's saved `owner`
        // is the bare id. Keyed by src, a craft was a stranger to its own
        // blocks and was refused anything their policy kept for the owner.
        const craftUuid = callerRegistry.getCraftUuid(craftIdFromSrc(craftId))

        win.selection = {
            sheetIdx: DATA_SERVICE.getCurrentSheetIdx(),
            data: selectedData,
        } as Selection
        const stepAuthor = `craft:${craftIdFromSrc(craftId)}`
        win.workbook = wrapWorkbookForCraft(
            DATA_SERVICE.getWorkbook(),
            craftUuid,
            stepAuthor,
            async () => {
                try {
                    await hydrateEnumSetsFromWorkbook(
                        DATA_SERVICE.getWorkbook() as never,
                        BLOCK_MANAGER.enumSetManager
                    )
                } catch {
                    // Only labels are at stake; the write itself succeeded.
                }
            }
        )
        win.__craftUuid = craftUuid
        // The keys (`/<id>/index.html`) of every craft the panel offers,
        // built-in and installed.
        win.installedCrafts = tools.map((t) => t.key)
        win.blockManager = BLOCK_MANAGER
        win.setCellLayouts = setCellLayouts
        win.setSelection = (sheetIdx: number, row: number, col: number) => {
            setActiveSheet(sheetIdx)
            const data = buildSelectedDataFromCell(row, col, 'none')
            setSelectedData(data)
        }
        // Manually pin the viewport. Either axis can be omitted to keep
        // its current value. Useful when a craft wants to jump-to-block
        // but suppress the auto-scroll's horizontal offset (e.g. keep
        // anchorX=0 after a setSelection on a deep-down block whose
        // colStart is already 0).
        win.setAnchor = (anchorX?: number, anchorY?: number) => {
            void engine.render(anchorX, anchorY)
        }
        // The language the host is speaking, so a craft that also speaks it can
        // follow. A craft with one language ignores both of these and keeps
        // working — the host states a fact, the craft decides what to do with
        // it. The value is a BCP-47 tag ('en', 'zh-CN'), the same string the
        // host uses internally.
        win.locale = getLocale()
        win.onLocaleChange = (cb: (locale: string) => void) =>
            hub.subscribe('locale', cb)

        // Host UI controls a craft might want to toggle (e.g. switching
        // into temp mode for a series of speculative edits, or pinning
        // block overlays open while the craft sets up tables).
        win.uiSettings = {
            // A craft may open temp mode (and is then recorded as its opener),
            // but turning it off while steps are waiting would strand them on
            // a branch nothing shows: that request is ignored until the steps
            // are accepted or discarded.
            setTempMode: (v: boolean) => {
                if (v) {
                    globalStore.setTempMode(true, stepAuthor)
                    return
                }
                void (async () => {
                    const steps =
                        await DATA_SERVICE.getWorkbook().getTempSteps()
                    if (isErrorMessage(steps) || steps.length === 0) {
                        globalStore.setTempMode(false)
                    }
                })()
            },
            getTempMode: () => globalStore.isTempMode,
            setAlwaysShowBlockInfo: (v: boolean) =>
                globalStore.setAlwaysShowBlockInfo(v),
            getAlwaysShowBlockInfo: () => globalStore.alwaysShowBlockInfo,
            // Which shortcut table the grid answers to: 'excel' on desktop,
            // 'web' in a browser, which keeps chords like Ctrl+T, Ctrl+9 and
            // Ctrl+=/- for itself (see `Keymap` in the engine's shortcuts).
            // Fixed for the session, so a craft showing shortcut hints reads
            // it once.
            getKeymap: (): 'web' | 'excel' => engine.getConfig().keymap,
        }
        // Subscribe to user-driven edits committed through the
        // block-interface widgets (bool/enum/datetime/fieldRef/
        // multiSelectRef). Returns a disposer the craft can call to stop
        // listening. Crafts may register multiple callbacks.
        win.onBlockCellEdit = (
            cb: Parameters<typeof blockEditBus.on>[0]
        ): (() => void) => hub.subscribe('blockCellEdit', cb)
        // Subscribe to workbook changes: any committed write — the user's,
        // undo/redo, another craft's or this craft's own. A burst of writes
        // arrives as one call, `cb({version})`; compare `version` with one you
        // saved to skip your own writes. Fires while the panel is hidden too.
        // Returns a disposer.
        win.onWorkbookChange = (
            cb: (change: {version?: number}) => void
        ): (() => void) => hub.subscribe('workbook', cb)
        // Craft → host message channel. Crafts call this to surface
        // setup errors, validation hits, or completion notes to the
        // user via the existing toast system. Levels match react-
        // toastify's API; unknown levels fall back to `info`.
        //
        // Contract:
        //   notifyCraft(level: 'error'|'warn'|'info'|'success', msg: string)
        //
        // Returns void, fire-and-forget. The craft shouldn't depend on
        // the host being available; calls are wrapped in try/catch on
        // the craft side (see `notifyHost` in the factory simulator).
        type NotifyLevel = 'error' | 'warn' | 'info' | 'success'
        win.notifyCraft = (level: NotifyLevel, message: string) => {
            const text = String(message ?? '')
            if (!text) return
            switch (level) {
                case 'error':
                    toast.error(text)
                    break
                case 'warn':
                    toast.warn(text)
                    break
                case 'success':
                    toast.success(text)
                    break
                case 'info':
                default:
                    toast.info(text)
            }
        }
        // Craft state persistence. A craft pushes its own opaque JSON state
        // here; the host folds it into the saved workbook's AppData and hands
        // it back on the next load. The host never parses the string — the
        // craft owns its schema. Keyed by craftId (this iframe's src), which
        // is stable across sessions, so state round-trips to the right craft.
        win.setCraftState = (json: string) => setCraftState(craftId, json)
        win.getCraftState = (): string | undefined => getCraftState(craftId)
        // Device-scoped, per-craft key/value storage (localStorage on the web,
        // the app-data dir on desktop). Unlike craft state above, this does NOT
        // ride the workbook — it persists across documents on this machine.
        // Bound to craftId so a craft only ever sees its own namespace.
        win.craftStorage = makeCraftStorage(craftId)
        // SQL against connections the user saved in the host (desktop only;
        // absent elsewhere, which crafts must check). Passwords stay in the
        // OS keychain — see docs/craft/data-connections.md. Must agree with
        // hostCapabilities(), which advertises `dataConnections` to installs.
        const dataBackend = getDataConnectionsBackend()
        if (dataBackend)
            win.dataConnections = makeDataConnections(
                dataBackend,
                () => {
                    setManagerTab('connections')
                    setManagerOpen(true)
                },
                queryLedger
            )
        // The craft→AI channel: the craft asks one of its declared @aiRoles a
        // question, and the model reads what it needs through the craft's own
        // read-only tools. Rebuilt per craft so consent and the busy indicator
        // are scoped to the one asking.
        win.craftAi = makeCraftAi({
            craftId: craftIdFromSrc(craftId),
            store: craftStore,
            workbook: DATA_SERVICE.getWorkbook(),
            requestConsent: (id, roles) =>
                new Promise<boolean>((resolve) =>
                    setAiConsent({craftId: id, roles, resolve})
                ),
            onBusy: setAiBusy,
        })
        // Canvas input capability: the craft registers a handler that runs —
        // synchronously — before the engine handles a mouse/keyboard event on
        // any spreadsheet canvas, and decides whether the engine should still
        // handle it. Only fires while this craft is active (panel open + this
        // craft selected); see the setActiveCraft effect below.
        win.onCanvasInput = (handler: CraftInputHandler) =>
            registerCraftInputHandler(craftId, handler)
        // Global canvas zoom (1 = 100%, clamped to the engine's zoom limits).
        // Applies to every view — the engine shares one worker/workbook —
        // which is why it's a global control. The engine already zooms on
        // Ctrl/⌘+wheel and pinch by itself; this is for a craft that wants to
        // set a specific factor (e.g. "fit the board").
        win.setCanvasZoom = (factor: number) => engine.setZoom(factor)
        win.getCanvasZoom = (): number => engine.getZoom()
        // Show/hide cell VALUES (text) across every view. Worker-global, like
        // zoom/gridlines — fills, borders and gridlines keep rendering; only the
        // cell text is toggled. A craft that writes labels into cells (e.g.
        // fuse-beads writing the bead code) uses this to switch them on/off.
        win.setShowCellValues = (show: boolean) =>
            engine.setShowCellValues(!!show)
        win.getShowCellValues = (): boolean => engine.getShowCellValues()
        // Let a craft that doesn't use the cell selection (e.g. a painting
        // craft like fuse-beads) hide it while active. While suppressed the
        // host forces the selection to the empty "none" state, so no highlight
        // box shows and the craft's own setSelection jumps sheets without
        // selecting a cell. Reset when the active craft changes (below).
        win.setSelectionSuppressed = (suppressed: boolean) =>
            setSelectionSuppressed(!!suppressed)
        // Subscribe to sheet-selection changes. The craft passes a callback;
        // the host invokes it with the current Selection whenever the selection
        // moves (see the effect below) and returns a disposer. Registration
        // survives inject() re-runs because the listener set lives in a ref.
        win.onSelectionChange = (cb: (s: Selection) => void): (() => void) =>
            hub.subscribe('selection', cb)
        injectCraftInteractionAPIs(win)
    }

    // Mark this craft active for canvas-input routing only while the panel is
    // open AND this craft is the selected one. When closed or switched away,
    // the active craft is cleared so canvas events flow straight to the engine.
    useEffect(() => {
        setActiveCraft(open ? iframeSrc : null)
        // Selection suppression belongs to whichever craft is active now; clear
        // it on every craft switch / panel close so it never leaks to the next
        // craft (or to normal spreadsheet use). A craft that wants it re-opts in
        // via win.setSelectionSuppressed after it loads.
        setSelectionSuppressed(false)
        return () => setActiveCraft(null)
    }, [open, iframeSrc, setSelectionSuppressed])

    // A different craft is taking over: the previous page's callbacks belong
    // to a realm that is going away. Only on a craft switch — closing the
    // panel hides the iframe but keeps the page, whose subscriptions were made
    // once at load and must keep working when it reopens. Dropped here rather
    // than in the iframe's `onLoad`, which fires AFTER the incoming craft may
    // already have registered its own (see whenHostReady in the crafts).
    useEffect(() => () => hub.clear(), [iframeSrc, hub])

    // Feed the hub from the host's own sources.
    useEffect(
        () =>
            blockEditBus.on((e) => {
                hub.emit('blockCellEdit', e)
            }),
        [hub]
    )
    useEffect(() => {
        const workbook = DATA_SERVICE.getWorkbook()
        const emitter = createWorkbookChangeEmitter(
            async () => {
                const v = await workbook.getVersion()
                return typeof v === 'number' ? v : undefined
            },
            (change) => hub.emit('workbook', change)
        )
        const onChange = () => emitter.notify()
        engine.on('cellChange', onChange)
        return () => engine.off('cellChange', onChange)
    }, [engine, DATA_SERVICE, hub])

    useEffect(() => {
        inject()
    }, [
        selectedData,
        DATA_SERVICE,
        BLOCK_MANAGER,
        setCellLayouts,
        setSelectedData,
        setActiveSheet,
        iframeSrc,
        // A language switch has to reach `win.locale` too, or a craft that
        // reads it on demand would keep answering with the old one.
        i18n.language,
    ])

    // Tell crafts that subscribed. Separate from inject() so a craft that
    // re-renders on the callback sees the new `win.locale` already in place.
    useEffect(() => {
        hub.emit('locale', getLocale())
    }, [i18n.language, hub])

    // Push selection changes to subscribed crafts. Declared after the inject()
    // effect so it runs second — window.selection is already refreshed by the
    // time listeners fire — and it also hands each callback the fresh Selection.
    useEffect(() => {
        const selection: Selection = {
            sheetIdx: DATA_SERVICE.getCurrentSheetIdx(),
            data: selectedData,
        } as Selection
        hub.emit('selection', selection)
    }, [selectedData, DATA_SERVICE, hub])

    // Fills its slot in the left dock (the dock owns positioning + the edge
    // border). Compact header: craft selector + close, then the iframe.
    return (
        <Box
            sx={{
                height: '100%',
                width: '100%',
                display: 'flex',
                flexDirection: 'column',
                backgroundColor: '#f2f4f7',
            }}
        >
            <Box
                sx={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 1,
                    p: 1,
                }}
            >
                <FormControl size="small" fullWidth>
                    <Select
                        value={iframeSrc}
                        onChange={(e) => setIframeSrc(e.target.value as string)}
                    >
                        {tools.map((tool) => (
                            <MenuItem
                                key={tool.key}
                                value={tool.key}
                                sx={{fontSize: '0.85rem'}}
                            >
                                {craftLabel(tool.label)}
                            </MenuItem>
                        ))}
                    </Select>
                </FormControl>
                <Tooltip title={String(t('ui.craft.manage.openTip'))}>
                    <IconButton
                        size="small"
                        color="default"
                        aria-label={String(t('ui.craft.manage.openTip'))}
                        onClick={() => {
                            setManagerTab('installed')
                            setManagerOpen(true)
                        }}
                    >
                        <ManageIcon fontSize="small" />
                    </IconButton>
                </Tooltip>
                {aiBusy && (
                    <Tooltip title={String(t('ui.craft.aiBusyTip'))}>
                        <AutoAwesomeIcon
                            fontSize="small"
                            color="primary"
                            aria-label={String(t('ui.craft.aiBusy'))}
                        />
                    </Tooltip>
                )}
                <IconButton
                    size="small"
                    color="default"
                    aria-label={String(t('ui.craft.closePanel'))}
                    onClick={onClose}
                >
                    <CloseIcon fontSize="small" />
                </IconButton>
            </Box>
            <CraftManager
                open={managerOpen}
                initialTab={managerTab}
                onClose={() => setManagerOpen(false)}
            />
            {aiConsent && (
                <Dialog
                    open
                    onClose={() => {
                        aiConsent.resolve(false)
                        setAiConsent(null)
                    }}
                >
                    <DialogTitle>{t('ui.craft.aiConsentTitle')}</DialogTitle>
                    <DialogContent>
                        <DialogContentText sx={{mb: 1}}>
                            {t('ui.craft.aiConsentBody', {
                                craft: aiConsent.craftId,
                            })}
                        </DialogContentText>
                        {/* The exact prompt, so "allow this craft to use AI"
                            is a decision the user can actually make. */}
                        {aiConsent.roles.map((r) => (
                            <Box
                                key={r.name}
                                component="blockquote"
                                sx={{
                                    m: 0,
                                    mt: 1,
                                    pl: 1.5,
                                    borderLeft: '3px solid #e0e0e0',
                                    fontSize: '0.8rem',
                                    color: 'text.secondary',
                                    whiteSpace: 'pre-wrap',
                                }}
                            >
                                {r.system}
                            </Box>
                        ))}
                    </DialogContent>
                    <DialogActions>
                        <Button
                            onClick={() => {
                                aiConsent.resolve(false)
                                setAiConsent(null)
                            }}
                        >
                            {t('ui.craft.aiConsentDeny')}
                        </Button>
                        <Button
                            variant="contained"
                            onClick={() => {
                                aiConsent.resolve(true)
                                setAiConsent(null)
                            }}
                        >
                            {t('ui.craft.aiConsentAllow')}
                        </Button>
                    </DialogActions>
                </Dialog>
            )}
            <Box
                sx={{
                    flex: 1,
                    borderTop: '1px solid #e0e0e0',
                    minHeight: 0,
                }}
            >
                {iframeUrl && (
                    <iframe
                        ref={iframeRef}
                        src={iframeUrl}
                        onLoad={() => {
                            // Re-inject for the freshly loaded document. Listeners
                            // are NOT cleared here — by now the new page may have
                            // registered its own; the craft-change effect above is
                            // what drops the outgoing page's.
                            inject()
                        }}
                        style={{
                            border: 'none',
                            width: '100%',
                            height: '100%',
                            display: 'block',
                        }}
                    />
                )}
            </Box>
        </Box>
    )
}

const TX_METHODS = new Set([
    'handleTransaction',
    'handleTransactionWithoutEvents',
])

/** Whether a transaction created or removed an option list. */
function touchesEnumSets(params: Record<string, unknown>): boolean {
    const tx = params?.transaction as
        {payloads?: readonly {type?: string}[]} | undefined
    return !!tx?.payloads?.some(
        (p) => p?.type === 'upsertEnumSet' || p?.type === 'removeEnumSet'
    )
}

/** The calls that end or cut back temp mode. */
const TEMP_END_METHODS = new Set([
    'commitTempStatus',
    'cleanupTempStatus',
    'rollbackTempStatus',
])

/**
 * Whether a craft may end (or cut back) temp mode right now: only a review it
 * opened itself, and only while every step on it is its own. That keeps a
 * game's "write a move, settle the round" loop working, and keeps a craft
 * from accepting — or throwing away — anyone else's edits under review.
 */
async function craftMayEndTempMode(
    workbook: {getTempSteps(): Promise<unknown>},
    author: string
): Promise<boolean> {
    if (!globalStore.isTempMode) return true
    if (globalStore.tempModeOpenedBy !== author) return false
    const steps = await workbook.getTempSteps()
    if (isErrorMessage(steps) || !Array.isArray(steps)) return false
    return (steps as readonly {meta?: {author?: string}}[]).every(
        (s) => s.meta?.author === author
    )
}

function wrapWorkbookForCraft<T extends object>(
    workbook: T,
    craftUuid: string,
    author: string,
    onEnumSetsChanged: () => Promise<void>
): T {
    return new Proxy(workbook, {
        get(target, prop, receiver) {
            const original = Reflect.get(target, prop, receiver)
            if (
                typeof original === 'function' &&
                typeof prop === 'string' &&
                TEMP_END_METHODS.has(prop)
            ) {
                return async (...args: unknown[]) => {
                    const ok = await craftMayEndTempMode(
                        target as unknown as {
                            getTempSteps(): Promise<unknown>
                        },
                        author
                    )
                    if (!ok) {
                        // Addressed to the craft's author, not shown to users.
                        return {
                            msg:
                                `${prop} refused: temp mode holds edits this ` +
                                'craft did not make (or it did not open temp ' +
                                'mode). Only the user can accept or discard them.',
                            ty: 0,
                        }
                    }
                    return (original as (...a: unknown[]) => unknown).apply(
                        target,
                        args
                    )
                }
            }
            if (
                typeof original === 'function' &&
                typeof prop === 'string' &&
                TX_METHODS.has(prop)
            ) {
                return async (params: Record<string, unknown>) => {
                    // The host, not the craft, names who made a step: the
                    // history, the review list and the origin recorded on a
                    // block must not be spoofable. The step's name and
                    // description are the craft's own, kept as given.
                    const tx = params?.transaction as
                        {meta?: Record<string, unknown>} | undefined
                    const transaction = tx && {
                        ...tx,
                        meta: {...tx.meta, author},
                    }
                    const out = await (
                        original as (p: unknown) => unknown
                    ).call(target, {
                        ...params,
                        ...(transaction ? {transaction} : {}),
                        [CALLER_UUID_PARAM_KEY]: craftUuid,
                    })
                    // The host's registry is hydrated from the workbook on
                    // FILE OPEN, which never happens for a set a craft creates
                    // while running: the engine then validates the field
                    // correctly and the cell still renders its raw id, because
                    // only the registry knows the label. Re-hydrate when a
                    // transaction touched the sets.
                    if (touchesEnumSets(params)) await onEnumSetsChanged()
                    return out
                }
            }
            return typeof original === 'function'
                ? original.bind(target)
                : original
        },
    })
}
