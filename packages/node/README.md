# logisheets

Node.js bindings for **LogiSheets** — a spreadsheet engine written in Rust and
compiled to WebAssembly. It reads, manipulates, and writes real `.xlsx` files
(formulas, styles, and structure preserved) with no browser required.

Same workbook API as [`logisheets-web`](https://www.npmjs.com/package/logisheets-web),
targeting Node. For a higher-level headless runtime that manages many workbooks
and adds RPC / crafts / file-watching, see
[`logisheets-runtime`](https://www.npmjs.com/package/logisheets-runtime).

> **This package targets Node.** For the browser, use
> [`logisheets-web`](https://www.npmjs.com/package/logisheets-web).

## Installation

```bash
npm install logisheets
```

## Usage

```ts
import {readFileSync, writeFileSync} from 'node:fs'
import {Workbook, isErrorMessage} from 'logisheets'

// Load a workbook from an .xlsx file on disk.
const wb = new Workbook()
const buf = readFileSync('book.xlsx')
const loaded = wb.load(new Uint8Array(buf), 'book.xlsx')
if (isErrorMessage(loaded)) throw new Error(loaded.msg)

// Read a cell.
const ws = wb.getWorksheet(0)
const cell = ws.getCellInfo(0, 0) // A1
if (!isErrorMessage(cell)) {
    console.log(cell.value, cell.formula)
}

// Edit via an (undoable) transaction.
wb.execTransaction({
    payloads: [
        {
            type: 'cellInput',
            value: {sheetIdx: 0, row: 0, col: 0, content: '=1+1'},
        },
    ],
    undoable: true,
    temp: false,
})

// Save back to .xlsx. The argument is the app's own data blob (block colours,
// craft state). A file meant to be opened in the LogiSheets app should carry
// at least its envelope; pass '' only if nothing will read it back.
const appData = JSON.stringify({version: 1, blockManager: '{}'})
const saved = wb.save(appData) // { data: Uint8Array }, or an ErrorMessage
writeFileSync('out.xlsx', saved.data)
```

`Workbook` also exposes blocks, comments, checkpoints, formula display units,
undo/redo, and more. `Worksheet` provides the read surface (cells, dimensions,
merged cells, charts, data validation, dependents, …).

## Documentation

Full guides and API reference: **[docs.logisheets.com](https://docs.logisheets.com/)**.

## License

MIT — part of the [LogiSheets](https://github.com/logisky/LogiSheets) project.
