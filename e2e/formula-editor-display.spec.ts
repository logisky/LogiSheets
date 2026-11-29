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
