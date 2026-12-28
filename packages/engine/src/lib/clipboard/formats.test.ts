import {describe, it, expect} from 'vitest'
import type {CellInfo, Style, Value} from 'logisheets-web'
import {readText, readFormatted, dateSerial} from './values'
import {parseTsv, toTsv} from './text'
import {pasteTiles} from './tiles'
import {decodeMsoFormat, parseHtmlTable} from './html-read'
import {encodeMsoFormat, toHtml, type CopiedCell} from './html-write'

const n = (value: number) => ({type: 'number', value})
const s = (value: string) => ({type: 'str', value})

describe('readText', () => {
    it.each([
        ['42', 42, undefined],
        ['-3.50', -3.5, undefined],
        ['1,234', 1234, '#,##0'],
        ['1,234,567.89', 1234567.89, '#,##0.00'],
        ['12.3%', 0.123, '0.0%'],
        ['¥1,200', 1200, '"¥"#,##0'],
        ['-$5.00', -5, '"$"#,##0.00'],
        ['(1,234)', -1234, '#,##0'],
        ['1.5E+10', 1.5e10, '0.0E+00'],
        [' 7 ', 7, undefined],
        ['2024-03-05', 45356, 'yyyy-mm-dd'],
        ['2024/3/5', 45356, 'yyyy/m/d'],
        ['2024年3月5日', 45356, 'yyyy"年"m"月"d"日"'],
        ['2024-03-05 12:00', 45356.5, 'yyyy-mm-dd hh:mm'],
        ['6:00', 0.25, 'h:mm'],
    ])('reads %j as %d', (text, value, numFmt) => {
        expect(readText(text)).toEqual({value: n(value), numFmt})
    })

    it.each([
        '007',
        '1234567890123456',
        '12,34',
        '3/5/2024',
        '2024-02-30',
        '1-2',
        'A1',
        '16:9',
        '=SUM(A1)',
        '(5',
        '-',
    ])('keeps %j as text', (text) => {
        expect(readText(text)).toEqual({value: s(text)})
    })

    it('reads booleans, errors and blanks', () => {
        expect(readText('true').value).toEqual({type: 'bool', value: true})
        expect(readText('#N/A').value).toEqual({type: 'error', value: '#N/A'})
        expect(readText(' ').value).toBe('empty')
    })
})

describe('dateSerial', () => {
    it('matches Excel on both sides of its false leap day', () => {
        expect(dateSerial(1900, 1, 1)).toBe(1)
        expect(dateSerial(1900, 2, 28)).toBe(59)
        expect(dateSerial(1900, 3, 1)).toBe(61)
    })
})

describe('readFormatted', () => {
    const value = (text: string, fmt: string, dayFirst = false) =>
        readFormatted(text, fmt, dayFirst).value
    it('reads dates in the order of their format', () => {
        expect(value('3/5/2024', 'm/d/yyyy')).toEqual(n(45356))
        expect(value('5/3/2024', 'd/m/yyyy')).toEqual(n(45356))
        expect(value('5-Mar-24', 'd-mmm-yy')).toEqual(n(45356))
        expect(value('Mar-24', 'mmm-yy')).toEqual(n(45352))
        expect(value('3/5/2024 6:30 PM', 'm/d/yyyy h:mm AM/PM')).toEqual(
            n(45356 + 18.5 / 24)
        )
        expect(value('Tuesday, March 5, 2024', 'dddd, mmmm d, yyyy')).toEqual(
            n(45356)
        )
    })
    it('lets the region settle the short date', () => {
        expect(value('5/3/2024', 'm/d/yyyy', true)).toEqual(n(45356))
        expect(value('2024/3/5', 'm/d/yyyy')).toEqual(n(45356))
    })
    it('undoes accounting, units and scaling', () => {
        const acc =
            '_("$"* #,##0.00_);_("$"* \\(#,##0.00\\);_("$"* "-"??_);_(@_)'
        expect(value(' $ 1,234.50 ', acc)).toEqual(n(1234.5))
        expect(value(' $ (1,234.50)', acc)).toEqual(n(-1234.5))
        expect(value(' $ -   ', acc)).toEqual(n(0))
        expect(value('3.5kg', '0.0"kg"')).toEqual(n(3.5))
        expect(value('1.2', '0.0,,')).toEqual(n(1200000))
    })
    it('keeps text-formatted cells text', () => {
        expect(value('007', '@')).toEqual(s('007'))
        expect(value('12', '@')).toEqual(s('12'))
    })
})

describe('tab-separated text', () => {
    it('round-trips breaks, tabs and quotes', () => {
        const rows = [
            ['a', 'b\nc', ''],
            ['"q"', '6" pipe', 'x\ty'],
        ]
        expect(parseTsv(toTsv(rows))).toEqual(rows)
    })
    it('reads what Excel writes', () => {
        expect(parseTsv('a\tb\r\n1\t2\r\n')).toEqual([
            ['a', 'b'],
            ['1', '2'],
        ])
        expect(parseTsv('a\t\n\t')).toEqual([
            ['a', ''],
            ['', ''],
        ])
        expect(parseTsv('one')).toEqual([['one']])
        expect(parseTsv('"open')).toEqual([['"open']])
    })
})

describe('number formats in CSS', () => {
    it('reads Excel escapes', () => {
        expect(decodeMsoFormat('"\\#\\,\\#\\#0\\.00"')).toBe('#,##0.00')
        expect(decodeMsoFormat('"\\0022¥\\0022\\#\\,\\#\\#0"')).toBe('"¥"#,##0')
        expect(decodeMsoFormat('Percent')).toBe('0.00%')
        expect(decodeMsoFormat('"\\@"')).toBe('@')
    })
    it.each([
        '#,##0.00',
        '"¥"#,##0;[Red]-"¥"#,##0',
        'yyyy"年"m"月"d"日"',
        '0.0\\%',
        '_(* #,##0_);_(* \\(#,##0\\)',
    ])('round-trips %j', (fmt) => {
        expect(decodeMsoFormat(`"${encodeMsoFormat(fmt)}"`)).toBe(fmt)
    })
})

/** The shape desktop Excel puts on the clipboard, shortened. */
const EXCEL = `<html xmlns:v="urn:schemas-microsoft-com:vml"
xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns="http://www.w3.org/TR/REC-html40">
<head><meta http-equiv=Content-Type content="text/html; charset=utf-8">
<meta name=ProgId content=Excel.Sheet>
<style>
<!--table
	{mso-displayed-decimal-separator:"\\.";
	mso-displayed-thousand-separator:"\\,";}
tr
	{mso-height-source:auto;}
td
	{padding-top:1px;
	color:black;
	font-size:11.0pt;
	font-weight:400;
	font-family:Calibri, sans-serif;
	mso-number-format:General;
	text-align:general;
	vertical-align:bottom;
	border:none;
	white-space:nowrap;}
.xl65
	{mso-number-format:"\\#\\,\\#\\#0\\.00";}
.xl66
	{color:white;
	font-weight:700;
	text-align:center;
	border:.5pt solid windowtext;
	background:#4472C4;
	mso-pattern:black none;}
.xl67
	{mso-number-format:"\\@";}
.xl68
	{mso-number-format:"yyyy\\/m\\/d";
	border-top:1.0pt solid red;
	white-space:normal;}
-->
</style>
</head>
<body link="#0563C1">
<table border=0 cellpadding=0 cellspacing=0 width=192 style='border-collapse:
 collapse;width:144pt'>
<!--StartFragment-->
 <col width=64 span=3 style='width:48pt'>
 <tr height=20 style='height:15.0pt'>
  <td colspan=2 height=20 class=xl66 width=128 style='height:15.0pt;width:96pt'>Total
  sales</td>
  <td width=64>x &lt; y</td>
 </tr>
 <tr height=20>
  <td height=20 class=xl65 align=right>1,234.50</td>
  <td class=xl67>007</td>
  <td class=xl68 align=right>2024/3/5</td>
 </tr>
 <tr>
  <td></td>
  <td align=right>8</td>
  <td>a<br>
    b</td>
 </tr>
<!--EndFragment-->
</table></body></html>`

describe('parseHtmlTable', () => {
    it('reads a table copied from Excel', () => {
        const t = parseHtmlTable(EXCEL)!
        expect(t.fromSheet).toBe(true)
        expect(t.rows.map((r) => r.map((c) => c.value))).toEqual([
            [s('Total sales'), 'empty', s('x < y')],
            [n(1234.5), s('007'), n(45356)],
            ['empty', n(8), s('a\nb')],
        ])
        expect(t.merges).toEqual([
            {startRow: 0, startCol: 0, endRow: 0, endCol: 1},
        ])
        const head = t.rows[0][0].style
        expect(head).toMatchObject({
            bold: true,
            color: 'FFFFFF',
            background: '4472C4',
            horizontal: 'center',
            fontName: 'Calibri',
            fontSize: 11,
        })
        expect(head.borders?.left).toEqual({style: 'thin'})
        expect(t.rows[1][0].style.numFmt).toBe('#,##0.00')
        expect(t.rows[1][0].style.color).toBeUndefined()
        expect(t.rows[1][0].style.horizontal).toBe('right')
        const date = t.rows[1][2].style
        expect(date.numFmt).toBe('yyyy/m/d')
        expect(date.wrap).toBe(true)
        expect(date.borders).toEqual({
            top: {style: 'medium', color: 'FF0000'},
        })
        // `1,234.50` may stand for 1234.4999.
        expect(t.rounded).toBe(true)
    })

    it('prefers the full number to the displayed one', () => {
        const t = parseHtmlTable(
            '<table xmlns:x="urn:schemas-microsoft-com:office:excel"><tr>' +
                `<td x:num="1234.5678" style='mso-number-format:"0\\.0"'>1234.6</td>` +
                '<td x:str>12</td></tr></table>'
        )!
        expect(t.rows[0][0].value).toEqual(n(1234.5678))
        expect(t.rows[0][1].value).toEqual(s('12'))
        expect(t.rounded).toBe(false)
    })

    it('reads a table copied from Google Sheets', () => {
        const t = parseHtmlTable(
            '<meta charset="utf-8"><google-sheets-html-origin><style type="text/css"><!--td {border: 1px solid #cccccc;}br {mso-data-placement:same-cell;}--></style>' +
                '<table xmlns="http://www.w3.org/1999/xhtml" cellspacing="0" dir="ltr"><colgroup><col width="100"/></colgroup><tbody><tr style="height:21px;">' +
                '<td style="font-weight:bold;" data-sheets-value="{&quot;1&quot;:2,&quot;2&quot;:&quot;0012&quot;}">0012</td>' +
                '<td data-sheets-value="{&quot;1&quot;:3,&quot;3&quot;:0.12345}" data-sheets-numberformat="{&quot;1&quot;:3,&quot;2&quot;:&quot;0.00%&quot;}">12.35%</td>' +
                '</tr></tbody></table>'
        )!
        expect(t.rows[0][0].value).toEqual(s('0012'))
        expect(t.rows[0][0].style.bold).toBe(true)
        expect(t.rows[0][1].value).toEqual(n(0.12345))
        expect(t.rows[0][1].style.numFmt).toBe('0.00%')
        expect(t.rounded).toBe(false)
    })

    it('takes a web page for its content, not its colours', () => {
        const t = parseHtmlTable(
            '<p>intro</p><table><thead><tr style="color:#fff;background:#000"><th>Name<th>Qty</thead>' +
                '<tbody><tr><td><a href="x"><b>Ann</b></a>&nbsp;Lee<td rowspan=2>1,200' +
                '<tr><td><p>one</p><p>two</p></table><script>var a = "<td>9</td>"</script>'
        )!
        expect(t.fromSheet).toBe(false)
        expect(t.rows.map((r) => r.map((c) => c.value))).toEqual([
            [s('Name'), s('Qty')],
            [s('Ann Lee'), n(1200)],
            [s('one\ntwo'), 'empty'],
        ])
        expect(t.rows[0][0].style).toEqual({bold: true})
        expect(t.merges).toEqual([
            {startRow: 1, startCol: 1, endRow: 2, endCol: 1},
        ])
    })

    it('has nothing to say about HTML without a table', () => {
        expect(parseHtmlTable('<p>1</p>')).toBeNull()
    })
})

const STYLE: Style = {
    font: {
        bold: false,
        italic: false,
        strike: false,
        outline: false,
        shadow: false,
        condense: false,
        extend: false,
    },
    fill: {type: 'patternFill', value: {patternType: 'none'}},
    border: {outline: false},
    formatter: 'General',
}

function cell(value: Value, text: string, style: Partial<Style> = {}) {
    const info: CellInfo = {
        value,
        formula: '',
        style: {...STYLE, ...style},
        isHyperlink: false,
    }
    return {info, text} as CopiedCell
}

describe('toHtml', () => {
    it('is read back as it was written', () => {
        const html = toHtml(
            [
                [
                    cell(s('A & <b>') as Value, 'A & <b>', {
                        font: {
                            ...STYLE.font,
                            bold: true,
                            underline: {val: 'double'},
                            color: {red: 255, green: 0, blue: 0},
                            sz: 12,
                            name: {val: '微软雅黑'},
                        },
                        fill: {
                            type: 'patternFill',
                            value: {
                                patternType: 'solid',
                                fgColor: {red: 1, green: 2, blue: 3},
                            },
                        },
                        alignment: {horizontal: 'center', wrapText: true},
                        border: {
                            outline: false,
                            left: {style: 'thick'},
                            top: {style: 'mediumDashDot'},
                            bottom: {
                                style: 'hair',
                                color: {red: 0, green: 0, blue: 255},
                            },
                        },
                    }),
                    cell('empty', ''),
                ],
                [
                    cell(n(1234.5678) as Value, '1,234.57', {
                        formatter: '"¥"#,##0.00',
                    }),
                    cell(s('=1+1') as Value, '=1+1'),
                ],
                [
                    cell(s('001') as Value, '001'),
                    cell(
                        s('two  spaces\nand a break') as Value,
                        'two  spaces\nand a break'
                    ),
                ],
            ],
            [{startRow: 0, startCol: 0, endRow: 0, endCol: 1}],
            'id-1'
        )
        const t = parseHtmlTable(html)!
        expect(t.rows.map((r) => r.map((c) => c.value))).toEqual([
            [s('A & <b>'), 'empty'],
            [n(1234.5678), s('=1+1')],
            [s('001'), s('two  spaces\nand a break')],
        ])
        expect(t.merges).toHaveLength(1)
        expect(t.rounded).toBe(false)
        expect(t.rows[0][0].style).toEqual({
            bold: true,
            underline: 'double',
            color: 'FF0000',
            background: '010203',
            fontSize: 12,
            fontName: '微软雅黑',
            horizontal: 'center',
            wrap: true,
            borders: {
                left: {style: 'thick'},
                top: {style: 'mediumDashDot'},
                bottom: {style: 'hair', color: '0000FF'},
            },
        })
        expect(t.rows[1][0].style.numFmt).toBe('"¥"#,##0.00')
        // Excel would run it otherwise.
        expect(t.rows[1][1].style.numFmt).toBe('@')
    })
})

describe('pasteTiles', () => {
    const at = (rows: number, cols: number, h: number, w: number) => {
        const {rect, tiles} = pasteTiles(
            {startRow: 2, startCol: 1, rows, cols},
            h,
            w
        )
        return [tiles.length, rect.endRow - 1, rect.endCol]
    }
    it.each([
        ['one cell takes the copy', [1, 1, 3, 2], [1, 3, 2]],
        ['one cell fills a range', [3, 2, 1, 1], [6, 3, 2]],
        ['a multiple is tiled', [4, 6, 2, 3], [4, 4, 6]],
        ['a row fills down', [5, 1, 1, 3], [5, 5, 3]],
        ['another shape is pasted once', [5, 2, 2, 2], [1, 2, 2]],
        ['a smaller selection too', [1, 2, 3, 3], [1, 3, 3]],
    ])('%s', (_, args, want) => {
        const [rows, cols, h, w] = args
        expect(at(rows, cols, h, w)).toEqual(want)
    })
})
