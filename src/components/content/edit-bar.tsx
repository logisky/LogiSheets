import {tokens} from '@/ui/theme'
import {useTranslation} from 'react-i18next'
import {
    buildSelectedDataFromCell,
    buildSelectedDataFromCellRange,
    getReferenceString,
    getSelectedCellRange,
    qualifyReference,
} from 'logisheets-engine'
import {Cell, ErrorMessage} from 'logisheets-engine'
import type {BlockDisplayInfo, FormulaCellRef} from 'logisheets-engine'
import {fieldAt} from '@/core/permissions/field-editable'
import {toA1notation, parseA1notation} from 'logisheets-core'
import {SelectedData, getFirstCell} from 'logisheets-engine'
import {useEffect, useState, useRef, useCallback, useMemo} from 'react'
import {observer} from 'mobx-react-lite'
import {globalStore} from '@/store'
import styles from './edit-bar.module.scss'
import {useEngine, useOps} from '@/core/engine/provider'
import {isErrorMessage} from 'logisheets-engine'
import {IconButton, Tooltip} from '@mui/material'
import {
    editRefusedMessage,
    getCellFieldFormula,
    isCellUserEditableSync,
} from '@/core/permissions/field-editable'
import {useToast} from '@/ui/notification/useToast'
import {
    FormulaEditor,
    FormulaEditorRef,
    createEngineFormulaSource,
} from 'logisheets-formula-editor'
import type {FormulaEditEntry} from 'logisheets-formula-editor/inline'
import {formulaEditCoordinator} from '@/core/formula-edit-coordinator'
import {InvalidFormulaDialog} from '@/components/engine-canvas/InvalidFormulaDialog'
import {getFormulaFunctions} from '@/core/snippet'
import type {DefinedNameInfo} from 'logisheets-engine'
import {
    commitNamePayload,
    findDefinedName,
    goToNameRange,
    loadDefinedNames,
    parseNameRange,
    rangeRefersTo,
} from '@/core/defined-names'
import {FormulaIcon, RuleIcon} from '@/ui/icons'

export interface EditBarProps {
    selectedData: SelectedData
    selectedData$: (e: SelectedData) => void
    selectedDataContentChanged: object
    /** Lets the name box jump to a named range on another sheet. */
    setActiveSheet?: (idx: number) => void
}

// Build the editor display string from a Cell. Formulas keep their leading
// '=' so the editor's tokenizer treats them as formulas, and so the same
// string can be committed back via CellInput unchanged.
function cellToDisplayText(c: Cell): string {
    const f = c.getFormula()
    return f ? `=${f}` : c.getText()
}

export const EditBarComponent = observer(function EditBarComponent({
    selectedData: propSelectedData,
    selectedData$: propSelectedData$,
    selectedDataContentChanged,
    setActiveSheet,
}: EditBarProps) {
    const {t} = useTranslation()
    const engine = useEngine()
    const dataSvc = engine.getDataService()
    const {toast} = useToast()
    const ops = useOps()
    // Target the active view: the edit bar reads/writes the view the user
    // last focused (highlighted), not always the main one. Falls back to the
    // props (main view) before any view has published a context.
    const av = globalStore.activeViewContext
    const selectedData = av?.selectedData ?? propSelectedData
    const sheetIdx = av?.sheetIdx ?? dataSvc.getCurrentSheetIdx()
    const selectedData$ = av?.setSelection ?? propSelectedData$
    const focusView = () => (av ? av.focus() : engine.focus())
    const [coordinate, setCoordinate] = useState('')
    // `formulaText` is the editor's source-of-truth string and includes the
    // leading '=' for formulas. `rawValue` is the cell's display text used
    // when the toggle is off.
    const [formulaText, setFormulaText] = useState('')
    const [rawValue, setRawValue] = useState('')
    const [isEditing, setIsEditing] = useState(false)
    const [invalidOpen, setInvalidOpen] = useState(false)
    // What is being typed in the name box; null while nobody is typing. Kept
    // apart from `coordinate`: the effect that follows the selection can run
    // after the first keystroke (a click, then typing at once, on a slow
    // machine), and with one shared state it wrote the old address over what
    // was typed, so Enter jumped back to the cell already selected.
    const [nameDraft, setNameDraft] = useState<string | null>(null)
    const [showFormula, setShowFormula] = useState(true)
    // `showValidation` overrides the value/formula toggle when true: the
    // input box displays the block field's validation formula (the
    // ephemeral shadow-cell formula used to drive the warning marker).
    // Read-only — there's no way to edit a field's validation from here.
    const [showValidation, setShowValidation] = useState(false)
    const [validationText, setValidationText] = useState('')
    const [sheetName, setSheetName] = useState('')
    // Defined names, for the name box: its dropdown, jumping to one, and
    // showing a name in place of the address when the selection is exactly it.
    const [names, setNames] = useState<readonly DefinedNameInfo[]>([])
    const refreshNames = useCallback(
        () => loadDefinedNames(dataSvc).then(setNames),
        [dataSvc]
    )
    useEffect(() => {
        void refreshNames()
    }, [refreshNames, selectedDataContentChanged])
    const editorRef = useRef<FormulaEditorRef>(null)

    // The field-formula template governing the selected cell, if any. The
    // cell's own formula is this template with `#FIELD` already resolved to
    // this row's coordinates — true, but not the thing a person would edit,
    // and misleading to offer in an editable box. Show the template instead,
    // read-only, and point at where it can actually be changed.
    const fieldFormula = useMemo(() => {
        const selectedCell = getSelectedCellRange(selectedData)
        if (!selectedCell) return undefined
        return getCellFieldFormula(
            selectedCell.startRow,
            selectedCell.startCol,
            engine.getGrid()
        )
        // `selectedDataContentChanged` is in the deps on purpose: binding or
        // clearing a field formula doesn't move the selection, so nothing else
        // would trigger a recompute.
    }, [selectedData, selectedDataContentChanged, engine])

    // References in the text being edited. The bar has no canvas of its
    // own: the views highlight them, reading them off the coordinator entry.
    const cellRefsRef = useRef<readonly FormulaCellRef[]>([])
    // One-call engine binding: getDisplayUnits + the app's function list.
    const source = useMemo(
        () =>
            createEngineFormulaSource(dataSvc, {
                formulaFunctions: getFormulaFunctions(),
                onCellRefs: (refs) => {
                    cellRefsRef.current = refs as readonly FormulaCellRef[]
                    const e = entryRef.current
                    if (e && registeredRef.current)
                        formulaEditCoordinator.notifyChange(e)
                },
            }),
        [dataSvc]
    )
    // Any change to the workbook: the selected cell may be among the cells
    // it touched. Clearing with Delete/Backspace, undo and paste never pass
    // through an editor, so without this the bar kept a formula the cell no
    // longer had.
    const [cellVersion, setCellVersion] = useState(0)
    useEffect(() => {
        const bump = () => setCellVersion((v) => v + 1)
        engine.on('cellChange', bump)
        return () => engine.off('cellChange', bump)
    }, [engine])
    useEffect(() => {
        // Mid-edit, pointing at cells moves the selection; the bar keeps
        // showing the formula being written.
        if (targetRef.current) return
        const selectedCell = getSelectedCellRange(selectedData)
        if (!selectedCell) return
        const {startRow: row, startCol: col} = selectedCell
        dataSvc
            .getCellInfo(sheetIdx, row, col)
            .then((c: Cell | ErrorMessage) => {
                if (isErrorMessage(c)) return
                setFormulaText(cellToDisplayText(c))
                setRawValue(c.getText())
            })
    }, [
        selectedDataContentChanged,
        cellVersion,
        dataSvc,
        sheetIdx,
        selectedData,
    ])

    // Look up the validation formula on the field bound at (sheetIdx, row, col)
    // if any. Returns '' when the cell isn't a block cell, isn't bound, or
    // the field carries no validation.
    const lookupValidation = useCallback(
        async (row: number, col: number): Promise<string> => {
            try {
                const wb = dataSvc.getWorkbook()
                const cellId = await wb.getCellId({
                    sheetIdx,
                    rowIdx: row,
                    colIdx: col,
                })
                if (isErrorMessage(cellId)) return ''
                if (cellId.cellId.type !== 'blockCell') return ''
                const bcid = cellId.cellId.value
                // Off the block's SCHEMA, which the grid already carries. This
                // used to go through the caller registry to a renderId and then
                // into the host's own field store — three hops for a rule the
                // schema states directly, and the reason the registry had to be
                // populated for the edit bar to show anything.
                const block = engine
                    .getGrid()
                    ?.blockInfos?.find(
                        (b: BlockDisplayInfo) =>
                            b.info.sheetIdx === sheetIdx &&
                            b.info.blockId === bcid.blockId
                    )
                if (!block) return ''
                const field = fieldAt(
                    block.info,
                    block.info.rowStart + bcid.row,
                    block.info.colStart + bcid.col
                )
                return field?.validationFormula ?? ''
            } catch {
                return ''
            }
        },
        [dataSvc, engine, sheetIdx]
    )

    // The name box shows the selection's address — or its name, when the
    // selection is exactly a named range. While typing, `nameDraft` shows
    // instead.
    useEffect(() => {
        const r = getSelectedCellRange(selectedData)
        if (!r) return
        const named = names.find((n) => {
            const nr = parseNameRange(n.formula)
            return (
                nr &&
                nr.sheetName === sheetName &&
                nr.startRow === r.startRow &&
                nr.startCol === r.startCol &&
                nr.endRow === r.endRow &&
                nr.endCol === r.endCol
            )
        })
        setCoordinate(
            named ? named.name : `${toA1notation(r.startCol)}${r.startRow + 1}`
        )
    }, [selectedData, names, sheetName])

    useEffect(() => {
        if (isEditing) return
        const selectedCell = getSelectedCellRange(selectedData)
        if (!selectedCell) return
        const {startRow: row, startCol: col} = selectedCell
        dataSvc
            .getCellInfo(sheetIdx, row, col)
            .then((c: Cell | ErrorMessage) => {
                if (isErrorMessage(c)) return
                setFormulaText(cellToDisplayText(c))
                setRawValue(c.getText())
            })
        lookupValidation(row, col).then(setValidationText)
        // Look up the current sheet name for the editor's cell-ref colorer
        // (it uses this to decide which references are local vs. cross-sheet).
        dataSvc
            .getWorkbook()
            .getSheetNameByIdx(sheetIdx)
            .then((name) => {
                if (!isErrorMessage(name)) setSheetName(name)
            })
    }, [selectedData, isEditing, dataSvc, lookupValidation, sheetIdx])

    // ---- Editing a formula here, and pointing at cells for it (Excel) ------
    //
    // While the bar holds a formula, it is the active formula edit for the
    // coordinator: a click on a cell in any view writes that cell's reference
    // at the caret instead of moving the edit, and losing focus does not
    // commit — Enter does, Escape cancels. The in-cell editor works the same
    // way; see logisheets-formula-editor/inline.

    // The cell this edit writes to, fixed when it starts: pointing at cells
    // moves the selection, and the edit must not move with it.
    const targetRef = useRef<{
        sheetIdx: number
        sheetName: string
        row: number
        col: number
    } | null>(null)
    // Live text, for the coordinator (which reads it outside React).
    const textRef = useRef('')
    // The reference the last pick wrote, so the next pick replaces it rather
    // than appending; typing forgets it. `picking` marks the editor change a
    // pick itself makes.
    const lastPickRef = useRef<{from: number; text: string} | null>(null)
    const pickingRef = useRef(false)
    const registeredRef = useRef(false)
    // The view the edit belongs to, so the reminder banner stays hidden while
    // the user is looking at it.
    const viewIdRef = useRef('main')
    // Latest commit / cancel, for the coordinator entry (a stable object).
    const actionsRef = useRef({commit: () => {}, cancel: () => {}})

    const entryRef = useRef<FormulaEditEntry | null>(null)
    if (!entryRef.current) {
        entryRef.current = {
            get viewId() {
                return viewIdRef.current
            },
            getEditSheetIdx: () => targetRef.current?.sheetIdx ?? -1,
            getCellRef: () => {
                const target = targetRef.current
                if (!target) return ''
                const body = `${toA1notation(target.col)}${target.row + 1}`
                return qualifyReference(body, target.sheetName)
            },
            getText: () => textRef.current,
            insertExternalRef: (srcSheetIdx, data) =>
                insertPickedRef(srcSheetIdx, data),
            getCellRefs: () => cellRefsRef.current,
            focus: () => editorRef.current?.focus(),
            commit: () => actionsRef.current.commit(),
            cancel: () => actionsRef.current.cancel(),
        }
    }
    const entry = entryRef.current

    // Register while the text is a formula; drop out when it stops being one.
    const syncRegistration = (text: string) => {
        const isFormula = !!targetRef.current && text.trim().startsWith('=')
        if (isFormula && !registeredRef.current) {
            registeredRef.current = true
            viewIdRef.current = globalStore.activeViewId
            formulaEditCoordinator.setActive(entry)
        } else if (isFormula) {
            formulaEditCoordinator.notifyChange(entry)
        } else if (registeredRef.current) {
            registeredRef.current = false
            formulaEditCoordinator.clear(entry)
        }
    }

    const beginEdit = () => {
        if (targetRef.current) return
        // A formula being typed in a cell carries on here, as in Excel, where
        // the cell and the bar are two views of one edit. Two separate edits
        // left the in-cell one open behind the bar: Enter committed only what
        // was typed here, and the open edit kept the grid from taking the
        // keyboard back.
        const active = formulaEditCoordinator.getActive()
        const handed =
            active && active !== entry && active.handOver
                ? active.getEditCell?.()
                : null
        if (active && handed) {
            const text = active.getText()
            targetRef.current = handed
            active.handOver!()
            textRef.current = text
            lastPickRef.current = null
            setIsEditing(true)
            const editor = editorRef.current
            // Already mirrored: keep the caret where the click put it.
            if (editor && editor.getValue() !== text) {
                editor.replaceRange(0, editor.getValue().length, text)
            }
            setFormulaText(text)
            syncRegistration(text)
            return
        }
        const cell = getFirstCell(selectedData)
        targetRef.current = {sheetIdx, sheetName, row: cell.y, col: cell.x}
        textRef.current = formulaText
        lastPickRef.current = null
        setIsEditing(true)
        syncRegistration(formulaText)
    }

    // While a formula is typed in a cell, show it here too (Excel), and the
    // cell's own content again once that edit ends.
    useEffect(
        () =>
            formulaEditCoordinator.subscribe(() => {
                if (targetRef.current) return
                const active = formulaEditCoordinator.getActive()
                if (active && active !== entry) setFormulaText(active.getText())
                else if (!active) setCellVersion((v) => v + 1)
            }),
        [entry]
    )

    /** Ends the edit; returns the cell it was for. */
    const endEdit = () => {
        const target = targetRef.current
        targetRef.current = null
        lastPickRef.current = null
        if (registeredRef.current) {
            registeredRef.current = false
            formulaEditCoordinator.clear(entry)
        }
        setIsEditing(false)
        if (target) releaseCaret()
        return target
    }

    // Let go of the caret when an edit ends. Focusing the grid alone left the
    // document's selection inside the bar's editable text, where the desktop
    // app's WebKit could go on drawing the native caret after Enter.
    const releaseCaret = () => {
        const view = editorRef.current?.getView()
        if (!view) return
        editorRef.current?.blur()
        const sel = view.dom.ownerDocument.getSelection()
        if (sel?.anchorNode && view.contentDOM.contains(sel.anchorNode)) {
            sel.removeAllRanges()
        }
    }

    useEffect(
        () => () => {
            if (registeredRef.current) formulaEditCoordinator.clear(entry)
        },
        [entry]
    )

    function insertPickedRef(srcSheetIdx: number, data: SelectedData) {
        const target = targetRef.current
        const editor = editorRef.current
        const view = editor?.getView()
        if (!target || !editor || !view) return
        const body = getReferenceString(data)
        if (!body) return
        const ref =
            srcSheetIdx === target.sheetIdx
                ? body
                : qualifyReference(body, dataSvc.getSheetNameByIdx(srcSheetIdx))
        const last = lastPickRef.current
        // A selected piece of text is replaced, as in Excel: select a
        // reference, click a cell, and it is swapped.
        const {from, to} = last
            ? {from: last.from, to: last.from + last.text.length}
            : view.state.selection.main
        if (last?.text !== ref) {
            pickingRef.current = true
            editor.replaceRange(from, to, ref)
            pickingRef.current = false
            lastPickRef.current = {from, text: ref}
        }
        // The click went to the grid; the keyboard belongs here.
        editor.focus()
    }

    const handleEditorChange = (v: string) => {
        setFormulaText(v)
        // The editor also reports value updates pushed in from outside;
        // only text changed during an edit counts.
        if (!targetRef.current) return
        textRef.current = v
        if (!pickingRef.current) lastPickRef.current = null
        syncRegistration(v)
    }

    // Selecting a cell hands the keyboard back to the view that owns it
    // (selecting focuses; see Session.setSelection) — the active view, which
    // may be a pop-out window. Pointing may have taken the view to another
    // sheet; come back first. `step` rows from the edited cell: Enter goes
    // one down and Shift+Enter one up, as from the in-cell editor (Excel).
    const refocusGrid = (
        target: {sheetIdx: number; row: number; col: number},
        step = 0
    ) => {
        if (target.sheetIdx !== sheetIdx) setActiveSheet?.(target.sheetIdx)
        selectedData$(
            buildSelectedDataFromCell(
                Math.max(0, target.row + step),
                target.col,
                'editbar'
            )
        )
    }

    /**
     * `fromBlur`: focus went elsewhere — perhaps to another cell, which keeps
     * its selection. Otherwise (Enter) the selection moves `step` rows from
     * the edited cell.
     */
    const commitFormula = async (value: string, fromBlur = false, step = 0) => {
        if (!targetRef.current) return
        // An invalid formula is not written: the edit stays open with the
        // error, as in the cell. It used to be dropped without a word.
        const trimmed = value.trim()
        if (trimmed.startsWith('=') && !(await source.checkFormula(trimmed))) {
            setInvalidOpen(true)
            return
        }
        // Escape, or a commit already under way, ended the edit.
        const target = endEdit()
        if (!target) return
        // Mirror the previous behavior: don't fire CellInput if the buffer is
        // empty (e.g., user opened the bar but typed nothing).
        if (value !== '') {
            // Guard: a cell computed by its field's formula, or in a field
            // declared `userEditable: false`, is not writable from the
            // formula bar either. The engine rejects the write anyway; the
            // point of failing fast here is that the rejection is otherwise
            // invisible — the bar would clear and the old value would come
            // back with no explanation.
            const {sheetIdx: s, row, col} = target
            const grid = engine.getGrid()
            if (isCellUserEditableSync(s, row, col, grid)) {
                // Await the write, then re-read so the bar shows the committed
                // value. The selectedDataContentChanged bump can fire before
                // the input is applied, which would otherwise leave the bar
                // displaying the stale (pre-commit) value.
                await ops.inputCell(s, row, col, value)
                const c = await dataSvc.getCellInfo(s, row, col)
                if (!isErrorMessage(c)) {
                    setFormulaText(cellToDisplayText(c))
                    setRawValue(c.getText())
                }
            } else {
                toast(editRefusedMessage(row, col, grid, t), {
                    type: 'info',
                })
            }
        }
        if (fromBlur) focusView()
        else refocusGrid(target, step)
    }

    const cancelEdit = () => {
        const target = endEdit()
        if (!target) return
        const {sheetIdx: s, row, col} = target
        dataSvc.getCellInfo(s, row, col).then((c) => {
            if (isErrorMessage(c)) return
            setFormulaText(cellToDisplayText(c))
        })
        refocusGrid(target)
    }

    actionsRef.current = {
        commit: () => void commitFormula(textRef.current),
        cancel: cancelEdit,
    }

    // The name box takes an address (`B3`, `A1:C9`), the name of a defined
    // range to jump to, or a new name — which is then defined for the current
    // selection, the way Excel's name box works.
    const locationChange = async (newText: string) => {
        // Focus and leave without typing: keep the selection as it is.
        if (nameDraft === null) return
        const text = newText.trim()
        setNameDraft(null)
        // With the draft gone the box shows the selection again, so giving
        // up needs nothing more than returning.
        if (!text) return
        const result = parseA1notation(text)
        if (result) {
            selectedData$(
                buildSelectedDataFromCellRange(
                    Math.min(result.rs, result.re ?? result.rs),
                    Math.min(result.cs, result.ce ?? result.cs),
                    Math.max(result.rs, result.re ?? result.rs),
                    Math.max(result.cs, result.ce ?? result.cs),
                    'editbar'
                )
            )
            return
        }
        const existing = findDefinedName(await loadDefinedNames(dataSvc), text)
        if (existing) {
            const range = parseNameRange(existing.formula)
            const moved =
                range &&
                (await goToNameRange(
                    dataSvc,
                    range,
                    sheetIdx,
                    setActiveSheet,
                    selectedData$
                ))
            if (!moved) {
                toast(
                    String(
                        t('ui.nameManager.notARange', {name: existing.name})
                    ),
                    {
                        type: 'info',
                    }
                )
            }
            return
        }
        const selected = getSelectedCellRange(selectedData)
        if (!selected || !sheetName) return
        const err = await commitNamePayload(dataSvc, {
            type: 'defineName',
            value: {
                name: text,
                formula: rangeRefersTo({sheetName, ...selected}),
                sheetIdx,
            },
        })
        if (err) {
            toast(err, {type: 'error'})
            return
        }
        toast(String(t('ui.nameManager.defined', {name: text})), {
            type: 'success',
        })
        await refreshNames()
    }

    const onToggleShowFormularOrValue = () => {
        setShowFormula(!showFormula)
    }

    const hasSelectedData = selectedData && selectedData.data !== undefined

    return (
        <div className={styles.host}>
            <input
                className={styles.a1notation}
                aria-label={String(t('ui.editBar.nameBox'))}
                title={String(t('ui.editBar.nameBoxTip'))}
                list="ls-defined-names"
                value={nameDraft ?? coordinate}
                onChange={(e) => setNameDraft(e.target.value)}
                onFocus={(e) => {
                    void refreshNames()
                    e.target.select()
                }}
                onKeyDown={(e) => {
                    if (e.key !== 'Enter') return
                    // Nothing typed: no jump to make, but Enter still means
                    // "back to the grid", selection unchanged.
                    const unchanged = nameDraft === null
                    e.currentTarget.blur()
                    if (unchanged) focusView()
                }}
                onBlur={(e) => void locationChange(e.target.value)}
                disabled={!hasSelectedData}
            />
            <datalist id="ls-defined-names">
                {names.map((n) => (
                    <option key={n.name} value={n.name}>
                        {n.formula}
                    </option>
                ))}
            </datalist>
            <div className={styles.fx}>fx</div>
            {!hasSelectedData ? (
                <input className={styles.formula} value="" disabled readOnly />
            ) : showValidation ? (
                <input
                    className={styles.formula}
                    value={validationText}
                    readOnly
                />
            ) : showFormula && fieldFormula ? (
                <Tooltip
                    title={String(
                        t('ui.editBar.fieldFormulaTip', {
                            formula: fieldFormula,
                        })
                    )}
                >
                    <input
                        className={styles.formula}
                        value={fieldFormula}
                        readOnly
                    />
                </Tooltip>
            ) : showFormula ? (
                <div className={styles.formula} onFocus={beginEdit}>
                    <FormulaEditor
                        ref={editorRef}
                        value={formulaText}
                        onChange={handleEditorChange}
                        onSubmit={(v, shift) =>
                            void commitFormula(v, false, shift ? -1 : 1)
                        }
                        // A formula stays open when focus leaves: the click
                        // that took it was most likely pointing at a cell.
                        onBlur={(v) => {
                            if (!registeredRef.current)
                                void commitFormula(v, true)
                        }}
                        onCancel={cancelEdit}
                        getDisplayUnits={source.getDisplayUnits}
                        formulaFunctions={source.formulaFunctions}
                        sheetName={sheetName}
                        config={{
                            fontSize: 13,
                            fontFamily: tokens.font.data,
                            lineHeight: 1.2,
                            placeholder: '',
                            showBorder: false,
                        }}
                        style={{
                            // Override the editor's default
                            // `minHeight = fontSize*lineHeight + 8` so it
                            // sits inside the 24px edit-bar without pushing
                            // the row taller.
                            minHeight: 0,
                            height: '100%',
                            width: '100%',
                        }}
                    />
                </div>
            ) : (
                <input className={styles.formula} value={rawValue} readOnly />
            )}
            <div className={styles.toggles}>
                {/* The span takes the hover a disabled button would not. */}
                <Tooltip title={String(t('ui.editBar.showFormulaOrValue'))}>
                    <span>
                        <IconButton
                            size="small"
                            color={showFormula ? 'primary' : 'default'}
                            onClick={onToggleShowFormularOrValue}
                            disabled={!hasSelectedData}
                            aria-label={String(
                                t('ui.editBar.showFormulaOrValue')
                            )}
                        >
                            <FormulaIcon fontSize="small" />
                        </IconButton>
                    </span>
                </Tooltip>
                {/* Toggle: show the bound block field's validation formula
                    (the shadow-cell expression that drives the warning marker).
                    Read-only — purely for debugging. Disabled when no cell is
                    selected OR when the selected cell has no validation. */}
                <Tooltip
                    title={
                        validationText
                            ? String(t('ui.editBar.showValidation'))
                            : String(t('ui.editBar.noValidation'))
                    }
                >
                    <span>
                        <IconButton
                            size="small"
                            color={showValidation ? 'primary' : 'default'}
                            onClick={() => setShowValidation((v) => !v)}
                            disabled={!hasSelectedData || !validationText}
                        >
                            <RuleIcon fontSize="small" />
                        </IconButton>
                    </span>
                </Tooltip>
            </div>
            <InvalidFormulaDialog
                open={invalidOpen}
                onClose={() => {
                    setInvalidOpen(false)
                    editorRef.current?.focus()
                }}
            />
        </div>
    )
})
