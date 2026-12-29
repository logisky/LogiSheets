//! What a temp step changed besides cell content and line/block shape: the
//! sheets themselves, merges, row heights and column widths, hidden rows and
//! columns, a block's fields, description and permissions, and the
//! workbook's defined names.
//!
//! A step records only WHICH of these it touched ([`PropKey`]), from its own
//! payloads as they run. What each was before and after is read from the
//! snapshots the branch already keeps (the fork and each step's
//! `status_after`), so the record stays tiny and reading costs the keys, not
//! the sheet.

use logisheets_base::{
    BlockId, CellId, ColId, NameId, NormalCellId, NormalRange, Range, RowId, SheetId,
};
use logisheets_parser::ast::{CellReference, PureNode};
use logisheets_parser::unparse;

use crate::connectors::NameFetcher;

use crate::block_manager::schema_manager::schema::Schema;
use crate::controller::display::TempFieldFacets;
use crate::controller::status::Status;
use crate::edit_action::{BlockPermissions, EditPayload, ModifyPolicy};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PropKey {
    /// Created, deleted or renamed.
    Sheet(SheetId),
    /// A merge starting at this cell was made or split.
    Merge(SheetId, NormalCellId),
    RowHeight(SheetId, RowId),
    ColWidth(SheetId, ColId),
    /// Hidden or shown.
    RowHidden(SheetId, RowId),
    ColHidden(SheetId, ColId),
    BlockFields(SheetId, BlockId),
    BlockDescription(SheetId, BlockId),
    BlockPermissions(SheetId, BlockId),
    BlockFilter(SheetId, BlockId),
    /// A defined name, by the id formulas hold: stable across a rename.
    Name(NameId),
}

impl PropKey {
    /// The sheet it is on; `None` for a workbook's own (a defined name).
    pub fn sheet_id(&self) -> Option<SheetId> {
        Some(match self {
            PropKey::Sheet(s)
            | PropKey::Merge(s, _)
            | PropKey::RowHeight(s, _)
            | PropKey::ColWidth(s, _)
            | PropKey::RowHidden(s, _)
            | PropKey::ColHidden(s, _)
            | PropKey::BlockFields(s, _)
            | PropKey::BlockDescription(s, _)
            | PropKey::BlockPermissions(s, _)
            | PropKey::BlockFilter(s, _) => *s,
            PropKey::Name(_) => return None,
        })
    }
}

/// The keys `payload` touches, read from the status it is about to run on.
/// A created sheet has no id yet: see [`touched_after`].
pub fn touched_before(status: &Status, payload: &EditPayload) -> Vec<PropKey> {
    let sheet = |idx: usize| status.sheet_info_manager.get_sheet_id(idx);
    let nav = &status.navigator;
    let key = match payload {
        EditPayload::DeleteSheet(p) => sheet(p.idx).map(PropKey::Sheet),
        EditPayload::SheetRename(p) => match (&p.old_name, p.idx) {
            (Some(name), _) => status
                .sheet_id_manager
                .get_id(name)
                .map(|id| PropKey::Sheet(*id)),
            (None, Some(idx)) => sheet(idx).map(PropKey::Sheet),
            _ => None,
        },
        EditPayload::MergeCells(p) => sheet(p.sheet_idx).and_then(|s| {
            nav.fetch_norm_cell_id(&s, p.start_row, p.start_col)
                .ok()
                .map(|c| PropKey::Merge(s, c))
        }),
        EditPayload::SplitMergedCells(p) => sheet(p.sheet_idx).and_then(|s| {
            nav.fetch_norm_cell_id(&s, p.row, p.col)
                .ok()
                .map(|c| PropKey::Merge(s, c))
        }),
        EditPayload::SetRowHeight(p) => sheet(p.sheet_idx).and_then(|s| {
            nav.fetch_row_id(&s, p.row)
                .ok()
                .map(|r| PropKey::RowHeight(s, r))
        }),
        EditPayload::SetColWidth(p) => sheet(p.sheet_idx).and_then(|s| {
            nav.fetch_col_id(&s, p.col)
                .ok()
                .map(|c| PropKey::ColWidth(s, c))
        }),
        EditPayload::SetVisible(p) => sheet(p.sheet_idx).and_then(|s| {
            if p.is_row {
                nav.fetch_row_id(&s, p.start)
                    .ok()
                    .map(|r| PropKey::RowHidden(s, r))
            } else {
                nav.fetch_col_id(&s, p.start)
                    .ok()
                    .map(|c| PropKey::ColHidden(s, c))
            }
        }),
        EditPayload::RenameName(p) => name_id(status, &p.old_name).map(PropKey::Name),
        EditPayload::RemoveName(p) => name_id(status, &p.name).map(PropKey::Name),
        EditPayload::BindFormSchema(p) => {
            sheet(p.sheet_idx).map(|s| PropKey::BlockFields(s, p.block_id))
        }
        EditPayload::BindRandomSchema(p) => {
            sheet(p.sheet_idx).map(|s| PropKey::BlockFields(s, p.block_id))
        }
        EditPayload::UpsertFieldFormulas(p) => {
            sheet(p.sheet_idx).map(|s| PropKey::BlockFields(s, p.block_id))
        }
        EditPayload::SetBlockDescription(p) => {
            sheet(p.sheet_idx).map(|s| PropKey::BlockDescription(s, p.block_id))
        }
        EditPayload::SetBlockPermissions(p) => {
            sheet(p.sheet_idx).map(|s| PropKey::BlockPermissions(s, p.block_id))
        }
        EditPayload::SetBlockFilter(p) => {
            sheet(p.sheet_idx).map(|s| PropKey::BlockFilter(s, p.block_id))
        }
        _ => None,
    };
    key.into_iter().collect()
}

/// The keys only known once `payload` has run: the id of a created sheet,
/// or of a name defined for the first time.
pub fn touched_after(status: &Status, payload: &EditPayload) -> Vec<PropKey> {
    match payload {
        EditPayload::DefineName(p) => name_id(status, &p.name)
            .map(PropKey::Name)
            .into_iter()
            .collect(),
        EditPayload::CreateSheet(p) => status
            .sheet_info_manager
            .get_sheet_id(p.idx)
            .map(PropKey::Sheet)
            .into_iter()
            .collect(),
        _ => vec![],
    }
}

/// A sheet's name in `status`, `None` when the sheet is not there.
pub fn sheet_name(status: &Status, sheet_id: SheetId) -> Option<String> {
    status.sheet_info_manager.get_sheet_idx(&sheet_id)?;
    status.sheet_id_manager.get_string(&sheet_id)
}

/// The merge starting at `start` in `status`: its end cell.
pub fn merge_end(status: &Status, sheet_id: SheetId, start: &NormalCellId) -> Option<NormalCellId> {
    status
        .cell_attachment_manager
        .merge_cells
        .get_merge_cell(&sheet_id, start)
        .map(|(_, end)| end)
}

pub fn row_height(status: &Status, sheet_id: SheetId, row: RowId) -> Option<f64> {
    status
        .container
        .get_row_info(sheet_id, row)
        .and_then(|i| i.ht)
}

pub fn col_width(status: &Status, sheet_id: SheetId, col: ColId) -> Option<f64> {
    status
        .container
        .get_col_info(sheet_id, col)
        .and_then(|i| i.width)
}

pub fn row_hidden(status: &Status, sheet_id: SheetId, row: RowId) -> bool {
    status
        .container
        .get_row_info(sheet_id, row)
        .is_some_and(|i| i.hidden)
}

pub fn col_hidden(status: &Status, sheet_id: SheetId, col: ColId) -> bool {
    status
        .container
        .get_col_info(sheet_id, col)
        .is_some_and(|i| i.hidden)
}

pub fn block_description(status: &Status, sheet_id: SheetId, block_id: BlockId) -> Option<String> {
    let bp = status
        .navigator
        .get_block_place(&sheet_id, &block_id)
        .ok()?;
    Some(bp.description.clone())
}

pub fn block_permissions(
    status: &Status,
    sheet_id: SheetId,
    block_id: BlockId,
) -> Option<(ModifyPolicy, BlockPermissions)> {
    let bp = status
        .navigator
        .get_block_place(&sheet_id, &block_id)
        .ok()?;
    Some((bp.modify_policy, bp.permissions.clone()))
}

/// The block's fields as a reviewer compares them, in schema order. Empty
/// when the block has no schema.
pub fn block_fields(status: &Status, sheet_id: SheetId, block_id: BlockId) -> Vec<TempFieldFacets> {
    let Some(schema) = status
        .block_schema_manager
        .schemas
        .get(&(sheet_id, block_id))
    else {
        return vec![];
    };
    macro_rules! form {
        ($s:expr) => {
            $s.fields
                .iter()
                .map(|(name, e)| TempFieldFacets {
                    id: e.field_axis_id as u32,
                    name: name.clone(),
                    kind: e.field_type.kind().to_string(),
                    required: e.required,
                    unique: e.unique,
                    value_formula: e.value_formula.clone(),
                    validation_formula: e.validation_formula.clone(),
                    default_value: e.default_value.clone(),
                    description: e.description.clone(),
                    write_policy: e.write_policy.as_str().to_string(),
                })
                .collect()
        };
    }
    match schema {
        Schema::RowSchema(s) => form!(s),
        Schema::ColSchema(s) => form!(s),
        Schema::RandomSchema(s) => s
            .key_field
            .iter()
            .enumerate()
            .map(|(i, (name, ..))| TempFieldFacets {
                id: i as u32,
                name: name.clone(),
                kind: "unspecified".to_string(),
                ..Default::default()
            })
            .collect(),
    }
}

/// Where a cell is in `status`, by today's indices.
pub fn cell_place(
    status: &Status,
    sheet_id: SheetId,
    cell: &NormalCellId,
) -> Option<(usize, usize)> {
    status
        .navigator
        .fetch_cell_idx(&sheet_id, &CellId::NormalCell(*cell))
        .ok()
}

/// Local names only: the book id a workbook's own names are under.
const LOCAL_BOOK: logisheets_base::ExtBookId = 0;

fn name_id(status: &Status, name: &str) -> Option<NameId> {
    status.name_id_manager.find_id(LOCAL_BOOK, name.trim())
}

/// A defined name as it stands in `status`: its spelling and definition
/// (`Sheet1!$B$2:$B$9`, every reference sheet-qualified). `None` when it is
/// not defined there.
pub fn name_def(status: &Status, id: NameId) -> Option<(String, String)> {
    let ast = status.formula_manager.names.get(&id)?;
    let (_, name) = status.name_id_manager.get_string(&id)?;
    let mut fetcher = NameFetcher {
        func_manager: &status.func_id_manager,
        sheet_id_manager: &status.sheet_id_manager,
        external_links_manager: &status.external_links_manager,
        text_id_manager: &status.text_id_manager,
        name_id_manager: &status.name_id_manager,
        navigator: &status.navigator,
        range_manager: &status.range_manager,
        cube_manager: &status.cube_manager,
        ext_ref_manager: &status.ext_ref_manager,
        block_schema_manager: &status.block_schema_manager,
    };
    // No sheet is `SheetId::MAX`, so every reference gets a prefix.
    let formula =
        unparse::unparse(ast, &mut fetcher, SheetId::MAX).unwrap_or_else(|_| String::from("#REF!"));
    Some((name, formula))
}

/// Where a name that is one plain reference points, in `status`: its sheet
/// and first cell. A constant, a formula, or a reference to a block cell has
/// no single place.
pub fn name_place(status: &Status, id: NameId) -> Option<(SheetId, usize, usize)> {
    let ast = status.formula_manager.names.get(&id)?;
    let PureNode::Reference(CellReference::Mut(r)) = &ast.pure else {
        return None;
    };
    let range = status.range_manager.get_range(&r.sheet_id, &r.range_id)?;
    let Range::Normal(normal) = range else {
        return None;
    };
    let nav = &status.navigator;
    let (row, col) = match normal {
        NormalRange::Single(c) | NormalRange::AddrRange(c, _) => {
            cell_place(status, r.sheet_id, &c)?
        }
        NormalRange::RowRange(row, _) => (nav.fetch_row_idx(&r.sheet_id, &row).ok()?, 0),
        NormalRange::ColRange(col, _) => (0, nav.fetch_col_idx(&r.sheet_id, &col).ok()?),
    };
    Some((r.sheet_id, row, col))
}
