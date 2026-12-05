import {test, expect, type Page} from '@playwright/test'

/**
 * Ctrl/⌘+Arrow jumps the selection to the next data boundary, and the view
 * must follow it there. Scrolled a few dozen rows down, a jump to the top
 * used to move the selection off screen and leave the view where it was.
 */

const gridCanvas = (page: Page) => page.locator('canvas.main-canvas').first()
const nameBox = (page: Page) => page.getByRole('combobox', {name: 'Name box'})
const selector = (page: Page) => page.locator('.selector').first()

/** The app's primary modifier, read the way the app reads the platform. */
async function primaryKey(page: Page): Promise<string> {
    const apple = await page.evaluate(() => {
        const p =
            (navigator as {userAgentData?: {platform?: string}}).userAgentData
                ?.platform ?? navigator.platform
        return /mac|iphone|ipad|ipod/i.test(p)
    })
    return apple ? 'Meta' : 'Control'
}

async function open(page: Page) {
    await page.goto('/?lang=en')
    await expect(gridCanvas(page)).toBeVisible({timeout: 30_000})
    // The first click can land before the grid is ready to select.
    await expect(async () => {
        await gridCanvas(page).click({position: {x: 300, y: 220}})
        await expect(selector(page)).toBeVisible({timeout: 1_000})
    }).toPass({timeout: 20_000})
}

async function goTo(page: Page, ref: string) {
    await nameBox(page).fill(ref)
    await nameBox(page).press('Enter')
    await expect(nameBox(page)).toHaveValue(ref)
}

/** The selector lies inside the canvas, i.e. the selected cell is on screen. */
async function expectSelectionOnScreen(page: Page) {
    const canvas = (await gridCanvas(page).boundingBox())!
    await expect
        .poll(async () => {
            const s = (await selector(page).boundingBox())!
            return (
                s.y >= canvas.y - 1 &&
                s.y + s.height <= canvas.y + canvas.height + 1 &&
                s.x >= canvas.x - 1 &&
                s.x + s.width <= canvas.x + canvas.width + 1
            )
        })
        .toBe(true)
}

/** Scroll the grid down by about `rows` default-height rows. */
async function scrollDown(page: Page, rows: number) {
    const box = (await gridCanvas(page).boundingBox())!
    await page.mouse.move(box.x + 300, box.y + 220)
    for (let i = 0; i < rows; i++) await page.mouse.wheel(0, 20)
}

test.describe('Ctrl/⌘+Arrow follows the jump @webkit', () => {
    test('a jump up from row 30-something scrolls back to the top', async ({
        page,
    }) => {
        await open(page)
        // Data at the top of the clicked column, then scroll away from it and
        // click the same column again (the scroll is vertical only).
        const col = (await nameBox(page).inputValue()).replace(/\d+$/, '')
        await goTo(page, `${col}1`)
        await page.keyboard.type('top')
        await page.keyboard.press('Enter')
        await expect(nameBox(page)).toHaveValue(`${col}2`)

        await scrollDown(page, 35)
        await gridCanvas(page).click({position: {x: 300, y: 220}})
        await expect(nameBox(page)).toHaveValue(new RegExp(`^${col}\\d+$`))
        const below = Number(
            (await nameBox(page).inputValue()).slice(col.length)
        )
        expect(below).toBeGreaterThan(25)

        await page.keyboard.press(`${await primaryKey(page)}+ArrowUp`)
        await expect(nameBox(page)).toHaveValue(`${col}1`)
        await expectSelectionOnScreen(page)
    })

    test('a jump down to data far below scrolls to it', async ({page}) => {
        await open(page)
        await goTo(page, 'C80')
        await page.keyboard.type('far')
        await page.keyboard.press('Enter')
        await expect(nameBox(page)).toHaveValue('C81')

        await goTo(page, 'C1')
        await page.keyboard.press(`${await primaryKey(page)}+ArrowDown`)
        await expect(nameBox(page)).toHaveValue('C80')
        await expectSelectionOnScreen(page)
    })
})
