import {EngineCanvas} from '@/components/engine-canvas'
import {useState, useEffect} from 'react'
import {observer} from 'mobx-react-lite'
import styles from './content.module.scss'
import {EditBarComponent} from './edit-bar'
import {SheetsTabComponent} from '@/components/sheets-tab'
import {Grid} from 'logisheets-engine'
import {SelectedData} from 'logisheets-engine'
import {useDiffLayer} from '@/components/diff-layer'
import {SpreadsheetView} from '@/components/spreadsheet-view'
import {ActiveViewBadge} from '@/components/spreadsheet-view/active-view-badge'
import {FormulaEditReminder} from '@/components/formula-edit-reminder'
import {
    TempModeBar,
    useTempModeControls,
    useTempSteps,
} from '@/components/temp-mode'
import {globalStore, POPOUT_VIEW_ID} from '@/store'
import {PopoutWindow} from '@/ui/popout-window'
import {useTranslation} from 'react-i18next'
import {useEngine} from '@/core/engine/provider'
// import {DiffLayerTestPanel} from '@/components/diff-layer/DiffLayerTestPanel'

export interface ContentProps {
    selectedData$: (cell: SelectedData) => void
    selectedData: SelectedData
    grid: Grid | null
    setGrid: (grid: Grid | null) => void
    activeSheet: number
    setActiveSheet: (sheet: number) => void
}

export const ContentComponent = observer(function ContentComponent({
    grid,
    setGrid,
    selectedData$,
    selectedData,
    activeSheet,
    setActiveSheet,
}: ContentProps) {
    const [selectedDataContentChanged, setSelectedDataContentChanged] =
        useState({})
    const diffLayer = useDiffLayer()
    const tempControls = useTempModeControls()
    const tempSteps = useTempSteps()
    const {t} = useTranslation()
    const engine = useEngine()

    // While the main view is active, publish its selection context so the top
    // edit bar targets it. (Secondary views publish their own.)
    useEffect(() => {
        if (globalStore.activeViewId !== 'main') return
        globalStore.setActiveViewContext({
            selectedData,
            sheetIdx: activeSheet,
            setSelection: selectedData$,
            focus: () => engine.focus(),
        })
    }, [
        selectedData,
        activeSheet,
        selectedData$,
        engine,
        globalStore.activeViewId,
    ])

    const mainCanvas = (
        <EngineCanvas
            selectedData={selectedData}
            selectedData$={selectedData$}
            activeSheet={activeSheet}
            activeSheet$={setActiveSheet}
            selectedDataContentChanged$={setSelectedDataContentChanged}
            grid={grid}
            setGrid={setGrid}
            diffState={
                globalStore.diffLayerEnabled ? diffLayer.diffState : undefined
            }
        />
    )
    // Temp mode is a mode, and a mode needs a visible way out. It floats over
    // the grid — the cells it is about to keep or throw away — rather than
    // over the edit bar, so it covers nothing you need while deciding. The
    // count is the diff layer's engine query, so it is the real number of
    // changed cells, and it is there whether or not the overlay is switched on.
    const tempBar = (
        <TempModeBar
            changeCount={diffLayer.diffState.cells.length}
            steps={tempSteps}
            onCommit={() => void tempControls.commit()}
            onDiscard={() => void tempControls.discard()}
            onRollback={(keep) => void tempControls.rollback(keep)}
        />
    )

    return (
        <div className={styles.host} style={{position: 'relative'}}>
            <FormulaEditReminder />
            <EditBarComponent
                selectedData={selectedData}
                selectedData$={selectedData$}
                selectedDataContentChanged={selectedDataContentChanged}
                setActiveSheet={setActiveSheet}
            />
            {globalStore.splitView ? (
                // Split: main and second view are symmetric panes (canvas +
                // its own sheet-tab bar), so the tab bars line up.
                <div className={styles.middle}>
                    {tempBar}
                    <div
                        className={styles.pane}
                        onPointerDownCapture={() =>
                            globalStore.setActiveViewId('main')
                        }
                    >
                        <div className={styles.paneCanvas}>
                            {mainCanvas}
                            <ActiveViewBadge
                                active={globalStore.activeViewId === 'main'}
                            />
                        </div>
                        <SheetsTabComponent
                            activeSheet={activeSheet}
                            activeSheet$={setActiveSheet}
                            grid={grid}
                            selectedData={selectedData}
                        />
                    </div>
                    <SpreadsheetView viewId="view-2" />
                </div>
            ) : (
                // Single view: canvas fills the middle, sheet-tab bar below.
                <>
                    <div className={styles.middle}>
                        {tempBar}
                        <div className={styles.canvas}>{mainCanvas}</div>
                    </div>
                    <SheetsTabComponent
                        activeSheet={activeSheet}
                        activeSheet$={setActiveSheet}
                        grid={grid}
                        selectedData={selectedData}
                    />
                </>
            )}
            {globalStore.popoutWindow && (
                <PopoutWindow
                    win={globalStore.popoutWindow}
                    title={t('toolbar.view.popoutTitle')}
                    onClose={() => globalStore.setPopoutWindow(null)}
                >
                    <div
                        style={{
                            height: '100%',
                            padding: 8,
                            boxSizing: 'border-box',
                            display: 'flex',
                        }}
                    >
                        <SpreadsheetView viewId={POPOUT_VIEW_ID} />
                    </div>
                </PopoutWindow>
            )}
        </div>
    )
})
