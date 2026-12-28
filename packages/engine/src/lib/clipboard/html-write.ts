/**
 * Writing copied cells as the HTML other spreadsheets read.
 *
 * Values, not formulas: a pasted `=B2*C2` would read whatever stands at B2 of
 * the other workbook. Numbers go out twice, as displayed and, in Excel's
 * `x:num`, in full — a price shown as 1,234.57 is not rounded by the trip.
 */

import type {Border, BorderPr, CellInfo, Color, Style} from 'logisheets-web'
import {OWN_TABLE_ATTR, type PastedMerge} from './html-read'
import {readText} from './values'

export interface CopiedCell {
    info: CellInfo
    /** The value as the grid shows it. */
    text: string
}

export function toHtml(
    rows: readonly (readonly CopiedCell[])[],
    merges: readonly PastedMerge[],
    id: string
): string {
    const covered = new Set<string>()
    const spans = new Map<string, string>()
    for (const m of merges) {
        const cols = m.endCol - m.startCol + 1
        const height = m.endRow - m.startRow + 1
        spans.set(
            `${m.startRow},${m.startCol}`,
            (cols > 1 ? ` colspan=${cols}` : '') +
                (height > 1 ? ` rowspan=${height}` : '')
        )
        for (let r = m.startRow; r <= m.endRow; r++)
            for (let c = m.startCol; c <= m.endCol; c++)
                if (r !== m.startRow || c !== m.startCol)
                    covered.add(`${r},${c}`)
    }
    const body = rows
        .map((row, r) => {
            const cells = row
                .map((cell, c) =>
                    covered.has(`${r},${c}`)
                        ? ''
                        : td(cell, spans.get(`${r},${c}`) ?? '')
                )
                .join('')
            return `<tr>${cells}</tr>`
        })
        .join('\n')
    return (
        '<html xmlns:o="urn:schemas-microsoft-com:office:office" ' +
        'xmlns:x="urn:schemas-microsoft-com:office:excel" ' +
        'xmlns="http://www.w3.org/TR/REC-html40">' +
        '<head><meta charset="utf-8"></head><body><!--StartFragment-->' +
        `<table ${OWN_TABLE_ATTR}="${id}" border="0" cellpadding="0" ` +
        `cellspacing="0" style="border-collapse:collapse">\n${body}\n` +
        '</table><!--EndFragment--></body></html>'
    )
}

function td({info, text}: CopiedCell, span: string): string {
    const {value, style} = info
    let attrs = span
    let format = style.formatter
    if (value !== 'empty' && value.type === 'number')
        attrs += ` x:num="${value.value}"`
    else if (value !== 'empty' && value.type === 'str') {
        attrs += ' x:str'
        // Text another program would take for a number or a formula.
        const read = readText(text).value
        if (
            /^[=+\-@]/.test(text) ||
            read === 'empty' ||
            read.type !== 'str' ||
            /^[\d.,/:\s-]+$/.test(text)
        )
            format = '@'
    }
    const css = toCss(style, format)
    const content = escapeHtml(text)
        .replace(/ {2}/g, ' &nbsp;')
        .replace(/^ | $/g, '&nbsp;')
        .replace(/\r?\n/g, '<br style="mso-data-placement:same-cell">')
    return `<td${attrs}${css ? ` style='${escapeAttr(css)}'` : ''}>${content}</td>`
}

const escapeHtml = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const escapeAttr = (s: string) => escapeHtml(s).replace(/'/g, '&#39;')

function toCss(style: Style, format: string): string {
    const css: string[] = []
    const {font, fill, border, alignment} = style
    if (font.bold) css.push('font-weight:700')
    if (font.italic) css.push('font-style:italic')
    const lines = [
        font.underline && font.underline.val !== 'none' ? 'underline' : '',
        font.strike ? 'line-through' : '',
    ].filter(Boolean)
    if (lines.length > 0) css.push(`text-decoration:${lines.join(' ')}`)
    if (font.underline?.val.startsWith('double'))
        css.push('text-underline-style:double')
    const color = hex(font.color)
    if (color) css.push(`color:${color}`)
    if (font.sz) css.push(`font-size:${font.sz}pt`)
    if (font.name?.val)
        css.push(`font-family:"${font.name.val.replace(/["\\]/g, '')}"`)
    if (fill.type === 'patternFill') {
        const {patternType, fgColor, bgColor} = fill.value
        const back =
            patternType && patternType !== 'none'
                ? (hex(fgColor) ?? hex(bgColor))
                : undefined
        if (back) css.push(`background-color:${back}`)
    }
    const h = alignment?.horizontal
    if (h === 'left' || h === 'center' || h === 'right' || h === 'justify')
        css.push(`text-align:${h}`)
    const v = alignment?.vertical
    if (v === 'top' || v === 'bottom') css.push(`vertical-align:${v}`)
    else if (v === 'center') css.push('vertical-align:middle')
    css.push(`white-space:${alignment?.wrapText ? 'normal' : 'nowrap'}`)
    for (const side of ['top', 'right', 'bottom', 'left'] as const) {
        const b = borderCss(border, side)
        if (b) css.push(`border-${side}:${b}`)
    }
    if (format && !/^general$/i.test(format))
        css.push(`mso-number-format:"${encodeMsoFormat(format)}"`)
    return css.join(';')
}

const BORDER_CSS: Record<BorderPr['style'], string> = {
    none: '',
    hair: '.5pt hairline',
    thin: '.5pt solid',
    medium: '1.0pt solid',
    thick: '1.5pt solid',
    double: '2.0pt double',
    dotted: '.5pt dotted',
    dashed: '.5pt dashed',
    mediumDashed: '1.0pt dashed',
    dashDot: '.5pt dot-dash',
    mediumDashDot: '1.0pt dot-dash',
    dashDotDot: '.5pt dot-dot-dash',
    mediumDashDotDot: '1.0pt dot-dot-dash',
    slantDashDot: '1.0pt dot-dash-slanted',
}

function borderCss(
    border: Border,
    side: 'top' | 'right' | 'bottom' | 'left'
): string {
    const b = border[side]
    const line = b ? BORDER_CSS[b.style] : ''
    return line ? `${line} ${hex(b?.color) ?? 'windowtext'}` : ''
}

function hex(c: Color | undefined): string | undefined {
    if (!c || c.red === undefined || c.alpha === 0) return undefined
    const part = (n: number | undefined) =>
        Math.round(n ?? 0)
            .toString(16)
            .padStart(2, '0')
    return `#${part(c.red)}${part(c.green)}${part(c.blue)}`
}

/** The inverse of `decodeMsoFormat`. */
export function encodeMsoFormat(fmt: string): string {
    return fmt.replace(/[^\w\u0080-\uffff]/g, (ch) =>
        ch === '"' || ch === "'"
            ? `\\00${ch.charCodeAt(0).toString(16)}`
            : `\\${ch}`
    )
}
