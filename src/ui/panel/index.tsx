import type {ReactNode} from 'react'
import styles from './panel.module.scss'

interface PanelHeaderProps {
    title: ReactNode
    icon?: ReactNode
    /** Blue instead of green: the panel speaks for the system (Watson). */
    system?: boolean
    /** Quiet text after the title: a count, a status. */
    meta?: ReactNode
    /** The panel's own buttons, close last. */
    children?: ReactNode
}

/** The title bar every side panel wears. */
export const PanelHeader = ({
    title,
    icon,
    system,
    meta,
    children,
}: PanelHeaderProps) => (
    <header className={styles.header}>
        {icon && (
            <span className={`${styles.icon} ${system ? styles.system : ''}`}>
                {icon}
            </span>
        )}
        <span className={styles.title}>{title}</span>
        {meta && <span className={styles.meta}>{meta}</span>}
        <span className={styles.actions}>{children}</span>
    </header>
)
