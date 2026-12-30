/**
 * createFormulaEditor — the framework-agnostic core of the formula editor.
 *
 * This is plain CodeMirror 6 + DOM; it has NO dependency on React (or any
 * framework). Use it directly from vanilla JS / Vue / Svelte / Angular the
 * same way you mount `logisheets-engine`:
 *
 *   const editor = createFormulaEditor(el, { getDisplayUnits, ... })
 *   editor.setValue('=SUM(A1:B2)'); editor.focus()
 *   // ...later
 *   editor.destroy()
 *
 * The React `<FormulaEditor>` component is a thin wrapper over this.
 *
 * IMPORTANT: this editor does NOT tokenize formulas itself — it calls
 * `getDisplayUnits` to fetch token info from the host (e.g. the engine).
 */

import {EditorState, Prec, StateEffect, StateField} from '@codemirror/state'
import {
    EditorView,
    Decoration,
    DecorationSet,
    ViewUpdate,
    keymap,
    placeholder as placeholderExt,
    showTooltip,
    Tooltip,
    tooltips,
} from '@codemirror/view'
import {
    autocompletion,
    CompletionContext,
    CompletionResult,
    Completion,
    acceptCompletion,
    closeCompletion,
    completionStatus,
} from '@codemirror/autocomplete'
import {defaultKeymap, history, historyKeymap} from '@codemirror/commands'
import type {
    FormulaDisplayInfo,
    FormulaEditorConfig,
    FormulaFunction,
    GetDisplayUnitsFunc,
} from './types'
import {getCellRefColor} from './types'
import {
    isFormula,
    fuzzyMatch,
    cycleReferenceAbsolute,
    expandSignatureParams,
    refColorIndices,
} from './utils'

/**
 * Build a lookup that translates a UTF-8 byte offset into `text` to the
 * corresponding UTF-16 code-unit (JS string) offset.
 *
 * Backend lexer (pest) emits token spans as byte offsets — fine for
 * ASCII, broken for any multi-byte content (CJK is 3 bytes, emoji is
 * 4). CodeMirror positions are UTF-16 code units. Applying byte offsets
 * directly to a JS string causes `Position N is out of range for
 * changeset of length M` errors as soon as the formula contains a
 * non-ASCII character.
 */
function makeByteToCharIdx(text: string): (byteIdx: number) => number {
    const starts: number[] = []
    const utf16s: number[] = []
    let byte = 0
    for (let i = 0; i < text.length;) {
        const code = text.codePointAt(i)!
        starts.push(byte)
        utf16s.push(i)
        const utf16Len = code > 0xffff ? 2 : 1
        const utf8Len =
            code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
        byte += utf8Len
        i += utf16Len
    }
    starts.push(byte)
    utf16s.push(text.length)

    return (b: number) => {
        if (b <= 0) return 0
        if (b >= byte) return text.length
        for (let k = 0; k < starts.length; k++) {
            if (starts[k] === b) return utf16s[k]
            if (starts[k] > b) return utf16s[k - 1]
        }
        return text.length
    }
}

// Default config values
const DEFAULT_CONFIG: Required<FormulaEditorConfig> = {
    fontSize: 14,
    fontFamily: 'Consolas, Monaco, "Courier New", monospace',
    lineHeight: 1.4,
    textAlign: 'left',
    wordWrap: false,
    placeholder: 'Enter a formula...',
    readOnly: false,
    autoFocus: false,
    showBorder: true,
}

// State effect for updating decorations from backend
const setTokenDecorations = StateEffect.define<DecorationSet>()

// Effect to update stored token units. Kept in state (not just turned into
// decorations) because F4, point mode and signature help all read the same
// backend tokens instead of re-lexing the formula client-side.
const setStoredTokenUnits =
    StateEffect.define<
        readonly {tokenType: string; start: number; end: number}[]
    >()

// StateField to store token units for signature hints
const storedTokenUnitsField = StateField.define<
    readonly {tokenType: string; start: number; end: number}[]
>({
    create: () => [],
    update(tokenUnits, tr) {
        for (const effect of tr.effects) {
            if (effect.is(setStoredTokenUnits)) {
                return effect.value
            }
        }
        return tokenUnits
    },
})

// The reference the last F4 wrote, as [from, to] in the doc. The backend's
// token units for the new text arrive asynchronously, so a second F4 pressed
// before they do would find only the stale tokens of the previous form and do
// nothing; this span keeps the cycle going. Any other edit clears it.
const setLastCycled = StateEffect.define<{from: number; to: number} | null>()
const lastCycledField = StateField.define<{from: number; to: number} | null>({
    create: () => null,
    update(span, tr) {
        for (const effect of tr.effects)
            if (effect.is(setLastCycled)) return effect.value
        return tr.docChanged ? null : span
    },
})

// State field to hold token decorations
const tokenDecorationsField = StateField.define<DecorationSet>({
    create() {
        return Decoration.none
    },
    update(decorations, tr) {
        for (const effect of tr.effects) {
            if (effect.is(setTokenDecorations)) {
                return effect.value
            }
        }
        // Map through edits so highlights track the text until the debounced
        // backend refresh replaces them.
        return decorations.map(tr.changes)
    },
    provide: (field) => EditorView.decorations.from(field),
})

/**
 * Get function context from tokenUnits (from backend).
 * Returns the function name and current argument index if inside a function call.
 *
 * Token offsets are used as string indices here without the byte→UTF-16
 * conversion `buildDecorations` does, and `(` / `,` inside string literals
 * are counted too — both only matter for non-ASCII or quoted-text formulas.
 */
function getFunctionContextFromTokens(
    text: string,
    tokenUnits: readonly {tokenType: string; start: number; end: number}[],
    cursorPos: number
): {funcName: string; argIndex: number} | null {
    if (cursorPos === 0 || tokenUnits.length === 0) return null

    const offset = 1 // Account for leading '='

    const funcNamePositions: {start: number; end: number; name: string}[] = []
    for (const unit of tokenUnits) {
        if (unit.tokenType === 'funcName') {
            const start = unit.start + offset
            const end = unit.end + offset
            funcNamePositions.push({start, end, name: text.slice(start, end)})
        }
    }

    const funcStack: {name: string; argIdx: number}[] = []
    let pendingFuncName = ''

    for (let i = 0; i < text.length && i < cursorPos; i++) {
        const char = text[i]

        for (const fn of funcNamePositions) {
            if (fn.start === i) {
                pendingFuncName = fn.name
                break
            }
        }

        if (char === '(') {
            if (pendingFuncName) {
                funcStack.push({name: pendingFuncName, argIdx: 0})
                pendingFuncName = ''
            } else {
                funcStack.push({name: '', argIdx: -1})
            }
        } else if (char === ')') {
            if (funcStack.length > 0) {
                funcStack.pop()
            }
        } else if (char === ',' && funcStack.length > 0) {
            if (funcStack[funcStack.length - 1].argIdx >= 0) {
                funcStack[funcStack.length - 1].argIdx++
            }
        }
    }

    for (let i = funcStack.length - 1; i >= 0; i--) {
        if (funcStack[i].name && funcStack[i].argIdx >= 0) {
            return {
                funcName: funcStack[i].name.toUpperCase(),
                argIndex: funcStack[i].argIdx,
            }
        }
    }

    return null
}

/**
 * Create function signature tooltip content.
 */
function createSignatureTooltip(
    func: FormulaFunction,
    argIndex: number
): HTMLElement {
    const dom = document.createElement('div')
    dom.className = 'cm-signature-tooltip'
    dom.style.cssText =
        'padding: 6px 10px; background: #fff; border: 1px solid #ddd; border-radius: 4px; box-shadow: 0 2px 8px rgba(0,0,0,0.15); font-size: 13px; max-width: 400px; pointer-events: none;'

    const actualArgIndex = argIndex < 0 ? 0 : argIndex
    const {params: paramStrs, argDefs} = expandSignatureParams(
        func.args,
        actualArgIndex
    )

    const sigLine = document.createElement('div')
    sigLine.style.cssText = 'margin-bottom: 4px; font-family: monospace;'

    const funcNameSpan = document.createElement('span')
    funcNameSpan.style.cssText = 'color: #0066cc; font-weight: bold;'
    funcNameSpan.textContent = func.name
    sigLine.appendChild(funcNameSpan)

    const parenOpen = document.createElement('span')
    parenOpen.textContent = '('
    sigLine.appendChild(parenOpen)

    paramStrs.forEach((paramStr, i) => {
        if (i > 0) {
            const comma = document.createElement('span')
            comma.textContent = ', '
            sigLine.appendChild(comma)
        }

        const argSpan = document.createElement('span')
        argSpan.textContent = paramStr
        if (i === actualArgIndex) {
            argSpan.style.cssText =
                'background: #e3f2fd; padding: 1px 4px; border-radius: 3px; font-weight: bold;'
        }
        sigLine.appendChild(argSpan)
    })

    const parenClose = document.createElement('span')
    parenClose.textContent = ')'
    sigLine.appendChild(parenClose)

    dom.appendChild(sigLine)

    // Past a function's last arg (no repeat group) there is nothing to describe.
    const currentArg = func.args[argDefs[actualArgIndex] ?? -1]
    if (currentArg && currentArg.description) {
        const descLine = document.createElement('div')
        descLine.style.cssText =
            'color: #666; font-size: 12px; border-top: 1px solid #eee; padding-top: 4px; margin-top: 4px;'
        descLine.textContent = `${paramStrs[actualArgIndex]}: ${currentArg.description}`
        dom.appendChild(descLine)
    }

    return dom
}

/** Where the pointer last was, per document; see `clickThroughFade`. */
const lastPointer = new WeakMap<Document, {x: number; y: number}>()

/**
 * The signature hint sits right above the caret, over the cells a formula
 * most often points at. Let it hide nothing: clicks go through to the grid,
 * and it fades while the pointer is over it. Nothing in it is clickable.
 */
function clickThroughFade(dom: HTMLElement) {
    const doc = dom.ownerDocument
    const fade = (x: number, y: number) => {
        const r = dom.getBoundingClientRect()
        const over = x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
        dom.style.opacity = over ? '0.15' : ''
    }
    // On the document, not the hint: with pointer-events off it hears nothing.
    // Capture, so a grid that stops a drag's mousemove cannot hide it.
    const onMove = (e: MouseEvent) => {
        lastPointer.set(doc, {x: e.clientX, y: e.clientY})
        fade(e.clientX, e.clientY)
    }
    return {
        dom,
        mount() {
            // CodeMirror makes `dom` itself the tooltip box; its parent is
            // shared by every tooltip, the completion list included.
            dom.style.transition = 'opacity 120ms'
            // A hint rebuilt under a still pointer starts faded too.
            const p = lastPointer.get(doc)
            if (p) fade(p.x, p.y)
            doc.addEventListener('mousemove', onMove, true)
        },
        destroy() {
            doc.removeEventListener('mousemove', onMove, true)
        },
    }
}

// CSS class decorations for different token types
const tokenStyles = {
    funcName: Decoration.mark({class: 'cm-formula-func'}),
    cellReference: (colorIndex: number) =>
        Decoration.mark({
            class: 'cm-formula-cellref',
            attributes: {
                style: `background-color: ${getCellRefColor(colorIndex)}`,
            },
        }),
    errorConstant: Decoration.mark({class: 'cm-formula-error'}),
    logicalConstant: Decoration.mark({class: 'cm-formula-bool'}),
    wrongSuffix: Decoration.mark({class: 'cm-formula-wrong'}),
}

/**
 * Build CodeMirror decorations from FormulaDisplayInfo. Converts the backend's
 * UTF-8 byte offsets to UTF-16 indices before handing them to CodeMirror.
 */
function buildDecorations(
    displayInfo: FormulaDisplayInfo,
    currentSheet: string,
    formulaBody: string
): DecorationSet {
    const decorations: {from: number; to: number; decoration: Decoration}[] = []
    const offset = 1 // Account for leading '='
    let cellRefIndex = 0
    const colorIndices = refColorIndices(displayInfo.cellRefs, currentSheet)

    const byteToCharIdx = makeByteToCharIdx(formulaBody)

    for (const token of displayInfo.tokenUnits) {
        const from = byteToCharIdx(token.start) + offset
        const to = byteToCharIdx(token.end) + offset

        switch (token.tokenType) {
            case 'funcName':
                decorations.push({from, to, decoration: tokenStyles.funcName})
                break
            case 'cellReference': {
                // cellRefs is parallel to the cellReference tokens, so the
                // running index pairs each token with its ref's color.
                const colorIndex = colorIndices[cellRefIndex]
                if (colorIndex !== undefined) {
                    decorations.push({
                        from,
                        to,
                        decoration: tokenStyles.cellReference(colorIndex),
                    })
                }
                cellRefIndex++
                break
            }
            case 'errorConstant':
                decorations.push({
                    from,
                    to,
                    decoration: tokenStyles.errorConstant,
                })
                break
            case 'logicalConstant':
                decorations.push({
                    from,
                    to,
                    decoration: tokenStyles.logicalConstant,
                })
                break
            case 'wrongSuffix':
                decorations.push({
                    from,
                    to,
                    decoration: tokenStyles.wrongSuffix,
                })
                break
        }
    }

    decorations.sort((a, b) => a.from - b.from)
    return Decoration.set(
        decorations.map((d) => d.decoration.range(d.from, d.to))
    )
}

/**
 * Excel-style F4: find the cell-reference token under the cursor and cycle its
 * absolute/relative markers in place. Uses the backend token units held in
 * state (byte offsets over the formula body, i.e. after the leading '='), the
 * same source the highlight decorations use, so "current token" stays in sync
 * with what the user sees highlighted.
 */
function cycleReferenceUnderCursor(v: EditorView): boolean {
    const {state} = v
    const text = state.doc.toString()
    if (!isFormula(text)) return false
    const tokenUnits = state.field(storedTokenUnitsField)

    const hasEq = text.startsWith('=')
    const offset = hasEq ? 1 : 0
    const byteToCharIdx = makeByteToCharIdx(hasEq ? text.slice(1) : text)
    const cursor = state.selection.main.head

    // Match when the cursor is within the reference or right at its end (the
    // just-typed case: type `A1`, press F4).
    const cycle = (from: number, to: number): boolean => {
        const orig = text.slice(from, to)
        const cycled = cycleReferenceAbsolute(orig)
        if (cycled === null || cycled === orig) return false
        v.dispatch({
            changes: {from, to, insert: cycled},
            selection: {anchor: from + cycled.length},
            effects: setLastCycled.of({from, to: from + cycled.length}),
        })
        return true
    }

    // Pressed again before the backend re-tokenized the previous F4's result.
    const last = state.field(lastCycledField)
    if (last && cursor >= last.from && cursor <= last.to)
        return cycle(last.from, last.to)

    for (const tu of tokenUnits) {
        if (tu.tokenType !== 'cellReference') continue
        const from = byteToCharIdx(tu.start) + offset
        const to = byteToCharIdx(tu.end) + offset
        if (cursor < from || cursor > to) continue
        return cycle(from, to)
    }
    return false
}

/**
 * Whether a cell reference could be typed at the caret: the nearest non-space
 * char before it is the leading `=`, an infix operator, `(`, `,` or `:`.
 *
 * Reads the text only, never the highlight tokens: those come back from the
 * worker some time after each edit, and a gate that read them made the same
 * key point at a cell or move the caret depending on how fast it was pressed.
 */
function isReferenceSlot(state: EditorState): boolean {
    const text = state.doc.toString()
    if (!text.startsWith('=')) return false
    const caret = state.selection.main.head
    if (caret < 1) return false
    let i = caret - 1
    while (i >= 1 && /\s/.test(text[i])) i--
    if (i < 1) return true // right after the leading '='
    return '=+-*/^&(,<>:'.includes(text[i])
}

/**
 * How the arrow keys behave while editing, after Excel:
 *
 * - `enter`: the edit began by typing over a cell. At a reference slot (see
 *   {@link isReferenceSlot}), or right after a reference the user pointed at,
 *   arrows point: they pick a cell and write its reference. Anywhere else
 *   they commit the entry and move the grid selection.
 * - `edit`: the edit began with F2 or a double-click, or the user clicked
 *   into the text. Arrows only ever move the caret.
 *
 * F2 switches between the two, as in Excel.
 */
export type FormulaEditMode = 'enter' | 'edit'

/**
 * Options for {@link createFormulaEditor}. These mirror the React component's
 * props minus the React-only bits — the React `style` prop maps to `style`
 * here (applied to the host element) — plus the core-only `mode` and arrow
 * callbacks.
 *
 * Text need not be a formula: plain text is edited without highlighting,
 * autocomplete or point mode. Callbacks receive the full document text,
 * including any leading '='.
 */
export interface FormulaEditorOptions {
    /**
     * Initial value; later changes pushed via `updateOptions({value})` are
     * written into the document (controlled mode).
     */
    value?: string
    /** Initial value when `value` is not given. */
    defaultValue?: string
    /** Where to place the cursor on creation (default: 'end'). */
    initialCursorPosition?: 'start' | 'end'
    /**
     * Fires on every document change — typing, `setValue`, `insertText`,
     * `replaceRange` and controlled `value` updates alike.
     */
    onChange?: (value: string) => void
    /** Fires when the editable content loses focus; typical commit point. */
    onBlur?: (value: string) => void
    /**
     * Enter while no autocomplete list is open (Enter accepts the
     * completion instead). Enter never inserts a newline; Alt+Enter does.
     * `shiftKey` is true for Shift+Enter, which a grid host reads as "move
     * up" instead of down.
     */
    onSubmit?: (value: string, shiftKey: boolean) => void
    /**
     * Ctrl/⌘+Enter: Excel's "enter into every selected cell". A grid host
     * fills its selection and keeps it. Without this, Ctrl/⌘+Enter acts as
     * plain Enter.
     */
    onSubmitAll?: (value: string) => void
    /** Escape. The editor does not revert the text itself. */
    onCancel?: () => void
    /**
     * The mode the edit starts in; see {@link FormulaEditMode}. Default
     * `edit`, where arrows only move the caret. F2 and a click into the text
     * change it afterwards.
     */
    mode?: FormulaEditMode
    /**
     * Point mode: an arrow / Ctrl+Arrow in `enter` mode while the caret sits
     * at a reference slot or {@link isPointing}. Return `true` to consume the
     * key — the host has moved the grid selection / inserted a reference;
     * return `false` to let the arrow move the text caret instead. The editor
     * has no grid, so the actual cell selection lives in this callback.
     */
    onArrowKey?: (
        direction: 'up' | 'down' | 'left' | 'right',
        modifiers: {ctrl: boolean; shift: boolean}
    ) => boolean
    /**
     * Whether the text just before the caret is a reference the host wrote by
     * pointing (an arrow or a click on a cell), so the next arrow moves that
     * reference on rather than committing.
     */
    isPointing?: () => boolean
    /**
     * A plain arrow in `enter` mode away from any reference slot: Excel
     * commits the entry and moves the selection that way. Without this the
     * arrow moves the caret.
     */
    onArrowCommit?: (
        direction: 'up' | 'down' | 'left' | 'right',
        value: string
    ) => void
    /** Fetch token / cell-ref info from the host (required). */
    getDisplayUnits: GetDisplayUnitsFunc
    /**
     * Functions offered by autocomplete + signature help. Defaults to an EMPTY
     * list (no suggestions) — pass `builtinFormulaFunctions` for the bundled
     * set.
     */
    formulaFunctions?: FormulaFunction[]
    /**
     * Current sheet name (for local cell-ref coloring). Defaults to '', so
     * only refs with no sheet prefix count as local.
     */
    sheetName?: string
    /** Merged over the defaults; see `updateOptions` for live changes. */
    config?: FormulaEditorConfig
    /**
     * Extra class(es) added to the host element. Applied at creation and on
     * a config-triggered rebuild only; classes are never removed.
     */
    className?: string
    /** Extra inline styles merged onto the host element (same timing). */
    style?: Partial<CSSStyleDeclaration>
}

/**
 * Imperative handle returned by {@link createFormulaEditor}.
 *
 * Positions are 0-based UTF-16 code-unit offsets (JS string indices) into the
 * whole document, leading '=' included. Every text-changing method fires
 * `onChange`. After `destroy()` the methods are no-ops (`getValue()` returns
 * '', `getView()` null).
 */
export interface FormulaEditorHandle {
    /** Focus without scrolling the page to the editor. */
    focus(): void
    blur(): void
    getValue(): string
    /** Replace the whole document. */
    setValue(value: string): void
    /** Insert text at the caret and move the caret after it. */
    insertText(text: string): void
    /**
     * Replace `[from, to)` and put the caret after the new text — useful for
     * swapping a previously-inserted ref.
     */
    replaceRange(from: number, to: number, text: string): void
    getCursorPosition(): number
    getMode(): FormulaEditMode
    setMode(mode: FormulaEditMode): void
    /**
     * The underlying CodeMirror view, for advanced use. A config change
     * replaces it, so don't hold on to it across `updateOptions`.
     */
    getView(): EditorView | null
    /**
     * Update live options without recreating the editor. Callback / function-
     * list / sheet-name changes apply immediately; a changed `config` rebuilds
     * the view (preserving text + cursor); a changed controlled `value` is
     * dispatched into the document.
     *
     * Callbacks can be cleared by passing the key with `undefined`;
     * `getDisplayUnits` / `formulaFunctions` cannot (falsy is ignored). The
     * rebuild on a config change drops undo history, and when it happens any
     * `value` in the same call is ignored. A new `sheetName` takes effect at
     * the next highlight refresh, not immediately. Do not call after
     * `destroy()` — a config change would mount a fresh view.
     */
    updateOptions(opts: Partial<FormulaEditorOptions>): void
    /**
     * Tear down the view, pending refresh timer and blur listener. Must be
     * called when the host element goes away. The host element keeps the
     * classes / inline styles the editor added.
     */
    destroy(): void
}

const CONFIG_KEYS: (keyof FormulaEditorConfig)[] = [
    'fontSize',
    'fontFamily',
    'lineHeight',
    'textAlign',
    'wordWrap',
    'placeholder',
    'readOnly',
    'autoFocus',
    'showBorder',
]

/**
 * Create a formula editor mounted into `parent`. Returns an imperative handle;
 * call `destroy()` when done.
 *
 * The CodeMirror view is appended to `parent`, which also gets the
 * `formula-editor` class and sizing / border styles. `getDisplayUnits` is
 * called immediately when the initial text is a formula. Does not throw on a failing
 * host callback: `getDisplayUnits` errors are logged to the console.
 */
export function createFormulaEditor(
    parent: HTMLElement,
    options: FormulaEditorOptions
): FormulaEditorHandle {
    // Live options read by CodeMirror callbacks. Mutated by updateOptions so
    // the running view always sees current values without a rebuild.
    const live = {
        onChange: options.onChange,
        onBlur: options.onBlur,
        onSubmit: options.onSubmit,
        onSubmitAll: options.onSubmitAll,
        onCancel: options.onCancel,
        onArrowKey: options.onArrowKey,
        isPointing: options.isPointing,
        onArrowCommit: options.onArrowCommit,
        getDisplayUnits: options.getDisplayUnits,
        formulaFunctions: options.formulaFunctions ?? [],
        sheetName: options.sheetName ?? '',
    }
    let config: Required<FormulaEditorConfig> = {
        ...DEFAULT_CONFIG,
        ...options.config,
    }
    let controlledValue = options.value
    const initialCursorPosition = options.initialCursorPosition ?? 'end'

    // Survives a config rebuild of the view. Mirrored onto the host element as
    // `data-edit-mode` so hosts can show it (Excel's status bar does) and
    // tests can read it.
    let mode: FormulaEditMode = options.mode ?? 'edit'
    function setMode(next: FormulaEditMode) {
        mode = next
        parent.dataset.editMode = next
    }
    setMode(mode)

    let view: EditorView | null = null
    let debounceTimer: ReturnType<typeof setTimeout> | null = null
    let blurHandler: (() => void) | null = null

    function applyHostStyle() {
        parent.classList.add('formula-editor')
        if (options.className) {
            for (const c of options.className.split(/\s+/).filter(Boolean)) {
                parent.classList.add(c)
            }
        }
        parent.style.minHeight = `${config.fontSize * config.lineHeight + 8}px`
        if (config.showBorder) {
            parent.style.border = '1px solid #e0e0e0'
            parent.style.borderRadius = '4px'
        } else {
            parent.style.border = ''
            parent.style.borderRadius = ''
        }
        if (options.style) Object.assign(parent.style, options.style)
    }

    async function updateDecorations(v: EditorView) {
        const text = v.state.doc.toString()
        if (!isFormula(text)) {
            v.dispatch({
                effects: [
                    setTokenDecorations.of(Decoration.none),
                    setStoredTokenUnits.of([]),
                ],
            })
            return
        }
        try {
            const formula = text.startsWith('=') ? text.slice(1) : text
            const displayInfo = await live.getDisplayUnits(formula)
            // The answer is for text that is no longer there (typed on, or
            // committed and emptied), or for a view since replaced. Applying
            // it would put marks past the end of the document, and the next
            // edit would throw mapping them. The edit that changed the text
            // has scheduled its own refresh.
            if (v !== view || v.state.doc.toString() !== text) return
            if (!displayInfo) {
                v.dispatch({
                    effects: [
                        setTokenDecorations.of(Decoration.none),
                        setStoredTokenUnits.of([]),
                    ],
                })
                return
            }
            const decorations = buildDecorations(
                displayInfo,
                live.sheetName,
                formula
            )
            v.dispatch({
                effects: [
                    setTokenDecorations.of(decorations),
                    setStoredTokenUnits.of(displayInfo.tokenUnits),
                ],
            })
        } catch (error) {
            // eslint-disable-next-line no-console
            console.error('Failed to fetch display units:', error)
        }
    }

    async function formulaCompletion(
        context: CompletionContext
    ): Promise<CompletionResult | null> {
        const text = context.state.doc.toString()
        if (!isFormula(text)) return null

        const word = context.matchBefore(/[A-Za-z_][A-Za-z0-9_]*/)
        if (!word) return null

        const query = word.text
        const functions = live.formulaFunctions
        const completions: Completion[] = []

        for (const func of functions) {
            const match = fuzzyMatch(query, func.name)
            if (match.matched) {
                completions.push({
                    label: func.name,
                    type: 'function',
                    detail: '()',
                    info: func.description,
                    apply: (v, _completion, from, to) => {
                        // Renaming a call that already has its `(`: swap the
                        // name only, no second pair and no caret jump.
                        if (v.state.sliceDoc(to, to + 1) === '(') {
                            v.dispatch({
                                changes: {from, to, insert: func.name},
                                selection: {anchor: from + func.name.length},
                            })
                            return
                        }
                        const insertText = `${func.name}()`
                        v.dispatch({
                            changes: {from, to, insert: insertText},
                            selection: {anchor: from + func.name.length + 1},
                        })
                    },
                    boost: match.indices.length,
                })
            }
        }

        if (completions.length === 0) return null

        return {
            from: word.from,
            options: completions,
            validFor: /^[A-Za-z_][A-Za-z0-9_]*$/,
        }
    }

    function buildExtensions() {
        const bracketPairs: Record<string, string> = {
            '(': ')',
            '[': ']',
            '{': '}',
            '"': '"',
            "'": "'",
        }

        const updateListener = EditorView.updateListener.of(
            (update: ViewUpdate) => {
                if (update.docChanged) {
                    const newValue = update.state.doc.toString()
                    live.onChange?.(newValue)
                    if (debounceTimer) clearTimeout(debounceTimer)
                    debounceTimer = setTimeout(() => {
                        updateDecorations(update.view)
                    }, 100)
                }
            }
        )

        // One command per direction, in plain (single step) and Ctrl/Cmd
        // (data-boundary jump) forms; see FormulaEditMode for the rule.
        // Returning false lets the arrow move the text caret.
        const arrowBindings = () => {
            const dirs = ['up', 'down', 'left', 'right'] as const
            const run =
                (dir: (typeof dirs)[number], ctrl: boolean) =>
                (v: EditorView) => {
                    if (mode === 'edit') return false
                    // Up/Down walk an open autocomplete list.
                    if (completionStatus(v.state) === 'active') return false
                    if (isReferenceSlot(v.state) || live.isPointing?.()) {
                        return (
                            live.onArrowKey?.(dir, {ctrl, shift: false}) ??
                            false
                        )
                    }
                    if (ctrl || !live.onArrowCommit) return false
                    live.onArrowCommit(dir, v.state.doc.toString())
                    return true
                }
            const cap = (s: string) => s[0].toUpperCase() + s.slice(1)
            return dirs.flatMap((dir) => [
                {key: `Arrow${cap(dir)}`, run: run(dir, false)},
                {key: `Mod-Arrow${cap(dir)}`, run: run(dir, true)},
            ])
        }

        // Escape closes a visible completion list, otherwise cancels. Ahead of
        // the completion keymap, whose Escape also swallows the key while a
        // completion is merely pending or matched nothing: no list on screen,
        // yet the first Escape did nothing.
        const escapeKeymap = Prec.highest(
            keymap.of([
                {
                    key: 'Escape',
                    run: (v) => {
                        if (completionStatus(v.state) === 'active') {
                            return closeCompletion(v)
                        }
                        live.onCancel?.()
                        return true
                    },
                },
            ])
        )

        const customKeymap = keymap.of([
            {
                // Deleting the opener of an empty pair (e.g. the `(` of an
                // autocompleted `SUM()`) also removes its closer.
                key: 'Backspace',
                run: (v) => {
                    const {state} = v
                    const {from, to} = state.selection.main
                    if (from !== to) return false
                    if (from === 0) return false
                    const doc = state.doc.toString()
                    const charBefore = doc[from - 1]
                    const charAfter = doc[from]
                    if (
                        bracketPairs[charBefore] &&
                        charAfter === bracketPairs[charBefore]
                    ) {
                        v.dispatch({
                            changes: {from: from - 1, to: from + 1},
                            selection: {anchor: from - 1},
                        })
                        return true
                    }
                    return false
                },
            },
            {
                key: 'Tab',
                run: (v) => {
                    if (completionStatus(v.state) === 'active') {
                        return acceptCompletion(v)
                    }
                    return false
                },
            },
            {
                key: 'Enter',
                run: (v) => {
                    if (completionStatus(v.state) === 'active') {
                        return acceptCompletion(v)
                    }
                    live.onSubmit?.(v.state.doc.toString(), false)
                    // Consume even without onSubmit: a formula is one logical
                    // line; newlines go through Alt-Enter.
                    return true
                },
                shift: (v) => {
                    live.onSubmit?.(v.state.doc.toString(), true)
                    return true
                },
            },
            {
                key: 'Mod-Enter',
                run: (v) => {
                    const value = v.state.doc.toString()
                    if (live.onSubmitAll) live.onSubmitAll(value)
                    else live.onSubmit?.(value, false)
                    return true
                },
            },
            {
                key: 'Alt-Enter',
                run: (v) => {
                    v.dispatch(v.state.replaceSelection('\n'), {
                        scrollIntoView: true,
                    })
                    return true
                },
            },
            {
                // Excel-style F4: cycle the cell reference under the cursor
                // through relative / absolute forms (A1 → $A$1 → A$1 → $A1).
                key: 'F4',
                run: (v) => cycleReferenceUnderCursor(v),
            },
            {
                // Excel: F2 switches between Enter and Edit mode.
                key: 'F2',
                run: () => {
                    setMode(mode === 'edit' ? 'enter' : 'edit')
                    return true
                },
            },
            ...arrowBindings(),
        ])

        // Clicking into the text means the user wants to edit it there.
        const clickToEdit = EditorView.domEventHandlers({
            mousedown: () => {
                setMode('edit')
            },
        })

        const theme = EditorView.theme({
            '&': {
                fontSize: `${config.fontSize}px`,
                fontFamily: config.fontFamily,
            },
            '.cm-scroller': {
                overflow: 'auto',
                scrollbarWidth: 'thin',
                scrollbarColor: 'rgba(0,0,0,0.2) transparent',
            },
            '.cm-scroller::-webkit-scrollbar': {
                width: '4px',
                height: '4px',
            },
            '.cm-scroller::-webkit-scrollbar-track': {
                background: 'transparent',
            },
            '.cm-scroller::-webkit-scrollbar-thumb': {
                background: 'rgba(0,0,0,0.2)',
                borderRadius: '2px',
            },
            '.cm-scroller::-webkit-scrollbar-thumb:hover': {
                background: 'rgba(0,0,0,0.3)',
            },
            '.cm-content': {
                padding: '4px',
                lineHeight: String(config.lineHeight),
                textAlign: config.textAlign,
                outline: 'none',
            },
            '.cm-line': {
                padding: '0',
            },
            '&.cm-editor.cm-focused': {
                outline: 'none',
            },
            '&.cm-editor': {
                outline: 'none',
            },
            '.cm-formula-func': {
                fontWeight: 'bold',
                color: '#0066cc',
            },
            '.cm-formula-cellref': {
                borderRadius: '3px',
                padding: '0 2px',
            },
            '.cm-formula-error': {
                color: '#cc0000',
            },
            '.cm-formula-bool': {
                color: '#8250df',
            },
            '.cm-formula-wrong': {
                color: '#ff6b6b',
                textDecoration: 'wavy underline #ff6b6b',
            },
            '.cm-tooltip.cm-tooltip-autocomplete': {
                backgroundColor: '#fff',
                border: '1px solid #e0e0e0',
                borderRadius: '4px',
                boxShadow: '0 2px 8px rgba(0,0,0,0.15)',
            },
            '.cm-tooltip.cm-tooltip-autocomplete ul': {
                fontFamily: config.fontFamily,
                fontSize: `${config.fontSize - 1}px`,
            },
            '.cm-tooltip.cm-tooltip-autocomplete li': {
                padding: '4px 8px',
            },
            // CodeMirror's default selected row is white text on dark blue;
            // a light background needs the text color reset with it.
            '.cm-tooltip.cm-tooltip-autocomplete li[aria-selected]': {
                backgroundColor: '#e3f2fd',
                color: 'inherit',
            },
            '.cm-completionLabel': {
                fontWeight: '500',
            },
            '.cm-completionDetail': {
                marginLeft: '4px',
                color: '#666',
            },
        })

        const extensions = [
            // Tooltips (autocomplete, signature) live in the document body,
            // not inside the editor: hosts put the editor in small
            // overflow-clipped boxes (the in-cell editor is one cell tall).
            // Chromium escapes that clip with position:fixed, but WebKit
            // (Safari, the macOS desktop app) makes CodeMirror fall back to
            // position:absolute, where the list is clipped away entirely.
            // The editor's own document, so a pop-out window works too.
            tooltips({parent: parent.ownerDocument.body}),
            history(),
            tokenDecorationsField,
            storedTokenUnitsField,
            lastCycledField,
            // Before autocompletion: same precedence, and earlier wins.
            escapeKeymap,
            autocompletion({
                override: [formulaCompletion],
                activateOnTyping: true,
                maxRenderedOptions: 20,
            }),
            // Function signature tooltip using tokenUnits from backend
            StateField.define<readonly Tooltip[]>({
                create: () => [],
                update(tooltips, tr) {
                    let tokenUnitsChanged = false
                    for (const effect of tr.effects) {
                        if (effect.is(setStoredTokenUnits)) {
                            tokenUnitsChanged = true
                            break
                        }
                    }

                    if (
                        !tr.docChanged &&
                        !tr.selection &&
                        !tokenUnitsChanged &&
                        tooltips.length > 0
                    ) {
                        return tooltips
                    }

                    const text = tr.state.doc.toString()
                    if (!isFormula(text)) return []

                    const pos = tr.state.selection.main.head
                    const tokenUnits = tr.state.field(storedTokenUnitsField)
                    if (tokenUnits.length === 0) return []

                    const ctx = getFunctionContextFromTokens(
                        text,
                        tokenUnits,
                        pos
                    )
                    if (!ctx) return []

                    const func = live.formulaFunctions.find(
                        (f) => f.name.toUpperCase() === ctx.funcName
                    )
                    if (!func) return []

                    return [
                        {
                            pos,
                            above: true,
                            strictSide: true,
                            arrow: false,
                            create: () =>
                                clickThroughFade(
                                    createSignatureTooltip(func, ctx.argIndex)
                                ),
                        },
                    ]
                },
                provide: (f) =>
                    showTooltip.computeN([f], (state) => state.field(f)),
            }),
            customKeymap,
            clickToEdit,
            keymap.of([...defaultKeymap, ...historyKeymap]),
            updateListener,
            theme,
            ...(config.wordWrap ? [EditorView.lineWrapping] : []),
            placeholderExt(config.placeholder),
        ]

        if (config.readOnly) {
            extensions.push(EditorState.readOnly.of(true))
        }
        return extensions
    }

    function buildView(initialValue: string, cursor?: number) {
        if (view) {
            view.contentDOM.removeEventListener('blur', blurHandler!)
            view.destroy()
        }

        const anchor =
            cursor !== undefined
                ? cursor
                : initialCursorPosition === 'end'
                  ? initialValue.length
                  : 0

        const state = EditorState.create({
            doc: initialValue,
            extensions: buildExtensions(),
            selection: {anchor: Math.min(anchor, initialValue.length)},
        })

        view = new EditorView({state, parent})

        updateDecorations(view)

        if (config.autoFocus) view.focus()

        blurHandler = () => live.onBlur?.(view!.state.doc.toString())
        view.contentDOM.addEventListener('blur', blurHandler)
    }

    applyHostStyle()
    buildView(controlledValue ?? options.defaultValue ?? '')

    function configChanged(next: Required<FormulaEditorConfig>): boolean {
        return CONFIG_KEYS.some((k) => next[k] !== config[k])
    }

    return {
        // preventScroll: the in-cell editor may be parked off-screen while a
        // cross-sheet formula reference is being picked; refocusing it to keep
        // Enter working must not scroll the page to it.
        focus: () => view?.contentDOM.focus({preventScroll: true}),
        blur: () => view?.contentDOM.blur(),
        getValue: () => view?.state.doc.toString() ?? '',
        setValue: (newValue: string) => {
            if (!view) return
            view.dispatch({
                changes: {from: 0, to: view.state.doc.length, insert: newValue},
            })
        },
        insertText: (text: string) => {
            if (!view) return
            const pos = view.state.selection.main.head
            view.dispatch({
                changes: {from: pos, insert: text},
                selection: {anchor: pos + text.length},
            })
        },
        replaceRange: (from: number, to: number, text: string) => {
            if (!view) return
            view.dispatch({
                changes: {from, to, insert: text},
                selection: {anchor: from + text.length},
            })
        },
        getCursorPosition: () => view?.state.selection.main.head ?? 0,
        getMode: () => mode,
        setMode,
        getView: () => view,
        updateOptions: (opts: Partial<FormulaEditorOptions>) => {
            if ('onChange' in opts) live.onChange = opts.onChange
            if ('onBlur' in opts) live.onBlur = opts.onBlur
            if ('onSubmit' in opts) live.onSubmit = opts.onSubmit
            if ('onSubmitAll' in opts) live.onSubmitAll = opts.onSubmitAll
            if ('onCancel' in opts) live.onCancel = opts.onCancel
            if ('onArrowKey' in opts) live.onArrowKey = opts.onArrowKey
            if ('isPointing' in opts) live.isPointing = opts.isPointing
            if ('onArrowCommit' in opts) live.onArrowCommit = opts.onArrowCommit
            if (opts.getDisplayUnits)
                live.getDisplayUnits = opts.getDisplayUnits
            if (opts.formulaFunctions)
                live.formulaFunctions = opts.formulaFunctions
            if (opts.sheetName !== undefined) live.sheetName = opts.sheetName
            if (opts.className !== undefined) options.className = opts.className
            if (opts.style !== undefined) options.style = opts.style

            // A changed config rebuilds the view (preserving text + cursor).
            if (opts.config) {
                const next = {...DEFAULT_CONFIG, ...opts.config}
                if (configChanged(next)) {
                    const text = view?.state.doc.toString() ?? ''
                    const cur = view?.state.selection.main.head
                    config = next
                    applyHostStyle()
                    buildView(text, cur)
                    return
                }
                config = next
            }

            // A changed controlled value is dispatched into the document.
            if ('value' in opts) {
                controlledValue = opts.value
                if (
                    view &&
                    opts.value !== undefined &&
                    opts.value !== view.state.doc.toString()
                ) {
                    view.dispatch({
                        changes: {
                            from: 0,
                            to: view.state.doc.length,
                            insert: opts.value,
                        },
                    })
                }
            }
        },
        destroy: () => {
            if (debounceTimer) clearTimeout(debounceTimer)
            if (view && blurHandler) {
                view.contentDOM.removeEventListener('blur', blurHandler)
            }
            view?.destroy()
            view = null
        },
    }
}
