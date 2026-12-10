import type {Value} from 'logisheets-web'

/** A cell value as plain text, for the hover card and the ghost text. */
export function valueToString(v: Value | undefined): string {
    if (v === undefined || v === 'empty') return ''
    switch (v.type) {
        case 'str':
            return v.value
        case 'number':
            return String(v.value)
        case 'bool':
            return v.value ? 'TRUE' : 'FALSE'
        case 'error':
            return v.value
        default:
            return ''
    }
}
