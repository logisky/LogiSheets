import {readFileSync} from 'fs'
import {resolve} from 'path'
import {test, expect, type Page} from '@playwright/test'

/**
 * What the in-cell formula editor shows while typing: the signature hint for
 * a function whose args repeat in groups, one color per distinct reference,
 * and TRUE / FALSE marked as values.
 */

const gridCanvas = (page: Page) => page.locator('canvas.main-canvas').first()
const editor = (page: Page) =>
    page.locator('.logisheets-inline-cell-editor .cm-content')
const signature = (page: Page) => page.locator('.cm-signature-tooltip')
const completions = (page: Page) => page.locator('.cm-tooltip-autocomplete')

async function startTyping(page: Page, text: string, lang = 'en') {
    await page.goto(`/?lang=${lang}`)
    await expect(gridCanvas(page)).toBeVisible({timeout: 30_000})
    // The first click can land before the grid is ready to select.
    await expect(async () => {
        await gridCanvas(page).click({position: {x: 150, y: 120}})
        await expect(page.locator('.selector').first()).toBeVisible({
            timeout: 1_000,
        })
    }).toPass({timeout: 20_000})
    await page.keyboard.type(text, {delay: 30})
    await expect(editor(page)).toHaveText(text)
}

test.describe('formula editor display @webkit', () => {
    test('IFS hint numbers each test/value pair', async ({page}) => {
        await startTyping(page, '=IFS(A1,1,')
        await expect(signature(page).locator('div').first()).toHaveText(
            'IFS(logical_test1, value_if_true1, logical_test2, value_if_true2, ...)'
        )
    })

    test('the hint uses the UI language for argument names', async ({page}) => {
        const zh = JSON.parse(
            readFileSync(
                resolve(__dirname, '../resources/locale/zh-CN.json'),
                'utf8'
            )
        )
        const {logical_test: cond, value_if_true: value} = zh.functions.args
        await startTyping(page, '=IFS(A1,1,', 'zh-CN')
        await expect(signature(page).locator('div').first()).toHaveText(
            `IFS(${cond}1, ${value}1, ${cond}2, ${value}2, ...)`
        )
    })

    test('the hint hides no cell: it fades and clicks go through', async ({
        page,
    }) => {
        await startTyping(page, '=SUM(')
        await expect(signature(page)).toBeVisible()
        const shell = signature(page)
        await expect(shell).toHaveCSS('opacity', '1')
        const b = (await shell.boundingBox())!
        const mid = {x: b.x + b.width / 2, y: b.y + b.height / 2}
        // Over the grid, as it sits just above the edited cell.
        const g = (await gridCanvas(page).boundingBox())!
        expect(mid.y).toBeGreaterThan(g.y)

        await page.mouse.move(mid.x, mid.y, {steps: 3})
        await expect(shell).toHaveCSS('opacity', '0.15')
        await page.mouse.click(mid.x, mid.y)
        // The click reached the cell beneath and pointed at it.
        await expect(editor(page)).toHaveText(/^=SUM\([A-Z]+\d+$/)
        await page.mouse.move(g.x + 5, g.y + g.height - 5, {steps: 3})
        await expect(shell).toHaveCSS('opacity', '1')
    })

    test('picking a function adds () and steps inside', async ({page}) => {
        await startTyping(page, '=SUMPRO')
        await expect(completions(page)).toBeVisible()
        // CodeMirror ignores an accept within 75ms of the list opening.
        await page.waitForTimeout(150)
        await page.keyboard.press('Tab')
        await page.keyboard.type('A1')
        await expect(editor(page)).toHaveText('=SUMPRODUCT(A1)')
    })

    test('picking a function before an existing ( renames it only', async ({
        page,
    }) => {
        await startTyping(page, '=(A1)')
        // F2 makes the arrows move the caret instead of pointing.
        await page.keyboard.press('F2')
        await page.keyboard.press('ArrowLeft', {delay: 30})
        for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft')
        await page.keyboard.type('SUMPRO', {delay: 30})
        await expect(completions(page)).toBeVisible()
        // CodeMirror ignores an accept within 75ms of the list opening.
        await page.waitForTimeout(150)
        await page.keyboard.press('Tab')
        await page.keyboard.type('X')
        await expect(editor(page)).toHaveText('=SUMPRODUCTX(A1)')
    })

    test('a reference written twice gets one color', async ({page}) => {
        await startTyping(page, '=A1+B1*A1')
        const refs = editor(page).locator('.cm-formula-cellref')
        // Tokens arrive from the engine worker after the edit.
        await expect(refs).toHaveText(['A1', 'B1', 'A1'])
        const colors = await refs.evaluateAll((els) =>
            els.map((e) => getComputedStyle(e).backgroundColor)
        )
        expect(colors[0]).toBe(colors[2])
        expect(colors[0]).not.toBe(colors[1])
    })

    test('TRUE and FALSE are marked as values', async ({page}) => {
        // Any case, as the engine reads them; TRUEX is a name.
        await startTyping(page, '=IF(TRUE,false,TRUEX)')
        await expect(editor(page).locator('.cm-formula-bool')).toHaveText([
            'TRUE',
            'false',
        ])
    })
})
