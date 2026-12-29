/** Tab-separated text, the clipboard's plain form of a table. */

/** One row per line, a field quoted when it holds a tab, a break or a quote. */
export function toTsv(rows: readonly (readonly string[])[]): string {
    return rows
        .map((row) =>
            row
                .map((f) =>
                    /[\t\r\n]|^"/.test(f) ? `"${f.replace(/"/g, '""')}"` : f
                )
                .join('\t')
        )
        .join('\r\n')
}

/**
 * The inverse. A quote only opens a quoted field at the field's start, so
 * `6" pipe` is read as written, and a lone unclosed quote is ordinary text.
 */
export function parseTsv(text: string): string[][] {
    const rows: string[][] = []
    let row: string[] = []
    let i = 0
    const n = text.length
    while (i < n) {
        let field: string | undefined
        if (text[i] === '"') {
            const quoted = /"((?:[^"]|"")*)"(?=[\t\r\n]|$)/y
            quoted.lastIndex = i
            const m = quoted.exec(text)
            if (m) {
                field = m[1].replace(/""/g, '"')
                i += m[0].length
            }
        }
        if (field === undefined) {
            const start = i
            while (i < n && !'\t\r\n'.includes(text[i])) i++
            field = text.slice(start, i)
        }
        row.push(field)
        if (text[i] === '\t') {
            i++
            // A trailing tab leaves an empty last field.
            if (i >= n || text[i] === '\r' || text[i] === '\n') row.push('')
            else continue
        }
        if (text[i] === '\r') i++
        if (text[i] === '\n') i++
        rows.push(row)
        row = []
    }
    return rows
}
