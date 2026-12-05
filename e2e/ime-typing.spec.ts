import {test, expect, type Page} from '@playwright/test'

/**
 * Typing into a selected cell through an input method (Chinese pinyin and
 * the like). The grid used to take its keys on the canvas, where an IME
 * cannot compose: the first key of a syllable opened the editor as a plain
 * letter and only the keys after it reached the IME ("n你" for 你).
 *
 * Chromium only: the IME is driven through the DevTools protocol, which has
 * no WebKit counterpart.
 */

const gridCanvas = (page: Page) => page.locator('canvas.main-canvas').first()
const gridKeys = (page: Page) => page.locator('.grid-key-sink').first()
const selector = (page: Page) => page.locator('.selector').first()
const editor = (page: Page) =>
    page.locator('.logisheets-inline-cell-editor .cm-content')

async function open(page: Page) {
    await page.goto('/?lang=en')
    await expect(gridCanvas(page)).toBeVisible({timeout: 30_000})
    // The first click can land before the grid is ready to select.
    await expect(async () => {
        await gridCanvas(page).click({position: {x: 300, y: 220}})
        await expect(selector(page)).toBeVisible({timeout: 1_000})
    }).toPass({timeout: 20_000})
    await expect(gridKeys(page)).toBeFocused()
}

test.describe('typing through an IME', () => {
    test.skip(
        ({browserName}) => browserName !== 'chromium',
        'drives the IME over CDP'
    )

    test('the composed text opens the editor, with no stray letter', async ({
        page,
    }) => {
        await open(page)
        const cdp = await page.context().newCDPSession(page)

        // The key that starts a composition reaches the page as keyCode 229.
        await cdp.send('Input.dispatchKeyEvent', {
            type: 'rawKeyDown',
            key: 'Process',
            code: 'KeyN',
            windowsVirtualKeyCode: 229,
            nativeVirtualKeyCode: 229,
        })
        await cdp.send('Input.imeSetComposition', {
            text: 'ni',
            selectionStart: 2,
            selectionEnd: 2,
        })
        // While composing, the editor stays closed and the composition shows
        // over the cell.
        await expect(editor(page)).toHaveCount(0)
        await expect(gridKeys(page)).toHaveClass(/composing/)
        await expect(gridKeys(page)).toHaveValue('ni')

        await cdp.send('Input.insertText', {text: '你'})
        await expect(editor(page)).toHaveText('你')
        await expect(gridKeys(page)).not.toHaveClass(/composing/)

        // It carries on as an ordinary edit.
        await page.keyboard.type('好')
        await expect(editor(page)).toHaveText('你好')
    })

    test('plain typing still opens the editor with the key', async ({page}) => {
        await open(page)
        await page.keyboard.type('ab')
        await expect(editor(page)).toHaveText('ab')
    })
})
