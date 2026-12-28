/**
 * Form for one conditional-formatting rule.
 *
 * A single page rather than Excel's two-step (pick a type, then configure):
 * with four types the extra step buys nothing, and keeping the preview visible
 * while the format changes is worth more.
 */

import {DialogActions, DialogContent} from '@/ui/dialog'
import React from 'react'
import {useTranslation} from 'react-i18next'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import Checkbox from '@mui/material/Checkbox'
import FormControlLabel from '@mui/material/FormControlLabel'
import MenuItem from '@mui/material/MenuItem'
import Popover from '@mui/material/Popover'
import Select from '@mui/material/Select'
import TextField from '@mui/material/TextField'
import Typography from '@mui/material/Typography'
import {SketchPicker, type ColorResult} from 'react-color'
import {
    CELL_IS_OPERATORS,
    type EditableType,
    type RuleForm,
    operandCount,
} from './rule-spec'

// Translation keys, not text — module-level, and the language changes under it.
const TYPE_LABELS: Record<EditableType, string> = {
    cellIs: 'ui.cf.type.cellIs',
    containsText: 'ui.cf.type.containsText',
    colorScale: 'ui.cf.type.colorScale',
    dataBar: 'ui.cf.type.dataBar',
}

/** A colour swatch that opens a picker. */
const ColorSwatch: React.FC<{
    value: string
    onChange: (css: string) => void
    size?: number
}> = ({value, onChange, size = 28}) => {
    const [anchor, setAnchor] = React.useState<HTMLElement | null>(null)
    return (
        <>
            <Box
                onClick={(e) => setAnchor(e.currentTarget)}
                sx={{
                    width: size,
                    height: size,
                    bgcolor: value,
                    border: 1,
                    borderColor: 'divider',
                    borderRadius: 1,
                    cursor: 'pointer',
                    flex: '0 0 auto',
                }}
            />
            <Popover
                open={!!anchor}
                anchorEl={anchor}
                onClose={() => setAnchor(null)}
                anchorOrigin={{vertical: 'bottom', horizontal: 'left'}}
            >
                <SketchPicker
                    color={value}
                    disableAlpha
                    onChangeComplete={(c: ColorResult) => onChange(c.hex)}
                />
            </Popover>
        </>
    )
}

export interface RuleEditorProps {
    value: RuleForm
    onChange: (v: RuleForm) => void
    /** Non-null when the form can't produce a valid rule yet. */
    error?: string
    onSubmit: () => void
    onCancel: () => void
    submitLabel: string
}

export const RuleEditor: React.FC<RuleEditorProps> = ({
    value,
    onChange,
    error,
    onSubmit,
    onCancel,
    submitLabel,
}) => {
    const {t} = useTranslation()
    const set = <K extends keyof RuleForm>(k: K, v: RuleForm[K]) =>
        onChange({...value, [k]: v})

    const visual = value.ty === 'colorScale' || value.ty === 'dataBar'
    const twoOperands = operandCount(value.operator) === 2

    return (
        <>
            <DialogContent
                sx={{display: 'flex', flexDirection: 'column', gap: 2}}
            >
                <Box sx={{display: 'flex', alignItems: 'center', gap: 1}}>
                    <Typography variant="body2" sx={{width: 90}}>
                        {t('ui.cf.ruleType')}
                    </Typography>
                    <Select
                        size="small"
                        value={value.ty}
                        onChange={(e) =>
                            set('ty', e.target.value as EditableType)
                        }
                        sx={{minWidth: 200}}
                    >
                        {(Object.keys(TYPE_LABELS) as EditableType[]).map(
                            (ty) => (
                                <MenuItem key={ty} value={ty}>
                                    {t(TYPE_LABELS[ty])}
                                </MenuItem>
                            )
                        )}
                    </Select>
                </Box>

                {value.ty === 'cellIs' && (
                    <Box sx={{display: 'flex', alignItems: 'center', gap: 1}}>
                        <Typography variant="body2" sx={{width: 90}}>
                            {t('ui.cf.condition')}
                        </Typography>
                        <Select
                            size="small"
                            value={value.operator}
                            onChange={(e) => set('operator', e.target.value)}
                            sx={{minWidth: 200}}
                        >
                            {CELL_IS_OPERATORS.map((o) => (
                                <MenuItem key={o.value} value={o.value}>
                                    {t(o.label)}
                                </MenuItem>
                            ))}
                        </Select>
                        <TextField
                            size="small"
                            placeholder={String(t('ui.cf.valuePlaceholder'))}
                            value={value.operand1}
                            onChange={(e) => set('operand1', e.target.value)}
                            sx={{width: 110}}
                        />
                        {twoOperands && (
                            <>
                                <Typography variant="body2">and</Typography>
                                <TextField
                                    size="small"
                                    placeholder={String(
                                        t('ui.cf.valuePlaceholder')
                                    )}
                                    value={value.operand2}
                                    onChange={(e) =>
                                        set('operand2', e.target.value)
                                    }
                                    sx={{width: 110}}
                                />
                            </>
                        )}
                    </Box>
                )}

                {value.ty === 'containsText' && (
                    <Box sx={{display: 'flex', alignItems: 'center', gap: 1}}>
                        <Typography variant="body2" sx={{width: 90}}>
                            Text
                        </Typography>
                        <TextField
                            size="small"
                            placeholder={String(t('ui.cf.textPlaceholder'))}
                            value={value.text}
                            onChange={(e) => set('text', e.target.value)}
                            sx={{width: 260}}
                        />
                    </Box>
                )}

                {value.ty === 'colorScale' && (
                    <Box sx={{display: 'flex', alignItems: 'center', gap: 1}}>
                        <Typography variant="body2" sx={{width: 90}}>
                            {t('ui.cf.colours')}
                        </Typography>
                        {value.colors.map((c, i) => (
                            <ColorSwatch
                                key={i}
                                value={c}
                                onChange={(css) => {
                                    const next = [...value.colors]
                                    next[i] = css
                                    set('colors', next)
                                }}
                            />
                        ))}
                        <Button
                            size="small"
                            onClick={() =>
                                set(
                                    'colors',
                                    value.colors.length === 2
                                        ? [
                                              value.colors[0],
                                              '#ffeb84',
                                              value.colors[1],
                                          ]
                                        : [value.colors[0], value.colors[2]]
                                )
                            }
                        >
                            {value.colors.length === 2
                                ? '3 colours'
                                : '2 colours'}
                        </Button>
                    </Box>
                )}

                {value.ty === 'dataBar' && (
                    <Box sx={{display: 'flex', alignItems: 'center', gap: 1}}>
                        <Typography variant="body2" sx={{width: 90}}>
                            {t('ui.cf.barColour')}
                        </Typography>
                        <ColorSwatch
                            value={value.colors[0]}
                            onChange={(css) =>
                                set('colors', [css, ...value.colors.slice(1)])
                            }
                        />
                    </Box>
                )}

                {/* The visual types carry their own appearance, so a differential
                format would have nothing to apply. */}
                {!visual && (
                    <>
                        <Typography variant="subtitle2">
                            {t('ui.cf.format')}
                        </Typography>
                        <Box
                            sx={{display: 'flex', alignItems: 'center', gap: 2}}
                        >
                            <FormControlLabel
                                control={
                                    <Checkbox
                                        size="small"
                                        checked={value.useFill}
                                        onChange={(e) =>
                                            set('useFill', e.target.checked)
                                        }
                                    />
                                }
                                label={t('ui.cf.fill')}
                            />
                            {value.useFill && (
                                <ColorSwatch
                                    value={value.fillColor}
                                    onChange={(css) => set('fillColor', css)}
                                />
                            )}
                            <FormControlLabel
                                control={
                                    <Checkbox
                                        size="small"
                                        checked={value.useFontColor}
                                        onChange={(e) =>
                                            set(
                                                'useFontColor',
                                                e.target.checked
                                            )
                                        }
                                    />
                                }
                                label={t('ui.cf.textColour')}
                            />
                            {value.useFontColor && (
                                <ColorSwatch
                                    value={value.fontColor}
                                    onChange={(css) => set('fontColor', css)}
                                />
                            )}
                        </Box>
                        <Box
                            sx={{display: 'flex', alignItems: 'center', gap: 2}}
                        >
                            <FormControlLabel
                                control={
                                    <Checkbox
                                        size="small"
                                        checked={value.bold}
                                        onChange={(e) =>
                                            set('bold', e.target.checked)
                                        }
                                    />
                                }
                                label={t('ui.cf.bold')}
                            />
                            <FormControlLabel
                                control={
                                    <Checkbox
                                        size="small"
                                        checked={value.italic}
                                        onChange={(e) =>
                                            set('italic', e.target.checked)
                                        }
                                    />
                                }
                                label={t('ui.cf.italic')}
                            />
                            <Box
                                sx={{
                                    px: 2,
                                    py: 0.5,
                                    border: 1,
                                    borderColor: 'divider',
                                    borderRadius: 1,
                                    bgcolor: value.useFill
                                        ? value.fillColor
                                        : 'transparent',
                                    color: value.useFontColor
                                        ? value.fontColor
                                        : 'inherit',
                                    fontWeight: value.bold ? 700 : 400,
                                    fontStyle: value.italic
                                        ? 'italic'
                                        : 'normal',
                                }}
                            >
                                {t('ui.cf.preview')}
                            </Box>
                        </Box>
                    </>
                )}

                <FormControlLabel
                    control={
                        <Checkbox
                            size="small"
                            checked={value.stopIfTrue}
                            onChange={(e) =>
                                set('stopIfTrue', e.target.checked)
                            }
                        />
                    }
                    label={t('ui.cf.stopIfTrue')}
                />

                {error && (
                    <Typography variant="body2" color="error">
                        {error}
                    </Typography>
                )}
            </DialogContent>
            <DialogActions>
                <Button variant="outlined" onClick={onCancel}>
                    {t('ui.common.cancel')}
                </Button>
                <Button
                    variant="contained"
                    onClick={onSubmit}
                    disabled={!!error}
                >
                    {submitLabel}
                </Button>
            </DialogActions>
        </>
    )
}

export default RuleEditor
