import {AlertIcon} from '@/ui/icons'
import {tokens} from '@/ui/theme'
import {Box, Tooltip} from '@mui/material'
import {useTranslation} from 'react-i18next'
import {interpretValidation} from 'logisheets-core'
import {useOps} from '@/core/engine/provider'
import {BlockCellProps} from './cell'
import {useToast} from '@/ui/notification/useToast'

export const ValidationCell = (props: BlockCellProps) => {
    const {t: tr} = useTranslation()
    const {
        x,
        y,
        width,
        height,
        shadowValue,
        fieldInfo,
        sheetIdx,
        rowIdx,
        colIdx,
    } = props

    // string / number / fieldRef / multiSelectRef are the field types that
    // can carry a validation formula. The dispatcher in index.tsx already
    // routes display cells correctly, but this guard keeps the component
    // independently safe to use.
    const t = fieldInfo.type
    if (
        t.type !== 'string' &&
        t.type !== 'number' &&
        t.type !== 'fieldRef' &&
        t.type !== 'multiSelectRef'
    ) {
        return null
    }

    const ops = useOps()
    const {toast} = useToast()
    const validation = t.validation

    if (validation !== '' && shadowValue === undefined) {
        // Legacy path. A rule declared in the SCHEMA
        // (`BindFormSchema.validationFormulas`) is installed by the engine on
        // every record, so `shadowValue` is already populated and this branch
        // never runs — that is now how every producer writes a rule: the
        // composer, Watson's block builder and the crafts alike.
        //
        // It stays for blocks that predate that: a file saved when the rule
        // lived only in the host's FieldInfo has nothing in its schema to
        // install from, and without this its markers would silently vanish on
        // reload. Installing here keeps them, at the cost of a rule the
        // `overrideValidation` gate cannot see — such a block enforces
        // nothing, it only warns, exactly as it did before.
        ops.setValidationRule(sheetIdx, rowIdx, colIdx, validation).catch(() =>
            toast.error(String(tr('block.rule.toast.setFailed')))
        )
        // The last step will trigger re-render. So we can return null here
        return null
    }

    // Determine validation status — interpretation lives in logisheets-core
    // so the browser and a Node runtime classify results identically.
    const violation =
        shadowValue === undefined
            ? null
            : interpretValidation(
                  {sheetIdx, row: rowIdx, col: colIdx, formula: validation},
                  shadowValue as never
              )

    if (!violation) {
        return null
    }

    const isFormulaError = violation.kind === 'error'
    const warningMessage = violation.message

    // Build tooltip message
    const tooltipMessage = isFormulaError
        ? warningMessage
        : `Validation: ${validation}\n${warningMessage}`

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
                justifyContent: 'flex-end',
                pt: 0.125,
                pr: 0.125,
                zIndex: 2,
            }}
        >
            <Tooltip
                title={
                    <Box sx={{whiteSpace: 'pre-line'}}>{tooltipMessage}</Box>
                }
                arrow
                placement="left"
            >
                <Box
                    component="span"
                    sx={{
                        color: isFormulaError
                            ? tokens.color.reviewInk
                            : tokens.color.warning,
                        backgroundColor: isFormulaError
                            ? tokens.color.reviewTint
                            : tokens.color.warningTint,
                        borderRadius: '2px',
                        px: 0.2,
                        py: 0.1,
                        lineHeight: 1,
                        display: 'flex',
                        alignItems: 'center',
                        minWidth: '10px',
                        minHeight: '10px',
                        pointerEvents: 'auto',
                        cursor: 'help',
                    }}
                >
                    <AlertIcon sx={{fontSize: 12}} />
                </Box>
            </Tooltip>
        </Box>
    )
}
