import {observer} from 'mobx-react-lite'
import {useTranslation} from 'react-i18next'
import {globalStore} from '@/store'
import styles from './temp-mode.module.scss'

/** An amber dot on a sheet tab whose sheet has changes under review. */
export const TempChangeDot = observer(function TempChangeDot({
    sheetIdx,
}: {
    sheetIdx: number
}) {
    const {t} = useTranslation()
    if (!globalStore.isTempMode) return null
    let count = 0
    for (const c of globalStore.tempChanges)
        if (c.sheetIdx === sheetIdx) count++
    if (count === 0) return null
    const tip = String(t('ui.tempMode.sheetChanges', {count}))
    return (
        <span
            className={styles.sheetDot}
            title={tip}
            aria-label={tip}
            data-testid="temp-sheet-dot"
        />
    )
})
