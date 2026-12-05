import {test, expect, type Page} from '@playwright/test'

/**
 * What the arrow keys do in the in-cell editor, after Excel's modes. An edit
 * begun by typing is in Enter mode: at a spot where a reference can go the
 * arrows point at cells, anywhere else they commit and move. F2, a
 * double-click or a click into the text is Edit mode: arrows move the caret.
 * F2 switches between the two. The arrows used to guess per key press, from
 * highlight tokens that arrive late, so the same key did different things.
 */

const gridCanvas = (page: Page) => page.locator('canvas.main-canvas').first()
/** What holds the grid's keyboard focus: a hidden textarea an IME can use. */
const gridKeys = (page: Page) => page.locator('.grid-key-sink').first()
const inCellEditor = (page: Page) =>
    page.locator('.logisheets-inline-cell-editor')
const editorText = (page: Page) => inCellEditor(page).locator('.cm-content')
/** Carries the editor's `data-edit-mode`. */
const editor = (page: Page) => inCellEditor(page).locator('.formula-editor')
const nameBox = (page: Page) => page.getByRole('combobox', {name: 'Name box'})

async function open(page: Page) {
    await page.goto('/?lang=en')
    await expect(gridCanvas(page)).toBeVisible({timeout: 30_000})
    // The first click can land before the grid is ready to select.
    await expect(async () => {
        await gridCanvas(page).click({position: {x: 150, y: 120}})
        await expect(page.locator('.selector').first()).toBeVisible({
            timeout: 1_000,
        })
    }).toPass({timeout: 20_000})
}

async function goTo(page: Page, ref: string) {
    await nameBox(page).fill(ref)
    await nameBox(page).press('Enter')
    await expect(nameBox(page)).toHaveValue(ref)
    // The grid takes the keyboard back once the selection lands.
    await gridCanvas(page).focus()
}

async function type(page: Page, text: string) {
    await page.keyboard.type(text, {delay: 30})
}

test.describe('arrow keys while editing a cell @webkit', () => {
    test('typing a formula: arrows point at cells', async ({page}) => {
        await open(page)
        await goTo(page, 'C3')
        await type(page, '=')
        await expect(editor(page)).toHaveAttribute('data-edit-mode', 'enter')
        await page.keyboard.press('ArrowRight')
        await expect(editorText(page)).toHaveText('=D3')
        // The next arrow moves the pointed reference on, not the caret.
        await page.keyboard.press('ArrowRight')
        await expect(editorText(page)).toHaveText('=E3')
        // The selection stays on the edited cell; only the reference
        // highlight moves. Removing the reference leaves nothing behind.
        await expect(nameBox(page)).toHaveValue('C3')
        await page.keyboard.press('Backspace')
        await page.keyboard.press('Backspace')
        await expect(editorText(page)).toHaveText('=')
        await expect(nameBox(page)).toHaveValue('C3')
        await page.keyboard.press('ArrowRight')
        await page.keyboard.press('ArrowRight')
        await expect(editorText(page)).toHaveText('=E3')
        await type(page, '+')
        await page.keyboard.press('ArrowDown')
        await expect(editorText(page)).toHaveText('=E3+C4')
    })

    test('clicking a cell while pointing leaves the selection put', async ({
        page,
    }) => {
        await open(page)
        await goTo(page, 'C3')
        const selector = page.locator('.selector').first()
        const before = await selector.boundingBox()
        await type(page, '=')
        // Well away from C3, so it is another cell and not a double-click.
        await gridCanvas(page).click({position: {x: 400, y: 260}})
        await expect(editorText(page)).toHaveText(/^=[A-Z]+\d+$/)
        await expect(editorText(page)).not.toHaveText('=C3')
        // Only the reference highlight marks the clicked cell.
        await expect(nameBox(page)).toHaveValue('C3')
        expect(await selector.boundingBox()).toEqual(before)
        await page.keyboard.press('Backspace')
        await page.keyboard.press('Backspace')
        await page.keyboard.press('Backspace')
        await page.keyboard.press('Escape')
        await expect(inCellEditor(page)).toHaveCount(0)
        await expect(nameBox(page)).toHaveValue('C3')
        expect(await selector.boundingBox()).toEqual(before)
    })

    test('a double-click while pointing still only points', async ({page}) => {
        await open(page)
        await goTo(page, 'C3')
        await type(page, '=')
        await gridCanvas(page).dblclick({position: {x: 400, y: 260}})
        await expect(editorText(page)).toHaveText(/^=[A-Z]+\d+$/)
        // Still the one editor, on C3: the double-click did not open the
        // clicked cell for editing.
        await expect(inCellEditor(page)).toHaveCount(1)
        await expect(nameBox(page)).toHaveValue('C3')
        await page.keyboard.press('Enter')
        await expect(inCellEditor(page)).toHaveCount(0)
        await expect(gridKeys(page)).toBeFocused()
        await expect(nameBox(page)).toHaveValue('C4')
    })

    test('typing: an arrow away from a reference slot commits and moves', async ({
        page,
    }) => {
        await open(page)
        await goTo(page, 'C3')
        await type(page, '=1+2')
        await page.keyboard.press('ArrowRight')
        await expect(inCellEditor(page)).toHaveCount(0)
        await expect(nameBox(page)).toHaveValue('D3')

        await type(page, 'abc')
        await page.keyboard.press('ArrowDown')
        await expect(inCellEditor(page)).toHaveCount(0)
        await expect(nameBox(page)).toHaveValue('D4')

        await page.keyboard.press('ArrowUp')
        await page.keyboard.press('ArrowLeft')
        await expect(nameBox(page)).toHaveValue('C3')
        await page.keyboard.press('F2')
        await expect(editorText(page)).toHaveText('=1 + 2')
    })

    test('F2 on a formula: arrows only move the caret', async ({page}) => {
        await open(page)
        await goTo(page, 'C3')
        await type(page, '=A1+B1')
        await page.keyboard.press('Enter')
        await expect(inCellEditor(page)).toHaveCount(0)
        await goTo(page, 'C3')

        await page.keyboard.press('F2')
        await expect(editor(page)).toHaveAttribute('data-edit-mode', 'edit')
        // Stored formulas come back spaced.
        await expect(editorText(page)).toHaveText('=A1 + B1')
        // The caret starts right after B1; pointing used to rewrite it.
        await page.keyboard.press('ArrowLeft')
        await page.keyboard.press('ArrowLeft')
        await type(page, '9')
        await expect(editorText(page)).toHaveText('=A1 + 9B1')
        await page.keyboard.press('ArrowRight')
        await expect(inCellEditor(page)).toBeVisible()
    })

    test('F2 switches between the modes', async ({page}) => {
        await open(page)
        await goTo(page, 'C3')
        await type(page, '=A1+')
        await page.keyboard.press('F2')
        await expect(editor(page)).toHaveAttribute('data-edit-mode', 'edit')
        await page.keyboard.press('ArrowLeft')
        await page.keyboard.press('ArrowRight')
        await expect(editorText(page)).toHaveText('=A1+')

        await page.keyboard.press('F2')
        await expect(editor(page)).toHaveAttribute('data-edit-mode', 'enter')
        await page.keyboard.press('ArrowDown')
        await expect(editorText(page)).toHaveText('=A1+C4')
    })

    test('one Escape cancels', async ({page}) => {
        await open(page)
        await goTo(page, 'C3')
        // A word with nothing to complete used to leave a hidden completion
        // that ate the first Escape.
        await type(page, 'abc')
        await page.keyboard.press('Escape')
        await expect(inCellEditor(page)).toHaveCount(0)
        await expect(gridKeys(page)).toBeFocused()
        // With a list on screen, the first Escape closes it.
        await type(page, '=SU')
        await expect(page.locator('.cm-tooltip-autocomplete')).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(page.locator('.cm-tooltip-autocomplete')).toHaveCount(0)
        await expect(inCellEditor(page)).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(inCellEditor(page)).toHaveCount(0)
    })

    test('clicking into the text switches to Edit mode', async ({page}) => {
        await open(page)
        await goTo(page, 'C3')
        await type(page, '=A1+')
        await editorText(page).click()
        await expect(editor(page)).toHaveAttribute('data-edit-mode', 'edit')
        await page.keyboard.press('End')
        await page.keyboard.press('ArrowLeft')
        await expect(editorText(page)).toHaveText('=A1+')
        await expect(inCellEditor(page)).toBeVisible()
    })
})
