/**
 * Reading the table another program put on the clipboard as HTML.
 *
 * Works on the text rather than on a DOM: what matters most here — Excel's
 * `mso-number-format` and `x:num` — is exactly what a browser's CSS and HTML
 * models drop, and nothing in the pasted page is ever loaded or run.
 */

import type {StBorderStyle, StHorizontalAlignment} from 'logisheets-web'
import type {Value} from 'logisheets-web'
import {
    namedFormat,
    readFormatted,
    readText,
    regionIsDayFirst,
    type TypedValue,
} from './values'

export interface PastedBorder {
    style: StBorderStyle
    /** `RRGGBB`; absent for the automatic colour. */
    color?: string
}

export interface PastedStyle {
    bold?: boolean
    italic?: boolean
    underline?: 'single' | 'double'
    strike?: boolean
    /** `RRGGBB`, like every colour here. */
    color?: string
    background?: string
    fontSize?: number
    fontName?: string
    horizontal?: StHorizontalAlignment
    vertical?: 'top' | 'center' | 'bottom'
    wrap?: boolean
    borders?: Partial<Record<Side, PastedBorder>>
    numFmt?: string
}

export type Side = 'top' | 'right' | 'bottom' | 'left'

export interface PastedCell {
    value: Value
    style: PastedStyle
}

export interface PastedMerge {
    startRow: number
    startCol: number
    endRow: number
    endCol: number
}

export interface PastedTable {
    rows: PastedCell[][]
    merges: PastedMerge[]
    /**
     * The source is a spreadsheet, so its formatting is meant for cells. A web
     * page's is meant for the page: only emphasis is taken from one.
     */
    fromSheet: boolean
    /** Some numbers came only as displayed, rounded by their format. */
    rounded: boolean
}

type Css = Record<string, string>

const SHEET_SOURCE =
    /urn:schemas-microsoft-com:office:excel|content=["']?Excel\.Sheet|google-sheets-html-origin|data-logisheets|LibreOffice|OpenOffice/i

/** Attribute of the tables this program writes, holding the copy's id. */
export const OWN_TABLE_ATTR = 'data-logisheets'

const VOID = new Set(['br', 'img', 'hr', 'col', 'meta', 'link', 'input', 'wbr'])
/** Elements whose content is not text. */
const OPAQUE = new Set(['style', 'script', 'head', 'title', 'noscript'])

interface OpenCell {
    css: Css
    attrs: Record<string, string>
    text: string
    /** The style where the first visible character stands. */
    textCss?: Css
    pre: boolean
}

/** The clipboard's tables as one, or null when the HTML holds none. */
export function parseHtmlTable(html: string): PastedTable | null {
    if (!/<table[\s>]/i.test(html)) return null
    const fromSheet = SHEET_SOURCE.test(html)
    const rules = parseStyleSheets(html)
    const dayFirst = regionIsDayFirst()

    const rows: PastedCell[][] = []
    const merges: PastedMerge[] = []
    let rounded = false
    /** Cells taken by a rowspan above, as `row,col`. */
    const taken = new Set<string>()

    let tables = 0
    let rowCss: Css = {}
    let cell: OpenCell | null = null
    /** Styles of the elements open inside the cell. */
    let inner: {tag: string; css: Css}[] = []

    const closeCell = () => {
        if (!cell) return
        const open = cell
        cell = null
        inner = []
        const r = rows.length - 1
        const row = rows[r]
        let c = row.length
        while (taken.has(`${r},${c}`)) {
            row[c] = blankCell()
            c++
        }
        const text = open.pre
            ? open.text
            : open.text.replace(/^[ \n]+|[ \n]+$/g, '')
        const css = {...open.css, ...open.textCss}
        const style = toStyle(css, open.css, fromSheet)
        const typed = typeCell(open.attrs, text, css, dayFirst)
        if (typed.numFmt && !/^general$/i.test(typed.numFmt))
            style.numFmt = typed.numFmt
        if (typed.rounded) rounded = true
        if (text.includes('\n')) style.wrap = true
        const spanCols = span(open.attrs.colspan)
        const spanRows = span(open.attrs.rowspan)
        row[c] = {value: typed.value, style}
        for (let dr = 0; dr < spanRows; dr++) {
            for (let dc = 0; dc < spanCols; dc++) {
                if (dr > 0) taken.add(`${r + dr},${c + dc}`)
                // Every cell of a merge carries its style: borders are drawn
                // on the outer ones.
                else if (dc > 0) row[c + dc] = {value: 'empty', style}
            }
        }
        if (spanCols > 1 || spanRows > 1)
            merges.push({
                startRow: r,
                startCol: c,
                endRow: r + spanRows - 1,
                endCol: c + spanCols - 1,
            })
    }

    const token =
        /<!--[\s\S]*?-->|<![^>]*>|<\/?([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^"'>])*)>|[^<]+|</g
    let m: RegExpExecArray | null
    while ((m = token.exec(html))) {
        const tag = m[1]?.toLowerCase()
        if (!tag) {
            // A comment, or text outside any cell.
            if (cell && !m[0].startsWith('<!')) addText(cell, inner, m[0])
            continue
        }
        const closing = m[0][1] === '/'
        if (OPAQUE.has(tag) && !closing) {
            const end = new RegExp(`</${tag}\\s*>`, 'gi')
            end.lastIndex = token.lastIndex
            const e = end.exec(html)
            // `head` is often left open; its elements then stand on their own.
            if (e) token.lastIndex = end.lastIndex
            continue
        }
        if (tag === 'table') {
            if (closing) {
                if (tables === 1) closeCell()
                tables = Math.max(0, tables - 1)
            } else tables++
            continue
        }
        if (tables === 0) continue
        // A table inside a cell contributes its text and nothing else.
        const outer = tables === 1
        if (outer && tag === 'tr') {
            closeCell()
            if (!closing) {
                rows.push([])
                const attrs = parseAttrs(m[2])
                rowCss = cssOf(rules, 'tr', attrs)
            }
            continue
        }
        if (outer && (tag === 'td' || tag === 'th')) {
            closeCell()
            if (!closing) {
                if (rows.length === 0) rows.push([])
                const attrs = parseAttrs(m[2])
                const css: Css = {
                    ...inherited(rowCss),
                    ...(tag === 'th'
                        ? {'font-weight': 'bold', 'text-align': 'center'}
                        : {}),
                    ...cssOf(rules, tag, attrs),
                }
                cell = {
                    css,
                    attrs,
                    text: '',
                    pre: /^pre/.test(css['white-space'] ?? ''),
                }
            }
            continue
        }
        if (!cell) continue
        if (tag === 'br') {
            cell.text = cell.text.replace(/ $/, '') + '\n'
            continue
        }
        if (/^(p|div|li|tr|h[1-6])$/.test(tag)) {
            // A new block starts a new line.
            if (cell.text.trim() !== '' && !cell.text.endsWith('\n'))
                cell.text += '\n'
        } else if (/^t[dh]$/.test(tag) && cell.text !== '') cell.text += ' '
        if (closing) {
            for (let i = inner.length - 1; i >= 0; i--) {
                if (inner[i].tag !== tag) continue
                inner.length = i
                break
            }
        } else if (!VOID.has(tag)) {
            const attrs = parseAttrs(m[2])
            inner.push({
                tag,
                css: {...tagCss(tag, attrs), ...cssOf(rules, tag, attrs)},
            })
        }
    }
    closeCell()

    // Rows that only a rowspan reaches into, and ragged rows, made square.
    const width = Math.max(
        0,
        ...rows.map((r) => r.length),
        ...merges.map((x) => x.endCol + 1)
    )
    const height = Math.max(rows.length, ...merges.map((x) => x.endRow + 1))
    if (width === 0) return null
    for (let r = 0; r < height; r++) {
        const row = (rows[r] ??= [])
        for (let c = 0; c < width; c++) row[c] ??= blankCell()
    }
    for (const x of merges) {
        const {style} = rows[x.startRow][x.startCol]
        for (let r = x.startRow; r <= x.endRow; r++)
            for (let c = x.startCol; c <= x.endCol; c++)
                if (r !== x.startRow || c !== x.startCol)
                    rows[r][c] = {value: 'empty', style}
    }
    return {rows, merges, fromSheet, rounded}
}

const blankCell = (): PastedCell => ({value: 'empty', style: {}})

const span = (s: string | undefined) => {
    const n = parseInt(s ?? '1', 10)
    return n >= 1 && n <= 16384 ? n : 1
}

function addText(cell: OpenCell, inner: {css: Css}[], raw: string): void {
    let text = decodeEntities(raw)
    if (!cell.pre) {
        text = text.replace(/[ \t\r\n]+/g, ' ')
        if (/(^|[ \n])$/.test(cell.text)) text = text.replace(/^ /, '')
    }
    // After collapsing, so that a no-break space is a space that stayed.
    text = text.replace(/\u00a0/g, ' ')
    if (text === '') return
    if (!cell.textCss && text.trim() !== '') {
        cell.textCss = {}
        for (const e of inner) Object.assign(cell.textCss, inherited(e.css))
    }
    cell.text += text
}

const ENTITIES: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: '\u00a0',
    yen: '¥',
    euro: '€',
    pound: '£',
    cent: '¢',
    copy: '©',
    reg: '®',
    trade: '™',
    deg: '°',
    plusmn: '±',
    times: '×',
    divide: '÷',
    middot: '·',
    bull: '•',
    hellip: '…',
    ndash: '–',
    mdash: '—',
    lsquo: '‘',
    rsquo: '’',
    ldquo: '“',
    rdquo: '”',
    minus: '−',
    micro: 'µ',
    sup2: '²',
    sup3: '³',
    frac12: '½',
    ensp: ' ',
    emsp: ' ',
    thinsp: ' ',
}

export function decodeEntities(s: string): string {
    return s.replace(
        /&(?:#x([0-9a-f]+)|#(\d+)|([a-z][a-z0-9]*));?/gi,
        (all, hex, dec, name) => {
            if (name) return ENTITIES[name] ?? all
            const code = hex ? parseInt(hex, 16) : parseInt(dec, 10)
            return code > 0 && code <= 0x10ffff
                ? String.fromCodePoint(code)
                : all
        }
    )
}

export function parseAttrs(s: string): Record<string, string> {
    const out: Record<string, string> = {}
    for (const m of s.matchAll(
        /([^\s=/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g
    )) {
        const name = m[1].toLowerCase()
        if (!(name in out))
            out[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '')
    }
    return out
}

/** `a:b;c:"d;e"` as properties; quoted semicolons do not end one. */
export function parseCss(s: string): Css {
    const out: Css = {}
    for (const m of s.matchAll(
        /([\w-]+)\s*:\s*((?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\\.|[^;"'\\])*)/g
    )) {
        const value = m[2].replace(/\s*!important\s*$/i, '').trim()
        if (value) out[m[1].toLowerCase()] = value
    }
    return out
}

/** The document's rules for a bare tag (`td`), a class (`.xl65`) or both. */
function parseStyleSheets(html: string): Map<string, Css> {
    const rules = new Map<string, Css>()
    for (const [, body] of html.matchAll(
        /<style[^>]*>([\s\S]*?)<\/style\s*>/gi
    )) {
        const css = body.replace(/<!--|-->|\/\*[\s\S]*?\*\//g, '')
        for (const m of css.matchAll(
            /([^{}]+)\{((?:"(?:\\.|[^"\\])*"|[^{}"])*)\}/g
        )) {
            const props = parseCss(m[2])
            for (const raw of m[1].split(',')) {
                const selector = raw.trim().toLowerCase()
                if (!/^[a-z0-9]*(\.[\w-]+)?$/.test(selector)) continue
                rules.set(selector, {...rules.get(selector), ...props})
            }
        }
    }
    return rules
}

function cssOf(
    rules: Map<string, Css>,
    tag: string,
    attrs: Record<string, string>
): Css {
    const css: Css = {...rules.get(tag)}
    if (attrs.bgcolor) css['background-color'] = attrs.bgcolor
    if (attrs.align) css['text-align'] = attrs.align
    if (attrs.valign) css['vertical-align'] = attrs.valign
    for (const c of (attrs.class ?? '').toLowerCase().split(/\s+/)) {
        if (c) Object.assign(css, rules.get(`.${c}`), rules.get(`${tag}.${c}`))
    }
    if (attrs.style) Object.assign(css, parseCss(attrs.style))
    return css
}

function tagCss(tag: string, attrs: Record<string, string>): Css {
    switch (tag) {
        case 'b':
        case 'strong':
            return {'font-weight': 'bold'}
        case 'i':
        case 'em':
            return {'font-style': 'italic'}
        case 'u':
            return {'text-decoration': 'underline'}
        case 's':
        case 'strike':
        case 'del':
            return {'text-decoration': 'line-through'}
        case 'font': {
            const css: Css = {}
            if (attrs.color) css.color = attrs.color
            if (attrs.face) css['font-family'] = attrs.face
            return css
        }
    }
    return {}
}

const INHERITED =
    /^(font|color$|text-|white-space|mso-number-format|background)/

/** What a cell takes from the row, or its text from an element around it. */
function inherited(css: Css): Css {
    return Object.fromEntries(
        Object.entries(css).filter(([k]) => INHERITED.test(k))
    )
}

function typeCell(
    attrs: Record<string, string>,
    text: string,
    css: Css,
    dayFirst: boolean
): TypedValue {
    const fmt = css['mso-number-format']
        ? decodeMsoFormat(css['mso-number-format'])
        : (sheetsFormat(attrs) ?? libreFormat(attrs))
    const exact = attrs['x:num'] || attrs.sdval
    if (exact && Number.isFinite(Number(exact)))
        return {value: {type: 'number', value: Number(exact)}, numFmt: fmt}
    if ('x:str' in attrs) return {value: textValue(text), numFmt: fmt}
    const sheets = sheetsValue(attrs)
    if (sheets) return {value: sheets, numFmt: fmt}
    return fmt ? readFormatted(text, fmt, dayFirst) : readText(text)
}

const textValue = (text: string): Value =>
    text === '' ? 'empty' : {type: 'str', value: text}

/** The typed value Google Sheets puts next to the displayed text. */
function sheetsValue(attrs: Record<string, string>): Value | undefined {
    const raw = attrs['data-sheets-value']
    if (!raw) return undefined
    try {
        const v = JSON.parse(raw) as Record<string, unknown>
        if (typeof v['3'] === 'number') return {type: 'number', value: v['3']}
        if (typeof v['2'] === 'string') return textValue(v['2'])
        if (v['4'] === 0 || v['4'] === 1)
            return {type: 'bool', value: v['4'] === 1}
    } catch {
        // Not the shape we know: the text says what it can.
    }
    return undefined
}

function sheetsFormat(attrs: Record<string, string>): string | undefined {
    const raw = attrs['data-sheets-numberformat']
    if (!raw) return undefined
    try {
        const v = JSON.parse(raw) as Record<string, unknown>
        return typeof v['2'] === 'string' && v['2'] ? v['2'] : undefined
    } catch {
        return undefined
    }
}

/** LibreOffice's `sdnum="1033;0;0.00"`: language, unused, format. */
function libreFormat(attrs: Record<string, string>): string | undefined {
    const fmt = attrs.sdnum?.split(';').slice(2).join(';')
    return fmt || undefined
}

/** `"\#\,\#\#0\.00"` → `#,##0.00`; a bare word is one of Excel's names. */
export function decodeMsoFormat(css: string): string {
    const m = /^"([\s\S]*)"$|^'([\s\S]*)'$/.exec(css.trim())
    const raw = m ? (m[1] ?? m[2]) : css.trim()
    const fmt = raw.replace(/\\([0-9a-fA-F]{4})|\\([\s\S])/g, (_, hex, ch) =>
        hex ? String.fromCharCode(parseInt(hex, 16)) : ch
    )
    return namedFormat(fmt)
}

function toStyle(css: Css, box: Css, fromSheet: boolean): PastedStyle {
    const s: PastedStyle = {}
    const weight = css['font-weight']
    if (weight && (/^bold/.test(weight) || Number(weight) >= 600)) s.bold = true
    if (/italic|oblique/.test(css['font-style'] ?? '')) s.italic = true
    const line = `${css['text-decoration'] ?? ''} ${css['text-decoration-line'] ?? ''}`
    if (line.includes('underline'))
        s.underline = /double/.test(css['text-underline-style'] ?? '')
            ? 'double'
            : 'single'
    if (line.includes('line-through')) s.strike = true
    if (!fromSheet) return s

    const color = parseColor(css.color)
    // Black is what a cell has anyway; keep following the theme.
    if (color && color !== '000000') s.color = color
    const back = parseColor(
        box['background-color'] ?? firstColor(box.background)
    )
    if (back) s.background = back
    const size = /^([\d.]+)(pt|px)/.exec(css['font-size'] ?? '')
    if (size) {
        const pt = Number(size[1]) * (size[2] === 'px' ? 0.75 : 1)
        if (pt >= 1 && pt <= 409) s.fontSize = Math.round(pt * 2) / 2
    }
    const font = css['font-family']
        ?.split(',')[0]
        .trim()
        .replace(/^["']|["']$/g, '')
    if (font && !/^(sans-serif|serif|monospace|docs-.*)$/i.test(font))
        s.fontName = font
    const align = box['text-align']?.toLowerCase()
    if (align === 'left' || align === 'center' || align === 'right')
        s.horizontal = align
    else if (align === 'justify') s.horizontal = 'justify'
    const v = box['vertical-align']?.toLowerCase()
    if (v === 'top' || v === 'bottom') s.vertical = v
    else if (v === 'middle') s.vertical = 'center'
    // Every spreadsheet marks unwrapped text one way or the other; only the
    // explicit mark counts.
    if (box['white-space'] === 'normal' || box['white-space'] === 'pre-wrap')
        s.wrap = true
    const borders: PastedStyle['borders'] = {}
    for (const side of ['top', 'right', 'bottom', 'left'] as const) {
        const b = parseBorder(box[`border-${side}`] ?? box.border)
        if (b) borders[side] = b
    }
    if (Object.keys(borders).length > 0) s.borders = borders
    return s
}

function parseBorder(css: string | undefined): PastedBorder | undefined {
    if (!css) return undefined
    const kind =
        /\b(none|hidden|solid|dashed|dotted|double|hairline|dot-dash-slanted|dot-dash|dot-dot-dash)\b/i
            .exec(css)?.[1]
            .toLowerCase()
    if (!kind || kind === 'none' || kind === 'hidden') return undefined
    const w = /([\d.]+)(pt|px)/.exec(css)
    const pt = w ? Number(w[1]) * (w[2] === 'px' ? 0.75 : 1) : 0.5
    if (pt === 0) return undefined
    const medium = pt >= 0.9
    const style: StBorderStyle =
        kind === 'double'
            ? 'double'
            : kind === 'hairline'
              ? 'hair'
              : kind === 'dotted'
                ? 'dotted'
                : kind === 'dashed'
                  ? medium
                      ? 'mediumDashed'
                      : 'dashed'
                  : kind === 'dot-dash'
                    ? medium
                        ? 'mediumDashDot'
                        : 'dashDot'
                    : kind === 'dot-dot-dash'
                      ? medium
                          ? 'mediumDashDotDot'
                          : 'dashDotDot'
                      : kind === 'dot-dash-slanted'
                        ? 'slantDashDot'
                        : pt >= 1.4
                          ? 'thick'
                          : medium
                            ? 'medium'
                            : 'thin'
    const color = parseColor(firstColor(css))
    return color ? {style, color} : {style}
}

const COLOR_NAMES: Record<string, string> = {
    black: '000000',
    white: 'FFFFFF',
    red: 'FF0000',
    lime: '00FF00',
    green: '008000',
    blue: '0000FF',
    yellow: 'FFFF00',
    aqua: '00FFFF',
    cyan: '00FFFF',
    fuchsia: 'FF00FF',
    magenta: 'FF00FF',
    gray: '808080',
    grey: '808080',
    silver: 'C0C0C0',
    maroon: '800000',
    olive: '808000',
    navy: '000080',
    purple: '800080',
    teal: '008080',
    orange: 'FFA500',
}

function firstColor(css: string | undefined): string | undefined {
    if (!css) return undefined
    return css
        .match(/#[0-9a-f]{3,8}\b|rgba?\([^)]*\)|[a-z]+/gi)
        ?.find((t) => parseColor(t) !== undefined)
}

/** `RRGGBB`, or undefined for no colour, a transparent or an unknown one. */
export function parseColor(css: string | undefined): string | undefined {
    if (!css) return undefined
    const s = css.trim().toLowerCase()
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(s)?.[1]
    if (hex)
        return (
            hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex
        ).toUpperCase()
    const rgb =
        /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(
            s
        )
    if (rgb) {
        if (rgb[4] !== undefined && parseFloat(rgb[4]) === 0) return undefined
        return [rgb[1], rgb[2], rgb[3]]
            .map((n) => Math.min(255, Number(n)).toString(16).padStart(2, '0'))
            .join('')
            .toUpperCase()
    }
    return COLOR_NAMES[s]
}
