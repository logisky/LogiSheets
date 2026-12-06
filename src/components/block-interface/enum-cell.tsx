import {useMemo, useState} from 'react'
import {Box, Select, MenuItem} from '@mui/material'
import {useEngine, useOps} from '@/core/engine/provider'
import {BlockCellProps, valueToString} from './cell'
import {blockEditBus} from './edit-bus'
import {useEditable} from '@/core/permissions/use-editable'
import {
    CheckingOptions,
    ViolatingOption,
    partitionOptions,
    useOptionViolations,
} from './option-verdicts'

export const EnumCell = (props: BlockCellProps) => {
    const {x, y, width, height, value, fieldInfo, sheetIdx, rowIdx, colIdx} =
        props

    const engine = useEngine()
    const BLOCK_MANAGER = engine.getBlockManager()
    const ops = useOps()
    const [isEditing, setIsEditing] = useState(false)

    // Variant ids, memoised on their joined value: the verdict hook re-runs
    // whenever its option list changes identity, and a fresh `map` per render
    // would make that every render.
    const setId = fieldInfo.type.type === 'enum' ? fieldInfo.type.id : ''
    const idsKey = (BLOCK_MANAGER.enumSetManager.get(setId)?.variants ?? [])
        .map((v) => v.id)
        .join('\u0000')
    const variantIds = useMemo(
        () => (idsKey === '' ? [] : idsKey.split('\u0000')),
        [idsKey]
    )
    const violating = useOptionViolations(
        isEditing,
        sheetIdx,
        rowIdx,
        colIdx,
        variantIds
    )

    // Only handle enum type
    if (fieldInfo.type.type !== 'enum') {
        return null
    }

    const enumId = fieldInfo.type.id
    const variantId = valueToString(value) // This is the enum variant id

    // Get enum info and find the current variant
    const enumInfo = BLOCK_MANAGER.enumSetManager.get(enumId)
    const currentVariant = enumInfo?.variants.find((v) => v.id === variantId)
    const displayValue = currentVariant?.value || ''

    const editable = useEditable(fieldInfo, sheetIdx, rowIdx, colIdx)

    // The canvas paints the cell's STORED value underneath this overlay, and
    // this overlay paints the variant's label. Usually those are the same
    // string — a set inferred from a column omits the label entirely — and the
    // two coincide harmlessly. When a set gives a variant a different label
    // (`fire` shown as `火`), leaving the overlay transparent shows both at
    // once, overlapping. Cover the canvas in exactly that case, and only then,
    // so a cell whose id and label agree keeps its own fill.
    const replacesCanvasText = !!displayValue && displayValue !== variantId

    const handleClick = () => {
        if (!editable) return
        setIsEditing(true)
    }

    const handleChange = async (newVariantId: string) => {
        setIsEditing(false)
        try {
            await ops.inputCell(sheetIdx, rowIdx, colIdx, newVariantId)
        } catch {
            return
        }
        blockEditBus.emit({
            sheetIdx,
            rowIdx,
            colIdx,
            sheetId: fieldInfo.sheetId,
            blockId: fieldInfo.blockId,
            fieldId: fieldInfo.id,
            fieldName: fieldInfo.name,
            refName: fieldInfo.refName,
            newValue: newVariantId,
        })
    }

    return (
        <Box
            sx={{
                position: 'absolute',
                left: `${x}px`,
                top: `${y}px`,
                width: `${width}px`,
                height: `${height}px`,
                border: '1px solid',
                borderColor: isEditing ? 'primary.main' : 'divider',
                bgcolor: isEditing
                    ? 'background.paper'
                    : replacesCanvasText
                      ? 'background.paper'
                      : 'transparent',
                boxSizing: 'border-box',
                cursor: editable ? 'pointer' : 'not-allowed',
                opacity: editable ? 1 : 0.6,
                transition: 'all 0.2s',
                '&:hover': editable
                    ? {
                          borderColor: 'primary.light',
                          bgcolor: 'action.hover',
                      }
                    : {},
                pointerEvents: 'auto',
                zIndex: isEditing ? 1000 : 1,
            }}
            onClick={!isEditing ? handleClick : undefined}
        >
            {isEditing ? (
                <Select
                    open
                    autoFocus
                    fullWidth
                    size="small"
                    value={variantId}
                    onChange={(e) => handleChange(e.target.value as string)}
                    onClose={() => setIsEditing(false)}
                    sx={{
                        height: '100%',
                        fontSize: '0.75rem',
                        '& .MuiSelect-select': {
                            py: 0.25,
                            px: 0.75,
                            display: 'flex',
                            alignItems: 'center',
                            gap: 0.75,
                        },
                    }}
                    MenuProps={{
                        PaperProps: {
                            sx: {
                                maxHeight: 200,
                                '& .MuiMenuItem-root': {
                                    fontSize: '0.75rem',
                                    py: 0.5,
                                    px: 1,
                                },
                            },
                        },
                    }}
                >
                    {violating === null ? (
                        <CheckingOptions />
                    ) : (
                        partitionOptions(
                            enumInfo?.variants ?? [],
                            (v) => v.id,
                            violating
                        ).map((variant) => (
                            <MenuItem key={variant.id} value={variant.id}>
                                {violating.has(variant.id) ? (
                                    <ViolatingOption
                                        label={variant.value}
                                        reason={fieldInfo.description}
                                    />
                                ) : (
                                    <Box
                                        sx={{
                                            display: 'flex',
                                            alignItems: 'center',
                                            gap: 0.75,
                                        }}
                                    >
                                        <Box
                                            sx={{
                                                width: 8,
                                                height: 8,
                                                borderRadius: '50%',
                                                bgcolor: variant.color,
                                                flexShrink: 0,
                                            }}
                                        />
                                        {variant.value}
                                    </Box>
                                )}
                            </MenuItem>
                        ))
                    )}
                </Select>
            ) : (
                <Box
                    sx={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 0.75,
                        px: 0.75,
                        height: '100%',
                        fontSize: '0.75rem',
                        color: 'text.primary',
                    }}
                >
                    {currentVariant && (
                        <Box
                            sx={{
                                width: 8,
                                height: 8,
                                borderRadius: '50%',
                                bgcolor: currentVariant.color,
                                flexShrink: 0,
                            }}
                        />
                    )}
                    {displayValue}
                </Box>
            )}
        </Box>
    )
}
