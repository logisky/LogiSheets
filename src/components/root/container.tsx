import {Toolbar} from '@/components/toolbar'
import {useCallback, useEffect, useRef, useState} from 'react'
import {ContentComponent} from '@/components/content'
import {SETTINGS} from '@/core/settings'
import styles from './root.module.scss'
import {CraftPanel} from '../craft-panel'
import {Watson} from '../watson'
import {LeftDock, LEFT_DOCK_WIDTH} from '../left-dock'
import {Grid} from 'logisheets-engine'
import {CellLayout, SelectedData} from 'logisheets-engine'
import {parseCraftDeepLink} from '@/core/craft-deeplink'
import {reaction} from 'mobx'
import {globalStore} from '@/store'
import {NO_SELECTION, nextSelection} from './selection-suppression'
import {observer} from 'mobx-react-lite'
import {
    TempReviewPanel,
    CommitDialog,
    ResumeDialog,
    LeaveGuard,
    TEMP_REVIEW_PANEL_WIDTH,
    goToChange,
    useTempModeControls,
} from '../temp-mode'

export const RootContainer = observer(function RootContainer() {
    const [craftDeepLink] = useState(() => parseCraftDeepLink())
    const [selectedData, setSelectedData] = useState<SelectedData>({
        source: 'none',
    })
    // Some crafts (e.g. fuse-beads, which paints cells) don't want a cell
    // selection at all — the highlight box just gets in the way. The active
    // craft opts in via `window.setSelectionSuppressed(true)` (injected by the
    // craft panel); while on, every selection is forced to the empty "none"
    // state. A ref keeps the guarded setter stable across renders.
    const [suppressSelection, setSuppressSelection] = useState(false)
    const suppressSelectionRef = useRef(suppressSelection)
    suppressSelectionRef.current = suppressSelection
    const applySelectedData = useCallback((d: SelectedData) => {
        setSelectedData((prev) =>
            nextSelection(prev, d, suppressSelectionRef.current)
        )
    }, [])
    // When suppression turns on, drop any existing selection immediately.
    useEffect(() => {
        if (suppressSelection) applySelectedData(NO_SELECTION)
    }, [suppressSelection, applySelectedData])
    const [grid, setGrid] = useState<Grid | null>(null)
    const [isCraftPanelVisible, setCraftPanelVisible] =
        useState(!!craftDeepLink)

    const [activeSheet, setActiveSheet] = useState(0)
    const [isWatsonVisible, setWatsonVisible] = useState(false)

    // A craft (or anything else) can ask the host to open LLM setup when its
    // AI features are dark for want of a key. Watson owns the settings dialog
    // and opens it off the same counter; visibility is ours. A `reaction`
    // rather than making this an observer: it is one side effect, and the
    // component reads nothing else from the store.
    useEffect(
        () =>
            reaction(
                () => globalStore.llmSetupRequests,
                (n) => {
                    if (n > 0) setWatsonVisible(true)
                }
            ),
        []
    )

    // Watson and the craft panel share one left dock; the workbook is pushed
    // right by its width whenever either is open (never covered).
    const dockOpen = isWatsonVisible || isCraftPanelVisible
    // The review panel docks right, beside the cells it is about.
    const reviewOpen = globalStore.tempReviewPanelOpen
    const {rollback, view, commit, discard, drop} = useTempModeControls()

    return (
        <div className={styles.container}>
            <div className={styles.host}>
                <div style={{height: SETTINGS.topBar}}>
                    <Toolbar
                        selectedData={selectedData}
                        setGrid={setGrid}
                        setActiveSheet={setActiveSheet}
                        onToggleWatson={() => setWatsonVisible((v) => !v)}
                        watsonActive={isWatsonVisible}
                        onToggleCraft={() => setCraftPanelVisible((v) => !v)}
                        craftActive={isCraftPanelVisible}
                    />
                </div>
                <div
                    className={styles.content}
                    style={{
                        paddingLeft: dockOpen ? LEFT_DOCK_WIDTH : 0,
                        paddingRight: reviewOpen ? TEMP_REVIEW_PANEL_WIDTH : 0,
                    }}
                >
                    <ContentComponent
                        selectedData$={applySelectedData}
                        selectedData={selectedData}
                        grid={grid}
                        setGrid={setGrid}
                        activeSheet={activeSheet}
                        setActiveSheet={setActiveSheet}
                    />
                </div>
            </div>
            <LeftDock
                watsonOpen={isWatsonVisible}
                craftOpen={isCraftPanelVisible}
                watson={
                    <Watson
                        open={isWatsonVisible}
                        onClose={() => setWatsonVisible(false)}
                    />
                }
                craft={
                    <CraftPanel
                        open={isCraftPanelVisible}
                        initialCraftSrc={craftDeepLink?.iframeSrc}
                        setSelectedData={applySelectedData}
                        selectedData={selectedData}
                        setSelectionSuppressed={setSuppressSelection}
                        onClose={() => setCraftPanelVisible(false)}
                        setCellLayouts={(l: CellLayout[]) =>
                            globalStore.setCellLayouts(l)
                        }
                        setActiveSheet={setActiveSheet}
                    />
                }
            />
            <LeaveGuard />
            <CommitDialog
                open={globalStore.commitDialogOpen}
                onClose={() => globalStore.setCommitDialogOpen(false)}
                onCommit={(meta, separate) => {
                    globalStore.setCommitDialogOpen(false)
                    void commit(meta, separate)
                }}
            />
            <ResumeDialog />
            <TempReviewPanel
                onRollback={(keep) => void rollback(keep)}
                onDrop={drop}
                onView={view}
                onCommit={() => globalStore.setCommitDialogOpen(true)}
                onDiscard={() => void discard()}
                goTo={(place, extent) =>
                    goToChange(
                        place,
                        activeSheet,
                        setActiveSheet,
                        applySelectedData,
                        extent
                    )
                }
            />
        </div>
    )
})
