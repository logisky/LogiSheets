import {useState, type ReactNode} from 'react'
import {useTranslation} from 'react-i18next'
import type {TFunction} from 'i18next'
import {Box, Button, ButtonBase, Tooltip, Typography} from '@mui/material'
import StorageIcon from '@mui/icons-material/StorageOutlined'
import ExtensionIcon from '@mui/icons-material/ExtensionOutlined'
import AutoAwesomeIcon from '@mui/icons-material/AutoAwesomeOutlined'
import PersonIcon from '@mui/icons-material/PersonOutlined'
import HelpIcon from '@mui/icons-material/HelpOutlined'
import DescriptionIcon from '@mui/icons-material/DescriptionOutlined'
import VerifiedIcon from '@mui/icons-material/VerifiedOutlined'
import type {BlockOrigin, BlockSource} from 'logisheets-engine'
import {WATSON_CRAFT_ID} from 'logisheets-logician'
import {Dialog, DialogActions, DialogContent, DialogTitle} from '@/ui/dialog'
import {craftName, craftToolStep} from '@/core/craft-packages/step-names'
import {getLocale} from '@/core/i18n/i18n'
import {BLOCK_ON_SURFACE} from './chrome'
import {makerOf, type Maker} from './origin-maker'

/**
 * How a block came to be, for the person reading it: a chip on the title bar
 * that says it in two words, and the dialog behind it with the whole record.
 */

interface OriginProps {
    origin?: BlockOrigin
    /** The block's owner: all an older file says about who made it. */
    owner: string
}

/** The maker's own name, where it has one: a craft's, an outside agent's. */
function makerName(maker: Maker): string | undefined {
    if (maker.kind === 'craft') return craftName(maker.id, getLocale())
    if (maker.kind === 'ai') return maker.name ?? 'Watson'
    return undefined
}

function sourceKind(s: BlockSource, t: TFunction): string {
    return String(t(`block.origin.kind.${s.kind}`, {defaultValue: s.kind}))
}

function chipIcon(maker: Maker, source: BlockSource | undefined) {
    if (source?.kind === 'sql') return StorageIcon
    if (source) return DescriptionIcon
    switch (maker.kind) {
        case 'craft':
            return ExtensionIcon
        case 'ai':
            return AutoAwesomeIcon
        case 'user':
            return PersonIcon
        default:
            return HelpIcon
    }
}

export function OriginChip({
    origin,
    owner,
    compact,
    onOpen,
}: OriginProps & {
    /** Icon only: the block is too narrow for words beside its name. */
    compact: boolean
    onOpen: () => void
}) {
    const {t} = useTranslation()
    const maker = makerOf(origin, owner, WATSON_CRAFT_ID)
    const source = origin?.sources[0]
    const Icon = chipIcon(maker, source)
    const by = String(t(`block.origin.by.${maker.kind}`))
    const text = source
        ? [sourceKind(source, t), source.name].filter(Boolean).join(' · ')
        : (makerName(maker) ?? by)
    return (
        <Tooltip
            title={compact ? text : t('block.origin.openTip')}
            arrow
            placement="top"
        >
            <ButtonBase
                aria-label={`${text}. ${t('block.origin.openTip')}`}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                    e.stopPropagation()
                    onOpen()
                }}
                sx={{
                    flexShrink: 0,
                    maxWidth: compact ? 'none' : '55%',
                    ml: 0.5,
                    px: 0.75,
                    height: 18,
                    gap: 0.5,
                    borderRadius: '9px',
                    color: BLOCK_ON_SURFACE,
                    fontSize: '0.7rem',
                    background: 'rgba(255, 255, 255, 0.16)',
                    '&:hover, &:focus-visible': {
                        background: 'rgba(255, 255, 255, 0.3)',
                    },
                }}
            >
                <Icon sx={{fontSize: 13}} />
                {!compact && (
                    <Box
                        component="span"
                        sx={{
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                        }}
                    >
                        {text}
                    </Box>
                )}
            </ButtonBase>
        </Tooltip>
    )
}

function Row({label, children}: {label: string; children: ReactNode}) {
    return (
        <>
            <Typography
                component="dt"
                variant="body2"
                sx={{color: 'text.secondary'}}
            >
                {label}
            </Typography>
            <Typography
                component="dd"
                variant="body2"
                sx={{m: 0, minWidth: 0, overflowWrap: 'anywhere'}}
            >
                {children}
            </Typography>
        </>
    )
}

function Rows({children}: {children: ReactNode}) {
    return (
        <Box
            component="dl"
            sx={{
                m: 0,
                display: 'grid',
                gridTemplateColumns: 'max-content 1fr',
                columnGap: 2,
                rowGap: 0.75,
            }}
        >
            {children}
        </Box>
    )
}

function when(ms: number): string {
    return new Date(ms).toLocaleString(getLocale(), {
        dateStyle: 'medium',
        timeStyle: 'medium',
    })
}

function Statement({label, text}: {label: string; text: string}) {
    const {t} = useTranslation()
    const [copied, setCopied] = useState(false)
    return (
        <Box sx={{mt: 1.25}}>
            <Box
                sx={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                }}
            >
                <Typography variant="body2" sx={{color: 'text.secondary'}}>
                    {label}
                </Typography>
                <Button
                    size="small"
                    onClick={() => {
                        void navigator.clipboard
                            .writeText(text)
                            .then(() => setCopied(true))
                    }}
                >
                    {t(copied ? 'block.origin.copied' : 'block.origin.copy')}
                </Button>
            </Box>
            <Box
                component="pre"
                tabIndex={0}
                sx={{
                    m: 0,
                    p: 1.25,
                    maxHeight: 240,
                    overflow: 'auto',
                    border: '1px solid',
                    borderColor: 'divider',
                    borderRadius: 1.5,
                    background: 'rgba(15, 23, 42, 0.03)',
                    fontSize: '0.8rem',
                    lineHeight: 1.5,
                    whiteSpace: 'pre-wrap',
                    overflowWrap: 'anywhere',
                }}
            >
                {text}
            </Box>
        </Box>
    )
}

function Source({source}: {source: BlockSource}) {
    const {t} = useTranslation()
    const sql = source.kind === 'sql'
    const reader = makerOf({author: source.author}, '', WATSON_CRAFT_ID)
    return (
        <Box
            sx={{
                mt: 1,
                p: 1.5,
                border: '1px solid',
                borderColor: 'divider',
                borderRadius: 2,
            }}
        >
            <Box
                sx={{
                    display: 'flex',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: 1,
                    mb: 1,
                }}
            >
                <Typography variant="body2" sx={{fontWeight: 600}}>
                    {sourceKind(source, t)}
                </Typography>
                <Box
                    sx={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 0.5,
                        fontSize: '0.75rem',
                        color: source.observed
                            ? 'success.dark'
                            : 'text.secondary',
                    }}
                >
                    {source.observed ? (
                        <VerifiedIcon sx={{fontSize: 15}} />
                    ) : (
                        <HelpIcon sx={{fontSize: 15}} />
                    )}
                    {t(
                        source.observed
                            ? 'block.origin.observed'
                            : 'block.origin.reported'
                    )}
                </Box>
            </Box>
            <Rows>
                {source.name && (
                    <Row
                        label={t(
                            sql
                                ? 'block.origin.connection'
                                : 'block.origin.name'
                        )}
                    >
                        {source.name}
                    </Row>
                )}
                {(source.location || source.system) && (
                    <Row
                        label={t(
                            sql
                                ? 'block.origin.database'
                                : 'block.origin.location'
                        )}
                    >
                        {[source.location, source.system]
                            .filter(Boolean)
                            .join(' · ')}
                    </Row>
                )}
                {source.rowCount !== undefined && (
                    <Row label={t('block.origin.rows')}>
                        {t('block.origin.rowsRead', {count: source.rowCount})}
                        {source.truncated &&
                            ` · ${t('block.origin.truncated')}`}
                    </Row>
                )}
                {source.at !== undefined && (
                    <Row label={t('block.origin.readAt')}>
                        {when(source.at)}
                    </Row>
                )}
                {reader.kind !== 'unknown' && (
                    <Row label={t('block.origin.readBy')}>
                        {makerName(reader) ?? t('block.origin.by.user')}
                    </Row>
                )}
            </Rows>
            {source.statement && (
                <Statement
                    label={t(
                        sql ? 'block.origin.statement' : 'block.origin.request'
                    )}
                    text={source.statement}
                />
            )}
            {source.params && (
                <Statement
                    label={t('block.origin.params')}
                    text={source.params}
                />
            )}
        </Box>
    )
}

export function OriginDialog({
    blockName,
    origin,
    owner,
    onClose,
}: OriginProps & {blockName: string; onClose: () => void}) {
    const {t} = useTranslation()
    const maker = makerOf(origin, owner, WATSON_CRAFT_ID)
    const name = makerName(maker)
    const tool = craftToolStep(origin?.label, getLocale())
    const sources = origin?.sources ?? []
    return (
        <Dialog open onClose={onClose} maxWidth="sm" fullWidth>
            <DialogTitle>
                {t('block.origin.title', {name: blockName})}
            </DialogTitle>
            <DialogContent>
                <Rows>
                    <Row label={t('block.origin.how')}>
                        {t(`block.origin.by.${maker.kind}`)}
                        {origin?.converted &&
                            ` · ${t('block.origin.converted')}`}
                    </Row>
                    {name && (
                        <Row
                            label={t(
                                maker.kind === 'craft'
                                    ? 'block.origin.craft'
                                    : 'block.origin.agent'
                            )}
                        >
                            {name}
                            {maker.kind === 'craft' &&
                                name !== maker.id &&
                                ` (${maker.id})`}
                        </Row>
                    )}
                    {tool ? (
                        <>
                            <Row label={t('block.origin.craft')}>
                                {tool.craft}
                            </Row>
                            <Row label={t('block.origin.tool')}>
                                {tool.tool}
                            </Row>
                        </>
                    ) : (
                        origin?.label && (
                            <Row label={t('block.origin.step')}>
                                {origin.label}
                            </Row>
                        )
                    )}
                    {origin?.description && (
                        <Row label={t('block.origin.why')}>
                            {origin.description}
                        </Row>
                    )}
                    {origin?.at !== undefined && (
                        <Row label={t('block.origin.at')}>
                            {when(origin.at)}
                        </Row>
                    )}
                    {origin?.rebuiltAt !== undefined && (
                        <Row label={t('block.origin.rebuiltAt')}>
                            {when(origin.rebuiltAt)}
                        </Row>
                    )}
                </Rows>
                {sources.length > 0 && (
                    <Box sx={{mt: 2}}>
                        <Typography variant="body2" sx={{fontWeight: 600}}>
                            {t('block.origin.sources')}
                        </Typography>
                        {sources.map((s, i) => (
                            <Source key={i} source={s} />
                        ))}
                    </Box>
                )}
                <Typography
                    variant="caption"
                    component="p"
                    sx={{mt: 2, mb: 0, color: 'text.secondary'}}
                >
                    {t(
                        !maker.recorded
                            ? maker.kind === 'unknown'
                                ? 'block.origin.unknownBody'
                                : 'block.origin.ownerOnly'
                            : 'block.origin.note'
                    )}
                </Typography>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>{t('block.common.ok')}</Button>
            </DialogActions>
        </Dialog>
    )
}
