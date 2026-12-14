import {test, expect, type Page} from '@playwright/test'
import {readFile, writeFile} from 'node:fs/promises'
import {strFromU8, strToU8, unzipSync, zipSync} from 'fflate'
import {openToolbarTab} from './toolbar'

/**
 * The history panel: the workbook's steps on a timeline, any of which can be
 * viewed read-only; temp mode as its last, uncommitted section, committed as
 * one step or step by step; and ⌘⇧⌥H (Ctrl+Shift+Alt+H) to open and close it,
 * with ↑/↓ to walk the versions once it has the keyboard; and any version
 * saved as a file of its own.
 */

const gridCanvas = (page: Page) => page.locator('canvas.main-canvas').first()
const selector = (page: Page) => page.locator('.selector').first()
const inCellEditor = (page: Page) =>
    page.locator('.logisheets-inline-cell-editor')
const nameBox = (page: Page) => page.getByRole('combobox', {name: 'Name box'})

const panel = (page: Page) => page.getByTestId('temp-review-panel')
/** The committed steps, oldest first — not the pending ones below them. */
const rows = (page: Page) =>
    page.getByTestId('history-steps').getByTestId('temp-step')
const pendingRows = (page: Page) =>
    page.getByTestId('temp-mode-steps').getByTestId('temp-step')
const dotOf = (row: ReturnType<typeof rows>) => row.getByTestId('history-view')

async function open(page: Page) {
    await page.goto('/?lang=en')
    await expect(gridCanvas(page)).toBeVisible({timeout: 30_000})
    // The first click can land before the grid is ready to select.
    await expect(async () => {
        await gridCanvas(page).click({position: {x: 150, y: 120}})
        await expect(selector(page)).toBeVisible({timeout: 1_000})
    }).toPass({timeout: 20_000})
}

/** Select `ref` through the name box. */
async function goTo(page: Page, ref: string) {
    await nameBox(page).fill(ref)
    await nameBox(page).press('Enter')
    await expect(nameBox(page)).toHaveValue(ref)
}

/** Type `text` into the selected cell and commit it, moving down. */
async function enter(page: Page, text: string) {
    const at = await nameBox(page).inputValue()
    await page.keyboard.type(text)
    await expect(inCellEditor(page)).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(inCellEditor(page)).toHaveCount(0)
    // The move down lands asynchronously; a key pressed before it would be
    // undone by it.
    await expect(nameBox(page)).not.toHaveValue(at)
}

/** A1:A3 = 1, 2, 3, one step each. */
async function fillThree(page: Page) {
    await goTo(page, 'A1')
    for (const v of ['1', '2', '3']) await enter(page, v)
}

/**
 * ⌘ or Ctrl, decided as the app decides it. Not Playwright's ControlOrMeta,
 * which goes by the host: a Mac running the Chromium project, whose user
 * agent says Windows, would press ⌘.
 */
async function primaryKey(page: Page) {
    const apple = await page.evaluate(() => {
        const p =
            (navigator as {userAgentData?: {platform?: string}}).userAgentData
                ?.platform ?? navigator.platform
        return /mac|iphone|ipad|ipod/i.test(p)
    })
    return apple ? 'Meta' : 'Control'
}

async function openPanel(page: Page) {
    await openToolbarTab(page, 'Home')
    await page.getByTestId('toolbar-history').click()
    await expect(panel(page)).toBeVisible()
}

/** What F2 shows for `ref`: its formula or text. */
async function contentOf(page: Page, ref: string) {
    await goTo(page, ref)
    await gridCanvas(page).focus()
    await page.keyboard.press('F2')
    await expect(inCellEditor(page)).toBeVisible()
    const text = await inCellEditor(page).locator('.cm-content').innerText()
    await page.keyboard.press('Escape')
    await expect(inCellEditor(page)).toHaveCount(0)
    return text.trim()
}

/** Open a saved .xlsx in place of the workbook. */
async function reopen(page: Page, path: string) {
    await page.locator('input[type="file"]:not([accept])').setInputFiles(path)
    await page.getByRole('button', {name: 'Replace'}).click()
}

async function dotStates(page: Page) {
    return rows(page)
        .getByTestId('history-view')
        .evaluateAll((els) => els.map((e) => e.getAttribute('data-state')))
}

test.describe('history panel @webkit', () => {
    test('the timeline marks the version on show; its dot returns to the latest', async ({
        page,
    }) => {
        await open(page)
        await fillThree(page)
        await openPanel(page)
        await expect(rows(page)).toHaveCount(3)
        // At the latest version the last step is the one on show.
        await expect
            .poll(() => dotStates(page))
            .toEqual(['past', 'past', 'current'])

        await dotOf(rows(page).nth(0)).click()
        await expect(page.getByTestId('history-view-bar')).toBeVisible()
        await expect
            .poll(() => dotStates(page))
            .toEqual(['current', 'future', 'future'])
        // The version on show is the grid's: A2 and A3 are not made yet.
        await expect(rows(page).nth(0)).toHaveAttribute('aria-selected', 'true')

        // The start is a version too.
        await dotOf(page.getByTestId('history-start')).click()
        await expect
            .poll(() => dotStates(page))
            .toEqual(['future', 'future', 'future'])
        await expect(dotOf(page.getByTestId('history-start'))).toHaveAttribute(
            'data-state',
            'current'
        )

        // The current dot, clicked again, goes back to the latest.
        await dotOf(page.getByTestId('history-start')).click()
        await expect(page.getByTestId('history-view-bar')).toHaveCount(0)
        await expect
            .poll(() => dotStates(page))
            .toEqual(['past', 'past', 'current'])
    })

    test('a step after the version on show cannot be selected', async ({
        page,
    }) => {
        await open(page)
        await fillThree(page)
        await openPanel(page)
        await dotOf(rows(page).nth(0)).click()
        await expect(page.getByTestId('history-view-bar')).toBeVisible()

        await expect(rows(page).nth(0)).toHaveAttribute(
            'aria-disabled',
            'false'
        )
        await expect(rows(page).nth(2)).toHaveAttribute('aria-disabled', 'true')

        await goTo(page, 'D5')
        // A3 is not there in the version on show: nothing to select.
        await rows(page).nth(2).click()
        await expect(nameBox(page)).toHaveValue('D5')
        // A1 is.
        await rows(page).nth(0).click()
        await expect(nameBox(page)).toHaveValue('A1')

        // An undone step is not there either.
        await dotOf(rows(page).nth(0)).click() // back to the latest
        await expect(page.getByTestId('history-view-bar')).toHaveCount(0)
        await gridCanvas(page).focus()
        await page.keyboard.press(`${await primaryKey(page)}+z`)
        await expect(rows(page).nth(2)).toHaveAttribute('aria-disabled', 'true')
        await expect(rows(page).nth(1)).toHaveAttribute(
            'aria-disabled',
            'false'
        )
    })

    for (const mode of ['merge', 'separate'] as const) {
        test(`committing temp mode, ${mode === 'merge' ? 'merged into one step' : 'step by step'}`, async ({
            page,
        }) => {
            await open(page)
            await openToolbarTab(page, 'Advanced')
            await page.getByRole('button', {name: 'Temp mode'}).click()
            await expect(page.getByTestId('temp-mode-bar')).toBeVisible()
            await fillThree(page)
            await openPanel(page)
            await expect(pendingRows(page)).toHaveCount(3)

            await page.getByTestId('history-commit').click()
            const dialog = page.getByTestId('history-commit-dialog')
            await expect(dialog).toBeVisible()
            // Merging is the default, and only it takes a name.
            await expect(
                dialog.getByRole('radio', {name: /Merge into one step/})
            ).toBeChecked()
            await expect(
                dialog.getByTestId('history-commit-name')
            ).toBeVisible()
            if (mode === 'separate') {
                await dialog.getByTestId('history-commit-separate').click()
                await expect(
                    dialog.getByTestId('history-commit-name')
                ).toHaveCount(0)
            } else {
                await dialog.getByTestId('history-commit-name').fill('Fill A')
            }
            await dialog.getByTestId('history-commit-confirm').click()
            await expect(dialog).toHaveCount(0)
            await expect(page.getByTestId('temp-mode-bar')).toHaveCount(0)

            if (mode === 'merge') {
                await expect(rows(page)).toHaveCount(1)
                await expect(rows(page).nth(0)).toContainText('Fill A')
                await expect(
                    rows(page).nth(0).getByTestId('history-expand')
                ).toBeVisible()
            } else {
                await expect(rows(page)).toHaveCount(3)
                await expect(page.getByTestId('history-expand')).toHaveCount(0)
            }

            // One undo: the whole batch, or only its last step.
            await gridCanvas(page).focus()
            await page.keyboard.press(`${await primaryKey(page)}+z`)
            const undone = mode === 'merge' ? 0 : 2
            await expect(rows(page).nth(undone)).toContainText('Undone')
            await expect.poll(() => contentOf(page, 'A3')).toBe('')
            await expect
                .poll(() => contentOf(page, 'A2'))
                .toBe(mode === 'merge' ? '' : '2')
        })
    }

    test('a single pending step is committed without a choice', async ({
        page,
    }) => {
        await open(page)
        await openToolbarTab(page, 'Advanced')
        await page.getByRole('button', {name: 'Temp mode'}).click()
        await goTo(page, 'A1')
        await enter(page, '1')
        await openPanel(page)
        await page.getByTestId('history-commit').click()
        const dialog = page.getByTestId('history-commit-dialog')
        await expect(dialog).toBeVisible()
        await expect(dialog.getByRole('radio')).toHaveCount(0)
    })

    test('⌘⇧⌥H / Ctrl+Shift+Alt+H opens and closes the panel', async ({
        page,
    }) => {
        await open(page)
        const chord = `${await primaryKey(page)}+Shift+Alt+KeyH`
        await expect(panel(page)).toHaveCount(0)

        // From the grid.
        await gridCanvas(page).focus()
        await page.keyboard.press(chord)
        await expect(panel(page)).toBeVisible()
        await expect(page.getByTestId('toolbar-history')).toHaveAttribute(
            'class',
            /colorPrimary/
        )
        await page.keyboard.press(chord)
        await expect(panel(page)).toHaveCount(0)

        // From a text field.
        await nameBox(page).focus()
        await page.keyboard.press(chord)
        await expect(panel(page)).toBeVisible()

        // The toolbar button says which keys.
        await page.getByTestId('toolbar-history').hover()
        await expect(page.getByRole('tooltip')).toContainText(
            /⌘⇧⌥H|Ctrl\+Shift\+Alt\+H/
        )
    })

    test('the keyboard walks the versions', async ({page}) => {
        await open(page)
        await fillThree(page)
        const chord = `${await primaryKey(page)}+Shift+Alt+KeyH`
        const start = dotOf(page.getByTestId('history-start'))
        const viewBar = page.getByTestId('history-view-bar')

        // The chord hands the timeline the keyboard.
        await gridCanvas(page).focus()
        await page.keyboard.press(chord)
        await expect(page.getByTestId('history-steps')).toBeFocused()
        // The history is read in once the panel is open.
        await expect(rows(page)).toHaveCount(3)

        // Past the latest there is nothing to go to.
        await page.keyboard.press('ArrowDown')
        await expect(viewBar).toHaveCount(0)

        await page.keyboard.press('ArrowUp')
        await expect(viewBar).toBeVisible()
        await expect
            .poll(() => dotStates(page))
            .toEqual(['past', 'current', 'future'])
        // Showing a version did not take the keys off the timeline.
        await expect(page.getByTestId('history-steps')).toBeFocused()

        await page.keyboard.press('ArrowUp')
        await page.keyboard.press('ArrowUp')
        await expect(start).toHaveAttribute('data-state', 'current')
        // Before the start there is nothing either.
        await page.keyboard.press('ArrowUp')
        await expect(start).toHaveAttribute('data-state', 'current')

        await page.keyboard.press('ArrowDown')
        await expect
            .poll(() => dotStates(page))
            .toEqual(['current', 'future', 'future'])

        await page.keyboard.press('End')
        await expect(viewBar).toHaveCount(0)
        await expect
            .poll(() => dotStates(page))
            .toEqual(['past', 'past', 'current'])
        await page.keyboard.press('Home')
        await expect(start).toHaveAttribute('data-state', 'current')
        await page.keyboard.press('End')
        await expect(viewBar).toHaveCount(0)

        // Esc gives the keys back to the grid: arrows move the selection.
        await page.keyboard.press('Escape')
        await expect(panel(page)).toBeVisible()
        await page.keyboard.press('ArrowDown')
        await expect(nameBox(page)).toHaveValue('A5')

        // So does closing the panel with its chord while it has them.
        await page.keyboard.press(chord)
        await expect(panel(page)).toHaveCount(0)
        await page.keyboard.press(chord)
        await expect(page.getByTestId('history-steps')).toBeFocused()
        await page.keyboard.press(chord)
        await expect(panel(page)).toHaveCount(0)
        await page.keyboard.press('ArrowDown')
        await expect(nameBox(page)).toHaveValue('A6')
    })

    test('any version can be saved as a file of its own', async ({page}) => {
        await open(page)
        await fillThree(page)
        await openPanel(page)
        await expect(rows(page)).toHaveCount(3)

        // The row's own button: the version after the first step.
        await rows(page).nth(0).hover()
        const first = page.waitForEvent('download')
        await rows(page).nth(0).getByTestId('history-save-version').click()
        const v1 = await first
        expect(v1.suggestedFilename()).toBe('Untitled (version 1).xlsx')

        // The right-click menu: the version after the second.
        await rows(page).nth(1).click({button: 'right'})
        const second = page.waitForEvent('download')
        await page.getByTestId('history-menu-save').click()
        expect((await second).suggestedFilename()).toBe(
            'Untitled (version 2).xlsx'
        )

        // Saving shows nothing: the latest is still on show.
        await expect(page.getByTestId('history-view-bar')).toHaveCount(0)
        expect(await contentOf(page, 'A3')).toBe('3')

        // The file holds that version: A1 written, A2 and A3 not yet.
        await reopen(page, await v1.path())
        await expect(async () => {
            expect(await contentOf(page, 'A1')).toBe('1')
        }).toPass({timeout: 15_000})
        expect(await contentOf(page, 'A2')).toBe('')
        expect(await contentOf(page, 'A3')).toBe('')
    })

    test('Save writes the latest, not an earlier version on show', async ({
        page,
    }) => {
        await open(page)
        await fillThree(page)
        await openPanel(page)
        await dotOf(rows(page).nth(0)).click()
        await expect(page.getByTestId('history-view-bar')).toBeVisible()

        const saved = page.waitForEvent('download')
        await page.getByRole('button', {name: 'Save workbook'}).click()
        const file = await saved
        expect(file.suggestedFilename()).toBe('Untitled.xlsx')

        await reopen(page, await file.path())
        await expect(async () => {
            expect(await contentOf(page, 'A3')).toBe('3')
        }).toPass({timeout: 15_000})
    })

    test('a review saved with the file reopens as one', async ({page}) => {
        await open(page)
        await openToolbarTab(page, 'Advanced')
        await page.getByRole('button', {name: 'Temp mode'}).click()
        await fillThree(page)

        const saved = page.waitForEvent('download')
        await page.getByRole('button', {name: 'Save workbook'}).click()
        const file = await saved
        // Saved, not dropped: the file carries the steps for review.
        await expect(page.getByText(/saved for review/)).toBeVisible()

        await reopen(page, await file.path())
        await expect(page.getByTestId('temp-mode-bar')).toBeVisible()
        await expect(panel(page)).toBeVisible()
        await expect(pendingRows(page)).toHaveCount(3)
        await expect.poll(() => contentOf(page, 'A3')).toBe('3')

        // The cells under the review are the workbook before it.
        await panel(page).getByRole('button', {name: 'Discard'}).click()
        await expect(page.getByTestId('temp-mode-bar')).toHaveCount(0)
        await expect.poll(() => contentOf(page, 'A1')).toBe('')
    })

    test('a note on a step goes back with the file', async ({page}) => {
        await open(page)
        await openToolbarTab(page, 'Advanced')
        await page.getByRole('button', {name: 'Temp mode'}).click()
        await fillThree(page)
        await openPanel(page)
        await expect(pendingRows(page)).toHaveCount(3)

        // Right-click the second step and leave it a note.
        await pendingRows(page).nth(1).click({button: 'right'})
        await page.getByTestId('history-menu-note').click()
        const box = page.getByTestId('step-note-editor').getByRole('textbox')
        await expect(box).toBeFocused()
        // The arrows are the box's while typing, not the timeline's.
        await box.fill('Use 20 here')
        await box.press('ArrowUp')
        await box.press('Control+Enter')
        const note = pendingRows(page).nth(1).getByTestId('step-note')
        await expect(note).toContainText('Use 20 here')
        // A note is not an edit: the steps and cells stay as they were.
        await expect(pendingRows(page)).toHaveCount(3)
        await expect(
            pendingRows(page).nth(0).getByTestId('step-note')
        ).toHaveCount(0)

        const saved = page.waitForEvent('download')
        await page.getByRole('button', {name: 'Save workbook'}).click()
        const file = await saved
        await expect(page.getByText(/1 note was saved/)).toBeVisible()

        await reopen(page, await file.path())
        await expect(pendingRows(page)).toHaveCount(3)
        const back = pendingRows(page).nth(1).getByTestId('step-note')
        await expect(back).toContainText('Use 20 here')

        // Click it to edit; removing it leaves the row without one.
        await back.click()
        await page
            .getByTestId('step-note-editor')
            .getByRole('button', {name: 'Remove note'})
            .click()
        await expect(pendingRows(page).getByTestId('step-note')).toHaveCount(0)
    })

    test('one step can be dropped, unless a later one relies on it', async ({
        page,
    }) => {
        await open(page)
        await openToolbarTab(page, 'Advanced')
        await page.getByRole('button', {name: 'Temp mode'}).click()
        await fillThree(page)
        // Steps 4 and 5: a new sheet, and a value typed into it.
        await page.getByRole('button', {name: 'add sheet'}).click()
        await page.getByRole('tab', {name: /^Sheet2/}).click()
        await goTo(page, 'B2')
        await enter(page, 'x')
        await page.getByRole('tab', {name: /^Sheet1/}).click()
        await openPanel(page)
        await expect(pendingRows(page)).toHaveCount(5)

        // The value went into the sheet by position: without the sheet it
        // has nowhere to go, so the drop is refused and says which step.
        await pendingRows(page).nth(3).click({button: 'right'})
        await page.getByTestId('history-menu-drop').click()
        await expect(
            page.getByText(/Step 5 relies on step 4/)
        ).toBeVisible()
        await expect(pendingRows(page)).toHaveCount(5)

        // The second value relies on nothing: it goes, the rest stay.
        await pendingRows(page).nth(1).click({button: 'right'})
        await page.getByTestId('history-menu-drop').click()
        await expect(pendingRows(page)).toHaveCount(4)
        expect(await contentOf(page, 'A1')).toBe('1')
        expect(await contentOf(page, 'A2')).toBe('')
        expect(await contentOf(page, 'A3')).toBe('3')
    })

    test('a review that does not reopen in full says why', async ({
        page,
    }, info) => {
        await open(page)
        await openToolbarTab(page, 'Advanced')
        await page.getByRole('button', {name: 'Temp mode'}).click()
        await fillThree(page)
        const saved = page.waitForEvent('download')
        await page.getByRole('button', {name: 'Save workbook'}).click()
        const path = await (await saved).path()

        // Garble the second saved step, as a hand edit or a newer writer might.
        const entries = unzipSync(new Uint8Array(await readFile(path)))
        const part = Object.keys(entries).find((k) =>
            strFromU8(entries[k]).includes('<reviewStep')
        )!
        let n = 0
        entries[part] = strToU8(
            strFromU8(entries[part]).replace(
                /(<reviewStep\b[^>]*>)[\s\S]*?(<\/reviewStep>)/g,
                (all, open, close) =>
                    ++n === 2 ? `${open}not json${close}` : all
            )
        )
        const garbled = info.outputPath('garbled.xlsx')
        await writeFile(garbled, zipSync(entries))

        await reopen(page, garbled)
        await expect(page.getByText(/could be reopened.*step 2/)).toBeVisible()
        // The step before it is open for review all the same.
        await expect(pendingRows(page)).toHaveCount(1)
        await expect.poll(() => contentOf(page, 'A1')).toBe('1')
        await expect.poll(() => contentOf(page, 'A2')).toBe('')
    })
})
