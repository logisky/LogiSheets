import type {SheetCoordinate} from 'logisheets-web'
import type {CellRect} from './index'

/**
 * Where a paste lands. One cell selected takes the whole copy; a selection
 * that is a whole number of copies each way is filled with them, so one cell
 * fills any selection; any other shape is pasted once at its corner.
 */
export function pasteTiles(
    selection: {startRow: number; startCol: number; rows: number; cols: number},
    height: number,
    width: number
): {rect: CellRect; tiles: SheetCoordinate[]} {
    const {startRow, startCol, rows, cols} = selection
    const fits =
        (rows === 1 || rows % height === 0) &&
        (cols === 1 || cols % width === 0)
    const down = fits ? Math.max(1, rows / height) : 1
    const across = fits ? Math.max(1, cols / width) : 1
    const tiles: SheetCoordinate[] = []
    for (let r = 0; r < Math.floor(down); r++)
        for (let c = 0; c < Math.floor(across); c++)
            tiles.push({row: startRow + r * height, col: startCol + c * width})
    return {
        tiles,
        rect: {
            startRow,
            startCol,
            endRow: startRow + Math.floor(down) * height - 1,
            endCol: startCol + Math.floor(across) * width - 1,
        },
    }
}
