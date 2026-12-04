import {test, expect, type Page} from '@playwright/test'

/**
 * Drag-selecting next to the grid's edges. The top and left strips scroll a
 * drag that reaches them, and used to do only that: at the top of the sheet
 * they hold row 1 and column A, which a drag then could not select.
 */

const gridCanvas = (page: Page) => page.locator('canvas.main-canvas').first()
const nameBox = (page: Page) => page.getByRole('combobox', {name: 'Name box'})
const selector = (page: Page) => page.locator('.selector').first()

async function open(page: Page) {
    await page.goto('/?lang=en')
    await expect(gridCanvas(page)).toBeVisible({timeout: 30_000})
    // The first click can land before the grid is ready to select.
    await expect(async () => {
        await gridCanvas(page).click({position: {x: 300, y: 220}})
        await expect(selector(page)).toBeVisible({timeout: 1_000})
    }).toPass({timeout: 20_000})
}

/** Drag from one canvas point to another, in steps, as a hand would. */
async function drag(
    page: Page,
    from: {x: number; y: number},
    to: {x: number; y: number}
) {
    const box = (await gridCanvas(page).boundingBox())!
    await page.mouse.move(box.x + from.x, box.y + from.y)
    await page.mouse.down()
    await page.mouse.move(box.x + to.x, box.y + to.y, {steps: 10})
    await page.mouse.up()
}

test.describe('drag selection at the edges @webkit', () => {
    test('a drag along row 1 selects across it', async ({page}) => {
        await open(page)
        await gridCanvas(page).click({position: {x: 100, y: 8}})
        await expect(nameBox(page)).toHaveValue(/^[A-Z]+1$/)
        const one = (await selector(page).boundingBox())!
        // Off it, so the drag's press there is not read as a double-click.
        await gridCanvas(page).click({position: {x: 300, y: 220}})

        await drag(page, {x: 100, y: 8}, {x: 400, y: 8})
        await expect
            .poll(async () => (await selector(page).boundingBox())!.width)
            .toBeGreaterThan(one.width * 2)
        const range = (await selector(page).boundingBox())!
        expect(range.height).toBeCloseTo(one.height, 0)
        expect(range.y).toBeCloseTo(one.y, 0)
    })

    test('a drag down column A selects down it', async ({page}) => {
        await open(page)
        await gridCanvas(page).click({position: {x: 8, y: 60}})
        await expect(nameBox(page)).toHaveValue(/^A\d+$/)
        const one = (await selector(page).boundingBox())!
        // Off it, so the drag's press there is not read as a double-click.
        await gridCanvas(page).click({position: {x: 300, y: 220}})

        await drag(page, {x: 8, y: 60}, {x: 8, y: 220})
        await expect
            .poll(async () => (await selector(page).boundingBox())!.height)
            .toBeGreaterThan(one.height * 2)
        const range = (await selector(page).boundingBox())!
        expect(range.width).toBeCloseTo(one.width, 0)
        expect(range.x).toBeCloseTo(one.x, 0)
    })
})
