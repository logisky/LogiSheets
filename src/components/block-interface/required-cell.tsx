import {tokens} from '@/ui/theme'
import {Box, Tooltip} from '@mui/material'
import {useTranslation} from 'react-i18next'
import {BlockCellProps} from './cell'

// Display-only overlay that warns when a required field is empty.
// The dispatcher only mounts this component once it has confirmed the
// underlying value is empty, so no value check is needed here.
export const RequiredCell = (props: BlockCellProps) => {
    const {t} = useTranslation()
    const {x, y, width, height, fieldInfo} = props

    const fieldName = fieldInfo.name || t('block.cell.requiredField')
    const tooltipMessage = t('block.cell.required', {field: fieldName})

    return (
        <Box
            sx={{
                position: 'absolute',
                left: `${x}px`,
                top: `${y}px`,
                width: `${width}px`,
                height: `${height}px`,
                pointerEvents: 'none',
                display: 'flex',
                alignItems: 'flex-start',
                justifyContent: 'flex-start',
                pt: 0.125,
                pl: 0.125,
                zIndex: 2,
            }}
        >
            <Tooltip
                title={
                    <Box sx={{whiteSpace: 'pre-line'}}>{tooltipMessage}</Box>
                }
                arrow
                placement="right"
            >
                <Box
                    component="span"
                    sx={{
                        fontSize: 12,
                        fontWeight: 700,
                        color: tokens.color.warning,
                        backgroundColor: tokens.color.warningTint,
                        borderRadius: '2px',
                        px: 0.2,
                        py: 0.1,
                        lineHeight: 1,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        minWidth: '10px',
                        minHeight: '10px',
                        pointerEvents: 'auto',
                        cursor: 'help',
                    }}
                >
                    *
                </Box>
            </Tooltip>
        </Box>
    )
}
