/**
 * Split cell text into its manual lines. Excel stores a line break typed
 * with Alt+Enter as `\n`, but text pasted or imported from Windows sources
 * often carries `\r\n` (or a bare `\r`). Splitting on `\n` alone leaves a
 * trailing `\r` that canvas measures as a few pixels of width, enough to
 * push a line that just fits onto a blank extra line when wrapping.
 */
export function splitLines(text: string): string[] {
    return text.split(/\r\n|\r|\n/)
}

/**
 * Break `text` into lines that each fit `maxWidth`, honoring manual line
 * breaks. Wraps on spaces where possible; a single word wider than the box
 * is broken by characters (so CJK, which has no spaces, wraps per
 * character).
 *
 * Spaces at a wrap point hang, as in Excel: they neither count toward a
 * line's width nor start the next line. Trailing spaces in a cell (common in
 * imported data) used to wrap onto a blank extra line, which pushed
 * vertically centred text off-centre and out of the cell.
 */
export function wrapText(
    text: string,
    maxWidth: number,
    measure: (s: string) => number
): string[] {
    const lines: string[] = []
    for (const paragraph of splitLines(text)) {
        // Each token is a word with the spaces that precede it. Spaces
        // after the last word are dropped: they would only hang.
        const tokens = paragraph.match(/ *[^ ]+/g)
        if (!tokens) {
            lines.push('')
            continue
        }
        let line = ''
        // Place a word into the (empty) current line, breaking it by
        // characters if it alone is wider than the box.
        const placeFresh = (word: string) => {
            if (measure(word) <= maxWidth) {
                line = word
                return
            }
            let chunk = ''
            for (const ch of word) {
                if (chunk !== '' && measure(chunk + ch) > maxWidth) {
                    lines.push(chunk)
                    chunk = ''
                }
                chunk += ch
            }
            line = chunk
        }
        tokens.forEach((token, i) => {
            if (line === '') {
                // Leading spaces of a paragraph are content; after a wrap
                // they are the hanging separator.
                placeFresh(i === 0 ? token : token.trimStart())
                return
            }
            const candidate = line + token
            if (measure(candidate) <= maxWidth) {
                line = candidate
                return
            }
            lines.push(line)
            line = ''
            placeFresh(token.trimStart())
        })
        lines.push(line)
    }
    return lines
}
