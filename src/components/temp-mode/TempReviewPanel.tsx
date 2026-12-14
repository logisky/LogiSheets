/**
 * HistoryPanel — the workbook's history, docked on the right. One list, one
 * set of rules: the main history's steps, oldest first, then — while temp
 * mode is on — the steps still waiting for review, which are simply the end
 * of that history.
 *
 * Beside the grid rather than over it, so the cells stay in sight. Each step
 * says what it changed — `You · Edit · A6:` over `blank → 1` — and clicking it
 * selects that on the grid. Down the left runs the timeline, a dot per
 * version: solid for the past, ringed blue for the one on show, hollow (on a
 * dashed line) for what that version has not made yet. Clicking a dot shows
 * the workbook as it was right after that step, read-only, with the changes
 * of its section up to it marked; the ringed dot (or the latest) returns to
 * the latest. Editing while an earlier version is
 * on show asks first, then carries on from it and drops everything after (see
 * `ResumeDialog`). A committed review is one step — one undo reverts it — and
 * opens to show the steps it was made of.
 *
 * The pending section keeps the review's own controls: commit (as one named
 * step), discard, and keep a prefix.
 *
 * Any version can be saved as a file of its own — the save button on a row
 * (under the pointer), or the row's right-click menu — without leaving the
 * version on show (`saveWorkbookFile` with a step).
 *
 * The keyboard walks the timeline too: ↑/↓ show the version before or after
 * the one on show (only the dots in sight — a closed group is one version),
 * Home the start, End the latest, Esc hands the keys back to the grid. The
 * panel takes the keyboard when its chord opens it (`historyFocusTick`).
 */

import {
    useEffect,
    useRef,
    useState,
    type KeyboardEvent,
    type MouseEvent,
} from 'react'
import {observer} from 'mobx-react-lite'
import {isErrorMessage, type TempStepInfo} from 'logisheets-web'
import {useEngine} from '@/core/engine/provider'
import {useTranslation} from 'react-i18next'
import CloseIcon from '@mui/icons-material/Close'
import ExpandIcon from '@mui/icons-material/ChevronRight'
import SaveAsIcon from '@mui/icons-material/SaveAsOutlined'
import NoteIcon from '@mui/icons-material/RateReviewOutlined'
import VisibilityIcon from '@mui/icons-material/VisibilityOutlined'
import DropIcon from '@mui/icons-material/RemoveCircleOutline'
import {ContextMenu, ContextMenuItem} from '@/ui/context-menu'
import {useToast} from '@/ui/notification/useToast'
import {saveWorkbookFile} from '@/core/save-workbook'
import {documentName} from '@/core/document-title'
import {globalStore} from '@/store'
import {SETTINGS} from '@/core/settings'
import {stepWhere, type CellPlace, type WhereItem} from './review-model'
import {itemExtent, type Extent} from './go-to-change'
import {
    authorKind,
    authorText,
    stepLabel,
    stepLabelTip,
    stepSummary,
} from './step-text'
import {StepWhere, whereParts, wherePrefix} from './StepWhere'
import {StepNote} from './StepNote'
import type {DropRefusal} from './use-temp-mode'
import styles from './temp-mode.module.scss'

/** Fixed width of the panel (px); the workbook is pushed left by it. */
export const TEMP_REVIEW_PANEL_WIDTH = 320

/** The id that names the state before the oldest step. */
const START = 0

export interface TempReviewPanelProps {
    /** Keep the first `keep` pending steps and drop the rest. */
    onRollback: (keep: number) => void
    /** Take one pending step out, replaying the ones after it. */
    onDrop: (id: number) => Promise<DropRefusal | null>
    /** Select a change — a cell, cells, whole lines — switching sheets. */
    goTo: (place: CellPlace, extent?: Extent) => void
    /** Show the version after step `id`, read-only; `null` for the latest. */
    onView: (id: number | null) => Promise<void>
    /** Ask for a name and commit the pending steps as one step. */
    onCommit: () => void
    onDiscard: () => void
}

export const TempReviewPanel = observer(function TempReviewPanel({
    onRollback,
    onDrop,
    goTo,
    onView,
    onCommit,
    onDiscard,
}: TempReviewPanelProps) {
    const {t} = useTranslation()
    const sheetNames = useSheetNames()
    const expanded = globalStore.historyExpanded
    const engine = useEngine()
    const listRef = useRef<HTMLOListElement>(null)
    const panelRef = useRef<HTMLElement>(null)
    // The version a key asked for while it is still being shown: a second
    // press (or a held key) goes on from there, not from the one on screen.
    const aim = useRef<number | null>(null)
    // The row a right-click opened the menu on, and where.
    const [menu, setMenu] = useState<{
        id: number
        x: number
        y: number
    } | null>(null)
    // The pending step whose note is being written.
    const [noteFor, setNoteFor] = useState<number | null>(null)
    const {toast} = useToast()
    const open = globalStore.tempReviewPanelOpen
    const count = globalStore.history?.entries.length ?? 0
    const shown = globalStore.history?.viewing ?? null
    const focusTick = globalStore.historyFocusTick
    // Newest last: keep the latest steps in sight as the list grows.
    useEffect(() => {
        const el = listRef.current
        if (open && el) el.scrollTop = el.scrollHeight
    }, [open, count])
    // Opened by its chord: the timeline takes the keyboard.
    useEffect(() => {
        if (focusTick > 0) listRef.current?.focus()
    }, [focusTick])
    // Walking the versions keeps the one on show in sight.
    useEffect(() => {
        panelRef.current
            ?.querySelector('[aria-current="step"]')
            ?.scrollIntoView({block: 'nearest'})
    }, [shown])
    if (!open) return null
    const h = globalStore.history
    const entries = h?.entries ?? []
    const cursor = h?.cursor ?? 0
    const pending = h?.pending ?? []
    const viewing = h?.viewing ?? null
    const head = h?.head ?? START
    const spanKey = globalStore.spanKey

    const select = (item: WhereItem | undefined) => {
        if (item?.place) goTo(item.place, itemExtent(item))
    }

    // The version a step's arrow shows: again on the one on show, or on the
    // latest step, is the way back to the latest.
    const viewTo = (id: number) =>
        void onView(viewing === id || id === head ? null : id)

    // The timeline in order, a group's steps just before the group itself
    // (the group's version is the one after all of them).
    const order = [
        START,
        ...entries.flatMap((e) => [...e.children.map((c) => c.id), e.step.id]),
        ...pending.map((s) => s.id),
    ]
    const viewingAt = viewing === null ? -1 : order.indexOf(viewing)
    const later = (id: number) =>
        viewingAt >= 0 && order.indexOf(id) > viewingAt

    const toggle = (id: number) => globalStore.toggleHistoryExpanded(id)

    // Save the version after step `id` as a file of its own, named by how
    // many steps in it is — the start is version 0.
    const saveVersion = async (id: number) => {
        const name = String(
            t('ui.history.versionFileName', {
                name: documentName() || t('toolbar.doc.namePlaceholder'),
                version: order.indexOf(id),
            })
        )
        const refused = await saveWorkbookFile(engine, name, id)
        if (refused)
            toast(
                String(
                    t('ui.history.saveVersionFailed', {reason: refused.msg})
                ),
                {type: 'error'}
            )
    }

    // Take one pending step out. When a later step relied on it, say which,
    // and point at the cut that always works.
    const dropStep = async (id: number) => {
        const refused = await onDrop(id)
        if (refused === null) return
        const at = (stepId: number) =>
            pending.findIndex((s) => s.id === stepId) + 1
        toast(
            String(
                'dependent' in refused
                    ? t('ui.tempMode.dropStepDepends', {
                          step: at(id),
                          later: at(refused.dependent),
                      })
                    : t('ui.tempMode.dropStepFailed', {
                          reason: refused.failed,
                      })
            ),
            {type: 'error'}
        )
    }

    const openMenu = (e: MouseEvent, id: number) => {
        e.preventDefault()
        setMenu({id, x: e.clientX, y: e.clientY})
    }

    // A row's save button, shown under the pointer.
    const saveButton = (id: number) => (
        <button
            type="button"
            className={styles.saveVersion}
            onClick={(e) => {
                e.stopPropagation()
                void saveVersion(id)
            }}
            title={String(t('ui.history.saveVersionTip'))}
            aria-label={String(t('ui.history.saveVersion'))}
            data-testid="history-save-version"
        >
            <SaveAsIcon fontSize="inherit" />
        </button>
    )

    // A pending row's note button, beside its save button.
    const noteButton = (id: number) => (
        <button
            type="button"
            className={`${styles.saveVersion} ${styles.noteButton}`}
            onClick={(e) => {
                e.stopPropagation()
                setNoteFor(id)
            }}
            title={String(t('ui.tempMode.note.addTip'))}
            aria-label={String(t('ui.tempMode.note.add'))}
            data-testid="step-note-add"
        >
            <NoteIcon fontSize="inherit" />
        </button>
    )

    // The versions whose dots are in sight, top to bottom: a closed group's
    // steps are not, an open one's come just before it.
    const dots = [
        START,
        ...entries.flatMap((e) => [
            ...(expanded.has(e.step.id) ? e.children.map((c) => c.id) : []),
            e.step.id,
        ]),
        ...pending.map((s) => s.id),
    ]

    const onKeyDown = (e: KeyboardEvent) => {
        if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
        if (e.key === 'Escape') {
            e.preventDefault()
            engine.focus()
            return
        }
        if (entries.length === 0 && pending.length === 0) return
        const from = aim.current ?? viewing ?? head
        const at = Math.max(0, dots.indexOf(from))
        let id: number | undefined
        if (e.key === 'ArrowUp') id = dots[at - 1]
        else if (e.key === 'ArrowDown') id = dots[at + 1]
        else if (e.key === 'Home') id = START
        // The latest, which may sit above undone steps.
        else if (e.key === 'End') id = head
        else return
        e.preventDefault()
        // Off either end, or already there.
        if (id === undefined || id === from) return
        aim.current = id
        void onView(id === head ? null : id).finally(() => {
            if (aim.current === id) aim.current = null
        })
    }

    // A version's dot on the timeline, and the line through it. The version
    // on show is the current one; the line out of it, and into anything it
    // has not made, is dashed.
    const dot = (id: number, future: boolean, child = false) => {
        const current = viewing !== null ? viewing === id : id === head
        const rail = [styles.rail]
        if (future) rail.push(styles.railFuture)
        if (current) rail.push(styles.railTail)
        const cls = [styles.dot]
        if (current) cls.push(styles.dotCurrent)
        else if (future) cls.push(styles.dotFuture)
        if (child) cls.push(styles.dotChild)
        return (
            <span className={rail.join(' ')}>
                <button
                    type="button"
                    className={cls.join(' ')}
                    onClick={(e) => {
                        e.stopPropagation()
                        viewTo(id)
                    }}
                    title={String(
                        t(
                            viewing === id
                                ? 'ui.tempMode.latestTip'
                                : 'ui.history.viewTip'
                        )
                    )}
                    aria-label={String(t('ui.history.viewTip'))}
                    aria-current={current ? 'step' : undefined}
                    data-state={
                        current ? 'current' : future ? 'future' : 'past'
                    }
                    data-testid="history-view"
                />
            </span>
        )
    }

    const row = (
        step: TempStepInfo,
        key: string,
        opts: {
            undone?: boolean
            child?: boolean
            group?: number
            keep?: boolean
            /** Under review: the reviewer can leave it a note. */
            pending?: boolean
        }
    ) => {
        // The grid's marks name steps by index into one list: only that
        // list's rows can single theirs out or show where they wrote.
        const inSpan = key === spanKey
        const cls = [styles.step]
        if (viewing === step.id) cls.push(styles.stepSelected)
        else if (inSpan && globalStore.pointedTempStep === step.idx)
            cls.push(styles.stepPointed)
        // Undone, or not yet made in the version on show.
        if (opts.undone || later(step.id)) cls.push(styles.stepLater)
        if (opts.child) cls.push(styles.stepChild)
        const label = stepLabel(step.meta.label, t)
        // What the step changed. The marks of the version on show place it
        // where the grid has it; a step that version has not made (undone,
        // or after the one viewed) reads from its whole list instead, so
        // every row says what it does and keeps its height.
        // Made in the version on show: neither undone nor after the one viewed.
        const present = !opts.undone && !later(step.id)
        const made = inSpan && present
        const marks = {
            places: globalStore.tempPlaces,
            gone: globalStore.tempProps.filter(
                (p) => p.sheetIdx === undefined || p.sheetIdx === null
            ),
        }
        const detail = globalStore.historyDetails.get(key)
        const fromMarks = made
            ? stepWhere(marks.places, step.idx, 2, marks.gone)
            : null
        const source =
            fromMarks && fromMarks.items.length > 0 ? marks : (detail ?? marks)
        const where =
            source === marks && fromMarks
                ? fromMarks
                : stepWhere(source.places, step.idx, 2, source.gone)
        // One change: its address joins the title, its what goes below.
        const lone =
            where.items.length === 1 && where.more === 0 ? where.items[0] : null
        const parts = lone
            ? whereParts(lone, wherePrefix(lone, source.places, sheetNames), t)
            : null
        // Only what the version on show has made can be selected: a later
        // or undone step's cells are not there (its arrow still shows it).
        const target = present ? where.items.find((i) => i.place) : undefined
        const isViewed = viewing === step.id
        return (
            <li
                key={`${key}:${step.id}`}
                className={`${cls.join(' ')} ${target ? '' : styles.noTarget}`}
                onMouseEnter={() =>
                    globalStore.setHoveredTempStep(inSpan ? step.idx : null)
                }
                onClick={() => select(target)}
                onContextMenu={(e) => openMenu(e, step.id)}
                aria-selected={isViewed}
                // Nothing to select: a later or undone step, or one with no
                // place to go to.
                aria-disabled={!target}
                title={
                    opts.undone ? String(t('ui.history.undoneTip')) : undefined
                }
                data-testid="temp-step"
            >
                {dot(step.id, !present, opts.child)}
                {opts.group !== undefined && (
                    <button
                        type="button"
                        className={`${styles.expand} ${
                            expanded.has(opts.group) ? styles.expandOpen : ''
                        }`}
                        onClick={(e) => {
                            e.stopPropagation()
                            toggle(opts.group!)
                        }}
                        title={String(
                            t(
                                expanded.has(opts.group)
                                    ? 'ui.history.collapseTip'
                                    : 'ui.history.expandTip'
                            )
                        )}
                        data-testid="history-expand"
                    >
                        <ExpandIcon fontSize="inherit" />
                    </button>
                )}
                <div className={styles.stepBody}>
                    <div className={styles.stepLine}>
                        <span
                            className={`${styles.author} ${
                                styles[authorKind(step.meta.author)]
                            }`}
                        >
                            {authorText(step.meta.author, t)}
                        </span>
                        <span
                            className={styles.stepLabel}
                            title={stepLabelTip(step.meta.label)}
                        >
                            {label}
                        </span>
                        {parts && (
                            <span className={styles.stepTarget}>
                                {parts.addr}
                                {t('ui.history.colon')}
                            </span>
                        )}
                        {opts.group !== undefined && (
                            <span className={styles.stepCount}>
                                {t('ui.history.groupSteps', {
                                    count: groupSize(opts.group),
                                })}
                            </span>
                        )}
                        {step.merged > 1 && (
                            <span className={styles.stepCount}>
                                {t('ui.history.merged', {count: step.merged})}
                            </span>
                        )}
                        {opts.undone && (
                            <span className={styles.stepCount}>
                                {t('ui.history.undone')}
                            </span>
                        )}
                        {step.meta.at !== undefined && (
                            <span className={styles.time}>
                                {clock(step.meta.at)}
                            </span>
                        )}
                    </div>
                    {step.meta.description && (
                        <div
                            className={styles.stepDescription}
                            title={step.meta.description}
                            data-testid="temp-step-description"
                        >
                            {step.meta.description}
                        </div>
                    )}
                    {opts.pending && (
                        <StepNote
                            id={step.id}
                            note={step.feedback}
                            editing={noteFor === step.id}
                            onEdit={(on) => setNoteFor(on ? step.id : null)}
                        />
                    )}
                    {parts ? (
                        <div className={styles.stepChange}>{parts.body}</div>
                    ) : where.items.length > 0 ? (
                        <StepWhere
                            step={step.idx}
                            places={source.places}
                            gone={source.gone}
                            goTo={present ? select : undefined}
                            sheetNames={sheetNames}
                        />
                    ) : (
                        <div className={styles.stepSummary}>
                            {stepSummary(step, t)}
                        </div>
                    )}
                </div>
                {saveButton(step.id)}
                {opts.pending && !step.feedback && noteButton(step.id)}
                {opts.keep && (
                    <button
                        type="button"
                        className={`${styles.btn} ${styles.keep}`}
                        onClick={(e) => {
                            e.stopPropagation()
                            onRollback(step.idx + 1)
                        }}
                        title={String(t('ui.tempMode.keepToHereTip'))}
                    >
                        {t('ui.tempMode.keepToHere')}
                    </button>
                )}
            </li>
        )
    }

    const groupSize = (id: number) =>
        entries.find((e) => e.step.id === id)?.children.length ?? 0

    const empty = entries.length === 0 && pending.length === 0

    return (
        <aside
            className={styles.panel}
            style={{top: SETTINGS.topBar, width: TEMP_REVIEW_PANEL_WIDTH}}
            data-testid="temp-review-panel"
            onMouseLeave={() => globalStore.setHoveredTempStep(null)}
            onKeyDown={onKeyDown}
            ref={panelRef}
            // Showing a version may move the selection; that must not take
            // the keyboard off the timeline being walked.
            data-keeps-focus
        >
            <header className={styles.panelHead}>
                <span className={styles.panelTitle}>
                    {t('ui.history.title')}
                </span>
                <span className={styles.panelCount}>
                    {t('ui.tempMode.steps', {
                        count: entries.length + pending.length,
                    })}
                </span>
                <button
                    type="button"
                    className={styles.iconBtn}
                    onClick={() => globalStore.setTempReviewPanelOpen(false)}
                    title={String(t('ui.tempMode.hideTip'))}
                    aria-label={String(t('ui.tempMode.hideTip'))}
                >
                    <CloseIcon fontSize="small" />
                </button>
            </header>
            <ol
                ref={listRef}
                className={styles.steps}
                data-testid="history-steps"
                // Focusable so ↑/↓ reach the panel; the ringed dot shows
                // where the keyboard is.
                tabIndex={-1}
                aria-label={String(t('ui.history.timeline'))}
            >
                {empty && (
                    <li className={styles.empty}>{t('ui.history.empty')}</li>
                )}
                {!empty && (
                    <li
                        className={`${styles.step} ${styles.startRow} ${
                            viewing === START ? styles.stepSelected : ''
                        }`}
                        onClick={() => viewTo(START)}
                        onContextMenu={(e) => openMenu(e, START)}
                        title={String(t('ui.history.startTip'))}
                        data-testid="history-start"
                    >
                        {dot(START, false)}
                        <span className={styles.stepLabel}>
                            {t('ui.history.start')}
                        </span>
                        {saveButton(START)}
                    </li>
                )}
                {entries.map((e, i) => {
                    const isGroup = e.children.length > 0
                    const out = [
                        row(e.step, 'main', {
                            undone: i >= cursor,
                            group: isGroup ? e.step.id : undefined,
                        }),
                    ]
                    if (isGroup && expanded.has(e.step.id)) {
                        e.children.forEach((c) =>
                            out.push(
                                row(c, `g:${e.step.id}`, {
                                    child: true,
                                    undone: i >= cursor,
                                })
                            )
                        )
                    }
                    return out
                })}
            </ol>
            {globalStore.isTempMode && (
                <section
                    className={styles.pendingSection}
                    data-testid="history-pending"
                >
                    <header className={styles.sectionHead}>
                        <span className={styles.sectionTitle}>
                            {t('ui.history.pending')}
                        </span>
                        <span className={styles.panelCount}>
                            {t('ui.tempMode.steps', {count: pending.length})}
                        </span>
                        <span className={styles.sectionActions}>
                            <button
                                type="button"
                                className={`${styles.btn} ${styles.commit}`}
                                onClick={onCommit}
                                disabled={pending.length === 0}
                                title={String(t('ui.tempMode.commitTip'))}
                                data-testid="history-commit"
                            >
                                {t('ui.tempMode.commit')}
                            </button>
                            <button
                                type="button"
                                className={`${styles.btn} ${styles.discard}`}
                                onClick={onDiscard}
                                title={String(t('ui.tempMode.discardTip'))}
                            >
                                {t('ui.tempMode.discard')}
                            </button>
                        </span>
                    </header>
                    <ol className={styles.steps} data-testid="temp-mode-steps">
                        {pending.length === 0 && (
                            <li className={styles.empty}>
                                {t('ui.tempMode.empty')}
                            </li>
                        )}
                        {pending.map((s) =>
                            row(s, 'pending', {
                                keep: s.idx < pending.length - 1,
                                pending: true,
                            })
                        )}
                    </ol>
                </section>
            )}
            <ContextMenu
                open={menu !== null}
                onClose={() => setMenu(null)}
                anchorReference="anchorPosition"
                anchorPosition={menu ? {top: menu.y, left: menu.x} : undefined}
                data-testid="history-menu"
            >
                <ContextMenuItem
                    icon={<VisibilityIcon />}
                    onClick={() => {
                        const id = menu!.id
                        setMenu(null)
                        void onView(id === head ? null : id)
                    }}
                >
                    {t('ui.history.showVersion')}
                </ContextMenuItem>
                <ContextMenuItem
                    icon={<SaveAsIcon />}
                    onClick={() => {
                        const id = menu!.id
                        setMenu(null)
                        void saveVersion(id)
                    }}
                    title={String(t('ui.history.saveVersionTip'))}
                    data-testid="history-menu-save"
                >
                    {t('ui.history.saveVersion')}
                </ContextMenuItem>
                {menu !== null && pending.some((s) => s.id === menu.id) && (
                    <ContextMenuItem
                        icon={<NoteIcon />}
                        onClick={() => {
                            const id = menu.id
                            setMenu(null)
                            setNoteFor(id)
                        }}
                        title={String(t('ui.tempMode.note.addTip'))}
                        data-testid="history-menu-note"
                    >
                        {t(
                            pending.find((s) => s.id === menu.id)?.feedback
                                ? 'ui.tempMode.note.edit'
                                : 'ui.tempMode.note.add'
                        )}
                    </ContextMenuItem>
                )}
                {menu !== null && pending.some((s) => s.id === menu.id) && (
                    <ContextMenuItem
                        icon={<DropIcon />}
                        danger
                        onClick={() => {
                            const id = menu.id
                            setMenu(null)
                            void dropStep(id)
                        }}
                        title={String(t('ui.tempMode.dropStepTip'))}
                        data-testid="history-menu-drop"
                    >
                        {t('ui.tempMode.dropStep')}
                    </ContextMenuItem>
                )}
            </ContextMenu>
        </aside>
    )
})

/** `HH:MM` of a millisecond timestamp, in the reader's own time zone. */
function clock(ms: number): string {
    const d = new Date(ms)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** The sheets' names by tab position, kept current as sheets change. */
function useSheetNames(): readonly string[] {
    const engine = useEngine()
    const [names, setNames] = useState<readonly string[]>([])
    useEffect(() => {
        let alive = true
        const load = () =>
            engine
                .getWorkbook()
                .getAllSheetInfo()
                .then((v) => {
                    if (alive && !isErrorMessage(v))
                        setNames(v.map((s) => s.name))
                })
        void load()
        engine.on('sheetChange', load)
        return () => {
            alive = false
            engine.off('sheetChange', load)
        }
    }, [engine])
    return names
}
