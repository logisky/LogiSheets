import type {FC, ReactNode} from 'react'
import {Tooltip} from '@mui/material'
import styles from './toolbar.module.scss'

/**
 * A ribbon button that says what it does.
 *
 * An icon alone only works once you already know the tool — `Merge`, `Wrap` or
 * the trace arrows are unreadable on first contact, and a tooltip does not help
 * someone scanning for a feature they have never seen. So the label ships with
 * the icon and only drops out when the ribbon genuinely runs out of room (see
 * the container query in the stylesheet), which is the order Excel and Sheets
 * degrade in too. `B`/`I`/`U` keep their bare glyphs: those are universal, and
 * labelling them would push everything else off the row.
 */
export const ToolButton: FC<{
    label: string
    tip?: string
    icon: ReactNode
    onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void
    disabled?: boolean
    active?: boolean
}> = ({label, tip, icon, onClick, disabled, active}) => (
    <Tooltip title={tip ?? label}>
        {/* A disabled button fires no events, so the tooltip needs a live
            wrapper to hang off. */}
        <span>
            <button
                type="button"
                className={`${styles.toolBtn} ${
                    active ? styles.toolBtnActive : ''
                }`}
                aria-label={label}
                aria-pressed={active}
                disabled={disabled}
                onClick={onClick}
            >
                <span className={styles.toolIcon}>{icon}</span>
                <span className={styles.toolLabel}>{label}</span>
            </button>
        </span>
    </Tooltip>
)
