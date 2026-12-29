import {useState} from 'react'
import {useTranslation} from 'react-i18next'
import {Divider, Menu, MenuItem} from '@mui/material'
import type {FreezePanes} from 'logisheets-web'
import {useEngine, useOps} from '@/core/engine/provider'
import {freezeAtSelection} from '@/core/freeze'
import {FreezeIcon} from '@/ui/icons'
import {useToast} from '@/ui/notification/useToast'
import {ToolButton} from './tool-button'

/** View → Freeze panes. */
export const FreezeMenu = () => {
    const {t} = useTranslation()
    const engine = useEngine()
    const ops = useOps()
    const {toast} = useToast()
    const [anchor, setAnchor] = useState<HTMLElement | null>(null)

    // Read when the menu opens: neither changes while it is up.
    const sheetIdx = engine.getCurrentSheetIndex()
    const now = anchor ? engine.getSheets()[sheetIdx]?.freeze : undefined
    const grid = anchor ? engine.getGrid() : null
    const here = grid
        ? freezeAtSelection(engine.getSelection(), grid, now)
        : null

    const apply = async (freeze: FreezePanes | null) => {
        setAnchor(null)
        const effect = await ops.setFreeze(sheetIdx, freeze)
        if (effect.status.type === 'err')
            toast(effect.errorMessage ?? t('toolbar.view.freezeFailed'), {
                type: 'error',
            })
    }
    const none = {startRow: 0, rowCount: 0, startCol: 0, colCount: 0}

    return (
        <>
            <ToolButton
                label={t('toolbar.view.freeze')}
                tip={t('toolbar.view.freezeTip')}
                icon={<FreezeIcon fontSize="small" />}
                onClick={(e) => setAnchor(e.currentTarget)}
            />
            <Menu
                anchorEl={anchor}
                open={!!anchor}
                onClose={() => setAnchor(null)}
            >
                <MenuItem disabled={!here} onClick={() => apply(here)}>
                    {t('toolbar.view.freezeAtSelection')}
                </MenuItem>
                <MenuItem onClick={() => apply({...none, rowCount: 1})}>
                    {t('toolbar.view.freezeFirstRow')}
                </MenuItem>
                <MenuItem onClick={() => apply({...none, colCount: 1})}>
                    {t('toolbar.view.freezeFirstCol')}
                </MenuItem>
                <Divider />
                <MenuItem disabled={!now} onClick={() => apply(null)}>
                    {t('toolbar.view.unfreeze')}
                </MenuItem>
            </Menu>
        </>
    )
}
