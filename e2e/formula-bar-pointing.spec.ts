import {test, expect, type Page} from '@playwright/test'

/**
 * Pointing at cells while writing a formula in the formula bar, as in Excel:
 * a click on a cell writes its reference at the caret, a second click swaps
 * it, and the formula lands in the cell the edit began on. The bar used to
 * commit as soon as the click took focus away, and wrote into whatever cell
 * was selected by then.
 */

const gridCanvas = (page: Page) => page.locator('canvas.main-canvas').first()
/** What holds the grid's keyboard focus: a hidden textarea an IME can use. */
const gridKeys = (page: Page) => page.locator('.grid-key-sink').first()
const nameBox = (page: Page) => page.getByRole('combobox', {name: 'Name box'})
// The formula bar's editor sits next to the name box.
const bar = (page: Page) =>
    nameBox(page).locator('xpath=..').locator('.cm-content')

const FIRST = {x: 150, y: 120}
const SECOND = {x: 150, y: 170}
// Where the page is first clicked: away from FIRST, so the next click there
// is not read as a double-click (which opens the in-cell editor).
const START = {x: 300, y: 220}

async function open(page: Page) {
    await page.goto('/?lang=en')
    await expect(gridCanvas(page)).toBeVisible({timeout: 30_000})
    // The first click can land before the grid is ready to select.
    await expect(async () => {
        await gridCanvas(page).click({position: START})
        await expect(page.locator('.selector').first()).toBeVisible({
            timeout: 1_000,
        })
    }).toPass({timeout: 20_000})
}

/** The address a click at `pos` selects, read off the name box. */
async function cellAt(page: Page, pos: {x: number; y: number}) {
    await gridCanvas(page).click({position: pos})
    await expect(nameBox(page)).not.toHaveValue('')
    const ref = await nameBox(page).inputValue()
    // Move off it, so the test's next click there (sooner than a person
    // could manage) is not read as a double-click.
    await gridCanvas(page).click({position: START})
    return ref
}

/**
 * Is the document's selection still inside the bar's text? Focus moving to
 * the grid left it there, and the desktop app's WebKit could keep drawing the
 * caret from it.
 */
const selectionInBar = (page: Page) =>
    bar(page).evaluate((el) => {
        const n = el.ownerDocument.getSelection()?.anchorNode
        return !!n && el.contains(n)
    })

async function goTo(page: Page, ref: string) {
    await nameBox(page).fill(ref)
    await nameBox(page).press('Enter')
    await expect(nameBox(page)).toHaveValue(ref)
}

test.describe('formula bar @webkit', () => {
    test('clicking cells writes their references', async ({page}) => {
        await open(page)
        const first = await cellAt(page, FIRST)
        const second = await cellAt(page, SECOND)
        expect(['C3', second]).not.toContain(first)
        expect(second).not.toBe('C3')

        await goTo(page, 'C3')
        await bar(page).click()
        await page.keyboard.type('=')
        const selector = page.locator('.selector').first()
        const before = await selector.boundingBox()
        await gridCanvas(page).click({position: FIRST})
        await expect(bar(page)).toHaveText(`=${first}`)
        // A second click swaps the reference rather than adding one.
        await gridCanvas(page).click({position: SECOND})
        await expect(bar(page)).toHaveText(`=${second}`)
        // The selection stays on the edited cell, as in Excel.
        await expect(nameBox(page)).toHaveValue('C3')
        expect(await selector.boundingBox()).toEqual(before)
        // The keyboard is still in the bar.
        await page.keyboard.type('+1')
        await expect(bar(page)).toHaveText(`=${second}+1`)
        await page.keyboard.press('Enter')

        // One down from the edited cell, as Enter in the cell itself goes;
        // the edited cell holds the formula.
        await expect(nameBox(page)).toHaveValue('C4')
        await goTo(page, 'C3')
        await expect(bar(page)).toHaveText(`=${second} + 1`)
        await goTo(page, second)
        await expect(bar(page)).toHaveText('')
    })

    test('a pointed cell is highlighted, and Enter hands the keyboard back', async ({
        page,
    }) => {
        const highlights = page.locator('.logisheets-ref-highlight')
        await open(page)
        const first = await cellAt(page, FIRST)
        await goTo(page, 'C3')
        await bar(page).click()
        await page.keyboard.type('=')
        await gridCanvas(page).click({position: FIRST})
        await expect(bar(page)).toHaveText(`=${first}`)
        // The bar has no canvas; the view draws its references, as it does
        // for its own in-cell editor.
        await expect(highlights).toHaveCount(1)
        await page.keyboard.type('+C3')
        await expect(highlights).toHaveCount(2)
        await page.keyboard.press('Enter')
        await expect(highlights).toHaveCount(0)
        await expect(bar(page)).not.toBeFocused()
        await expect(gridKeys(page)).toBeFocused()
    })

    test('a formula begun in the cell carries on in the bar', async ({
        page,
    }) => {
        const inCell = page.locator('.logisheets-inline-cell-editor')
        await open(page)
        const first = await cellAt(page, FIRST)
        await goTo(page, 'C3')
        await gridCanvas(page).focus()
        await page.keyboard.type('=1+', {delay: 30})
        await expect(inCell).toBeVisible()
        // One edit, two views of it (Excel).
        await expect(bar(page)).toHaveText('=1+')
        await bar(page).click()
        // The bar took the edit over; the cell's editor used to stay open
        // behind it, and kept the grid from taking the keyboard back.
        await expect(inCell).toHaveCount(0)
        await page.keyboard.press('End')
        await gridCanvas(page).click({position: FIRST})
        await expect(bar(page)).toHaveText(`=1+${first}`)
        await page.keyboard.press('Enter')
        await expect(bar(page)).not.toBeFocused()
        await expect(gridKeys(page)).toBeFocused()
        await expect(nameBox(page)).toHaveValue('C4')
        await goTo(page, 'C3')
        await expect(bar(page)).toHaveText(`=1 + ${first}`)
    })

    test('a double-click while pointing still only points', async ({page}) => {
        const inCell = page.locator('.logisheets-inline-cell-editor')
        await open(page)
        const first = await cellAt(page, FIRST)
        await goTo(page, 'C3')
        await bar(page).click()
        await page.keyboard.type('=')
        // It used to open that cell's own editor: a second edit, which took
        // Enter, while the bar's kept the grid from taking the keyboard back.
        await gridCanvas(page).dblclick({position: FIRST})
        await expect(bar(page)).toHaveText(`=${first}`)
        await expect(inCell).toHaveCount(0)
        await page.keyboard.press('Enter')
        await expect(gridKeys(page)).toBeFocused()
        await expect(nameBox(page)).toHaveValue('C4')
        await goTo(page, 'C3')
        await expect(bar(page)).toHaveText(`=${first}`)
    })

    test('an invalid formula stays open with the error', async ({page}) => {
        await open(page)
        await goTo(page, 'C3')
        await bar(page).click()
        await page.keyboard.type('=1+')
        await page.keyboard.press('Enter')
        // It used to be dropped without a word.
        const dialog = page.getByRole('dialog')
        await expect(dialog).toBeVisible()
        await dialog.getByRole('button').click()
        await expect(dialog).toHaveCount(0)
        await expect(bar(page)).toBeFocused()
        await expect(bar(page)).toHaveText('=1+')
        await page.keyboard.type('2')
        await page.keyboard.press('Enter')
        await expect(nameBox(page)).toHaveValue('C4')
        await goTo(page, 'C3')
        await expect(bar(page)).toHaveText('=1 + 2')
    })

    test('Shift+Enter commits and steps up', async ({page}) => {
        await open(page)
        await goTo(page, 'C3')
        await bar(page).click()
        await page.keyboard.type('7')
        await page.keyboard.press('Shift+Enter')
        await expect(nameBox(page)).toHaveValue('C2')
        await goTo(page, 'C3')
        await expect(bar(page)).toHaveText('7')
    })

    test('Escape drops a formula built by pointing', async ({page}) => {
        await open(page)
        await goTo(page, 'C3')
        await bar(page).click()
        await page.keyboard.type('=')
        await gridCanvas(page).click({position: FIRST})
        await expect(bar(page)).not.toHaveText('=')
        await page.keyboard.press('Escape')
        await expect(nameBox(page)).toHaveValue('C3')
        await expect(bar(page)).toHaveText('')
    })

    for (const key of ['Enter', 'Escape']) {
        test(`${key} hands the keyboard back to the grid`, async ({page}) => {
            await open(page)
            await goTo(page, 'C3')
            for (const text of ['=1+2', 'abc']) {
                await bar(page).click()
                await page.keyboard.type(text)
                await page.keyboard.press(key)
                // No caret left in the bar: the grid has the keyboard.
                await expect(bar(page)).not.toBeFocused()
                await expect(gridKeys(page)).toBeFocused()
                expect(await selectionInBar(page)).toBe(false)
            }
        })
    }

    test('plain text still commits on blur, to the edited cell', async ({
        page,
    }) => {
        await open(page)
        const first = await cellAt(page, FIRST)
        await goTo(page, 'C3')
        await bar(page).click()
        await page.keyboard.type('hello')
        await gridCanvas(page).click({position: FIRST})
        await expect(nameBox(page)).toHaveValue(first)
        await expect(bar(page)).toHaveText('')
        await goTo(page, 'C3')
        await expect(bar(page)).toHaveText('hello')
    })
})
