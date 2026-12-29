/**
 * Reading what another program shows as text back into typed values.
 *
 * Excel, Google Sheets and web pages put DISPLAYED text on the clipboard —
 * `1,234.50`, `12%`, `¥1,200`, `2024/3/5` — next to, at best, a number format.
 * Stored as they stand these would be text no formula can add up, so they are
 * turned back into numbers and the format they were shown in.
 *
 * When a text could be read two ways it stays text: a wrong number looks
 * exactly like a right one, while text is visibly not a number.
 */

import type {Value} from 'logisheets-web'

export interface TypedValue {
    value: Value
    /** The number format to show it in, when the text implies one. */
    numFmt?: string
    /** The text shows fewer digits than its format may have hidden. */
    rounded?: boolean
}

const EMPTY: Value = 'empty'
const str = (value: string): Value => ({type: 'str', value})
const num = (value: number): Value => ({type: 'number', value})

const ERRORS = new Set([
    '#DIV/0!',
    '#N/A',
    '#NAME?',
    '#NULL!',
    '#NUM!',
    '#REF!',
    '#VALUE!',
])

/** Excel stores 15 significant digits; a longer run of them is an ID. */
const MAX_DIGITS = 15

const NUMBER =
    /^([+-]?)(\(?)([+-]?)([$¥￥€£]?)\s*(\d{1,3}(?:,\d{3})+|\d+)?(?:\.(\d*))?(?:[eE]([+-]?\d+))?\s*([€]?)(%?)(\)?)$/

/** Type a displayed text on its own evidence. */
export function readText(raw: string): TypedValue {
    const text = raw.replace(/\u00a0/g, ' ').trim()
    if (text === '') return {value: EMPTY}
    const upper = text.toUpperCase()
    if (upper === 'TRUE' || upper === 'FALSE')
        return {value: {type: 'bool', value: upper === 'TRUE'}}
    if (ERRORS.has(upper)) return {value: {type: 'error', value: upper}}
    return readNumber(text) ?? readDate(text) ?? {value: str(raw)}
}

function readNumber(text: string): TypedValue | undefined {
    const m = NUMBER.exec(text)
    if (!m) return undefined
    const [, sign, open, inner, before, whole = '', frac, exp, after, pct] = m
    const close = m[10]
    if (whole === '' && !frac) return undefined
    if ((open === '(') !== (close === ')')) return undefined
    if (sign && (open || inner)) return undefined
    // In parentheses a sign would negate twice.
    if (open && inner) return undefined
    const digits = whole.replace(/,/g, '')
    // `007` is a code, not seven.
    if (digits.length > 1 && digits.startsWith('0')) return undefined
    if ((digits + (frac ?? '')).replace(/^0+/, '').length > MAX_DIGITS)
        return undefined
    const negative = open === '(' || sign === '-' || inner === '-'
    // Shifting the exponent, rather than dividing, keeps `12.3%` exact.
    const power = Number(exp ?? 0) - (pct ? 2 : 0)
    const n = Number(
        `${negative ? '-' : ''}${digits || '0'}.${frac || '0'}e${power}`
    )
    if (!Number.isFinite(n)) return undefined
    const decimals = frac ? `.${'0'.repeat(frac.length)}` : ''
    let numFmt: string | undefined
    const symbol = before || after
    if (pct) numFmt = `0${decimals}%`
    else if (symbol)
        numFmt = before
            ? `"${symbol}"#,##0${decimals}`
            : `#,##0${decimals}"${symbol}"`
    else if (whole.includes(',')) numFmt = `#,##0${decimals}`
    else if (exp !== undefined) numFmt = `0${decimals}E+00`
    return {value: num(n), numFmt}
}

const DAY_MS = 86400000

/**
 * Excel's serial for a calendar day, or undefined when there is no such day.
 * Serials count a 29 February 1900 that never was, hence the shift before
 * March of that year.
 */
export function dateSerial(
    y: number,
    m: number,
    d: number
): number | undefined {
    if (y < 1900 || y > 9999) return undefined
    const t = Date.UTC(y, m - 1, d)
    const back = new Date(t)
    if (back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d)
        return undefined
    const days = Math.round((t - Date.UTC(1899, 11, 30)) / DAY_MS)
    return days < 61 ? days - 1 : days
}

function timeFraction(h: number, min: number, s: number): number | undefined {
    if (h > 23 || min > 59 || s >= 60) return undefined
    return (h * 3600 + min * 60 + s) / 86400
}

/**
 * Only orders nobody reads two ways: year first, with or without a time.
 * `3/5/2024` is March to some and May to others.
 */
function readDate(text: string): TypedValue | undefined {
    const m =
        /^(?:(\d{4})([-/年])(\d{1,2})([-/月])(\d{1,2})日?)?(?:(?:^|[ T]+)(\d{1,2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?)?$/.exec(
            text
        )
    if (!m) return undefined
    const [, y, sep1, mo, sep2, d, h, min, s] = m
    if (y === undefined && h === undefined) return undefined
    let serial = 0
    let fmt = ''
    if (y !== undefined) {
        const chinese = sep1 === '年'
        if (chinese ? sep2 !== '月' : sep1 !== sep2) return undefined
        const day = dateSerial(Number(y), Number(mo), Number(d))
        if (day === undefined) return undefined
        serial = day
        const pad = mo.length === 2 && d.length === 2 && !chinese
        const [mm, dd] = pad ? ['mm', 'dd'] : ['m', 'd']
        fmt = chinese ? 'yyyy"年"m"月"d"日"' : `yyyy${sep1}${mm}${sep1}${dd}`
    }
    if (h !== undefined) {
        const t = timeFraction(Number(h), Number(min), Number(s ?? 0))
        if (t === undefined) return undefined
        serial += t
        fmt += `${fmt ? ' ' : ''}${fmt ? 'hh' : 'h'}:mm${s ? ':ss' : ''}`
    }
    return {value: num(serial), numFmt: fmt}
}

/** Formats the HTML of Excel names rather than spells out. */
const NAMED_FORMATS: Record<string, string> = {
    'general number': 'General',
    'short date': 'm/d/yyyy',
    'medium date': 'd-mmm-yy',
    'long date': 'dddd, mmmm d, yyyy',
    'short time': 'h:mm',
    'medium time': 'h:mm AM/PM',
    'long time': 'h:mm:ss',
    'general date': 'm/d/yyyy h:mm',
    currency: '"$"#,##0.00',
    fixed: '0.00',
    standard: '#,##0.00',
    percent: '0.00%',
    scientific: '0.00E+00',
}

export function namedFormat(name: string): string {
    return NAMED_FORMATS[name.toLowerCase()] ?? name
}

/** Drop the parts of a format section that are literal text or directives. */
function bare(section: string): string {
    return section
        .replace(/"[^"]*"/g, '')
        .replace(/\\./g, '')
        .replace(/[_*]./g, '')
        .replace(/\[[^\]]*\]/g, '')
}

export function isDateFormat(fmt: string): boolean {
    const f = bare(fmt.split(';')[0])
        .toLowerCase()
        .replace(/general/g, '')
        // `0.00E+00` is not an era.
        .replace(/e[+-]/g, '')
    return /[ymdhs]/.test(f)
}

/**
 * Type a displayed text knowing the format it was shown in. `dayFirst` settles
 * the one format whose order the system decides, the short date.
 */
export function readFormatted(
    raw: string,
    fmt: string,
    dayFirst = false
): TypedValue {
    if (fmt === '' || /^general$/i.test(fmt)) return readText(raw)
    if (fmt === '@') {
        return {value: raw === '' ? EMPTY : str(raw), numFmt: fmt}
    }
    const text = raw.replace(/\u00a0/g, ' ').trim()
    if (text === '') return {value: EMPTY, numFmt: fmt}
    if (isDateFormat(fmt)) {
        const order =
            dayFirst && fmt.startsWith('m/d/yyyy')
                ? fmt.replace('m/d/yyyy', 'd/m/yyyy')
                : fmt
        const serial = parseDateBy(text, order)
        if (serial !== undefined) {
            return {value: num(serial), numFmt: order}
        }
        return keepFormat(readText(raw), fmt)
    }
    const own = readText(raw)
    if (own.value !== 'empty' && own.value.type !== 'str') {
        return finish(own, fmt)
    }
    // An accounting format shows zero as a dash.
    if (/^[^\d]*-$/.test(text) && /"-"|\\-/.test(fmt.split(';')[2] ?? ''))
        return {value: num(0), numFmt: fmt}
    // Units spelled out in the format: `0.0"kg"`.
    let stripped = text
    for (const [, quoted, escaped] of fmt.matchAll(/"([^"]*)"|\\(.)/g)) {
        const literal = (quoted ?? escaped).trim()
        if (literal && !/^[-().,%\d]+$/.test(literal))
            stripped = stripped.replace(literal, '')
    }
    const currency = /\[\$([^\]-]*)(?:-[^\]]*)?\]/.exec(fmt)?.[1]
    if (currency) stripped = stripped.replace(currency, '')
    // The symbol's room may stand between the sign and the digits.
    const inner = readNumber(stripped.replace(/^([-(])\s+/, '$1').trim())
    if (inner) return finish(inner, fmt)
    return {value: str(raw), numFmt: fmt}
}

function keepFormat(v: TypedValue, numFmt: string): TypedValue {
    return {...v, numFmt}
}

/** `v` read from text shown in the number format `fmt`. */
function finish(v: TypedValue, fmt: string): TypedValue {
    if (v.value === 'empty' || v.value.type !== 'number')
        return {value: v.value, numFmt: fmt}
    const f = bare(fmt.split(';')[0])
    // Commas after the last digit scale by thousands: `0.0,,` shows millions.
    const scale = /[0#?](,+)(?![0#?,])/.exec(f)?.[1].length ?? 0
    const value = scale
        ? Number(`${v.value.value}e${scale * 3}`)
        : v.value.value
    return {value: num(value), numFmt: fmt, rounded: true}
}

const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ')

type DatePart = 'y' | 'mo' | 'd' | 'h' | 'mi' | 's' | 'ap' | 'skip'

function dateParts(fmt: string): DatePart[] {
    const f = bare(fmt.split(';')[0]).toLowerCase()
    const out: DatePart[] = []
    for (const [token] of f.matchAll(/y+|m+|d+|h+|s+|am\/pm|a\/p/g)) {
        const kind = token[0]
        if (kind === 'a') out.push('ap')
        else if (kind === 'y') out.push('y')
        else if (kind === 'h') out.push('h')
        else if (kind === 'd') out.push(token.length > 2 ? 'skip' : 'd')
        else if (kind === 's') {
            // The `m` before seconds is minutes, as in `mm:ss`.
            if (out[out.length - 1] === 'mo') out[out.length - 1] = 'mi'
            out.push('s')
        } else out.push(out[out.length - 1] === 'h' ? 'mi' : 'mo')
    }
    return out
}

function parseDateBy(text: string, fmt: string): number | undefined {
    // A date already written year first is read as such whatever the format:
    // the system's short date is often not the one its name stands for.
    const plain = readDate(text)
    if (plain && plain.value !== 'empty' && plain.value.type === 'number')
        return plain.value.value
    const parts = dateParts(fmt)
    const words = text.match(/\d+(?:\.\d+)?|[A-Za-z]+/g) ?? []
    const got: Partial<Record<DatePart, number>> = {}
    let w = 0
    for (const part of parts) {
        const word = words[w++]
        if (word === undefined) return undefined
        if (part === 'skip') {
            // A weekday in a script the pattern above does not match took no
            // word.
            if (/^\d/.test(word)) w--
            continue
        }
        if (part === 'ap') {
            const p = word.toLowerCase()
            if (!/^[ap]m?$/.test(p)) return undefined
            got.ap = p.startsWith('p') ? 1 : 0
            continue
        }
        let n = Number(word)
        if (part === 'mo' && Number.isNaN(n))
            n = MONTHS.indexOf(word.slice(0, 3).toLowerCase()) + 1 || NaN
        if (Number.isNaN(n)) return undefined
        // Excel's window for two-digit years.
        if (part === 'y' && word.length <= 2) n += n < 30 ? 2000 : 1900
        got[part] = n
    }
    if (w !== words.length) return undefined
    let serial = 0
    if (got.y !== undefined || got.mo !== undefined || got.d !== undefined) {
        // `Mar-24` without a day is the first; without a year it is unknown.
        if (got.y === undefined || got.mo === undefined) return undefined
        const day = dateSerial(got.y, got.mo, got.d ?? 1)
        if (day === undefined) return undefined
        serial = day
    }
    if (got.h !== undefined) {
        let h = got.h
        if (got.ap !== undefined) h = (h % 12) + (got.ap ? 12 : 0)
        const t = timeFraction(h, got.mi ?? 0, got.s ?? 0)
        if (t === undefined) return undefined
        serial += t
    } else if (got.mi !== undefined) return undefined
    return serial
}

/** Whether the user's region writes 5 March as 5/3. */
export function regionIsDayFirst(): boolean {
    try {
        const parts = new Intl.DateTimeFormat().formatToParts(new Date())
        const at = (type: string) => parts.findIndex((p) => p.type === type)
        return at('day') < at('month')
    } catch {
        return false
    }
}
