//! Show only some of a block's records.
//!
//! A filter keeps two things on the block: the conditions, by field, and the
//! records that failed them when it was applied. Which SHEET rows that hides
//! is worked out from the block's place whenever somebody asks
//! ([`filtered_rows`]) and never stored on the rows: a sort moves records to
//! other rows, and a flag left on a row would then hide the wrong one. It
//! also keeps the filter apart from rows the user hid by hand, which come
//! through setting and clearing it untouched.
//!
//! A filter is judged when it is applied and not again: a value edited
//! afterwards does not make its row vanish under the person editing it, and a
//! new record shows until the filter is next applied. [`info`] says when the
//! two have drifted apart (`stale`), so a reader knows to apply it again.

use std::collections::HashSet;

use gents_derives::TS;
use logisheets_base::{BlockCellId, BlockId, CellId, CellValue, ColId, RowId, SheetId};
use logisheets_parser::ast::{Node, Operator, PureNode};
use logisheets_workbook::logisheets::{BlockFilterConditionXml, BlockFilterXml, FilterValueXml};

use crate::{
    block_manager::schema_manager::schema::{Schema, SchemaTrait},
    calc_engine::calculator::number_text::number_to_text,
    controller::status::Status,
    edit_action::SetBlockFilter,
    // Not `Result` by that name: it would shadow the one the TS derive uses.
    errors::{Error, Result as EngineResult},
    navigator::{BlockPlace, Navigator},
};

/// How a condition compares. Text is compared without regard to case, and
/// numbers at the 15 significant digits a spreadsheet shows, so a computed
/// `0.30000000000000004` equals `0.3`.
///
/// `gt`, `gte`, `lt`, `lte` and `between` keep numbers only: text, blanks and
/// error values never pass them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, TS)]
#[ts(file_name = "filter_op.ts", rename_all = "camelCase")]
pub enum FilterOp {
    /// Equals any of `values`. `""` stands for a blank cell.
    In,
    /// Equals none of `values`: blanks and error values pass, unless listed.
    NotIn,
    Gt,
    Gte,
    Lt,
    Lte,
    /// From `values[0]` to `values[1]`, both included.
    Between,
    /// Further from zero than `values[0]`, on either side. For a column of
    /// differences, where a rounding residue is not a difference. Whatever
    /// cannot be shown to be near zero passes: an error value, or text.
    AbsGt,
    Contains,
    NotContains,
    BeginsWith,
    EndsWith,
    IsBlank,
    NotBlank,
}

const OPS: [(FilterOp, &str, &str); 14] = [
    (FilterOp::In, "in", "="),
    (FilterOp::NotIn, "notIn", "<>"),
    (FilterOp::Gt, "gt", ">"),
    (FilterOp::Gte, "gte", ">="),
    (FilterOp::Lt, "lt", "<"),
    (FilterOp::Lte, "lte", "<="),
    (FilterOp::Between, "between", "between"),
    (FilterOp::AbsGt, "absGt", "abs >"),
    (FilterOp::Contains, "contains", "contains"),
    (FilterOp::NotContains, "notContains", "not contains"),
    (FilterOp::BeginsWith, "beginsWith", "begins with"),
    (FilterOp::EndsWith, "endsWith", "ends with"),
    (FilterOp::IsBlank, "isBlank", "is blank"),
    (FilterOp::NotBlank, "notBlank", "not blank"),
];

impl FilterOp {
    fn row(self) -> (&'static str, &'static str) {
        OPS.iter()
            .find(|(op, ..)| *op == self)
            .map_or(("", ""), |(_, wire, sign)| (*wire, *sign))
    }

    fn from_wire(s: &str) -> Option<Self> {
        OPS.iter()
            .find(|(_, wire, _)| *wire == s)
            .map(|(op, ..)| *op)
    }
}

/// One condition on one field.
#[derive(Debug, Clone, PartialEq, TS)]
#[ts(file_name = "block_filter_condition.ts", rename_all = "camelCase")]
pub struct BlockFilterCondition {
    /// The field's name. The filter remembers the field itself, so a rename
    /// does not break it.
    pub field: String,
    pub op: FilterOp,
    /// What to compare with, as text: a number (`"12.5"`), a date as
    /// `YYYY-MM-DD`, `"TRUE"`, an error value (`"#N/A"`), or plain text. An
    /// enum field is compared by the variant's id, not its label. Empty for
    /// `isBlank` and `notBlank`.
    pub values: Vec<String>,
}

/// The filter on a block, as it stands.
#[derive(Debug, Clone, PartialEq, TS)]
#[ts(file_name = "block_filter_info.ts", rename_all = "camelCase")]
pub struct BlockFilterInfo {
    /// A record is shown when it meets every one of them.
    pub conditions: Vec<BlockFilterCondition>,
    /// How many of the block's `total` records the filter lets through. Rows
    /// hidden by hand are not counted out.
    pub shown: usize,
    pub total: usize,
    /// The data changed since: applying the filter again would show other
    /// records than it does now.
    pub stale: bool,
}

/// A filtered block of a sheet.
#[derive(Debug, Clone, PartialEq, TS)]
#[ts(file_name = "sheet_filter.ts", rename_all = "camelCase")]
pub struct SheetFilter {
    pub block_id: BlockId,
    /// The block's reference name.
    pub name: String,
    /// As in `BlockFilterInfo`. Whether it is stale is only said there: that
    /// takes reading every record, and a sheet list is asked for on each paint.
    pub shown: usize,
    pub total: usize,
}

/// One distinct value of a field, for a list to pick from.
#[derive(Debug, Clone, PartialEq, TS)]
#[ts(file_name = "block_filter_value.ts", rename_all = "camelCase")]
pub struct BlockFilterValue {
    /// What to put in a condition's `values`; `""` for blank cells.
    pub value: String,
    /// The same as the cell shows it, in its number format.
    pub text: String,
    pub count: usize,
}

#[derive(Debug, Clone, PartialEq, TS)]
#[ts(file_name = "block_filter_values.ts", rename_all = "camelCase")]
pub struct BlockFilterValues {
    /// In sorted order: numbers, text, booleans, errors, then blanks.
    pub values: Vec<BlockFilterValue>,
    /// There are more distinct values than were returned.
    pub truncated: bool,
    /// Something outside the block shares its rows. A filter hides whole
    /// sheet rows, so it hides that too.
    pub shares_rows: bool,
}

/// A condition as the block keeps it: the field by its column's id.
#[derive(Debug, Clone, PartialEq)]
pub struct Condition {
    pub col: ColId,
    pub op: FilterOp,
    pub values: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct BlockFilter {
    pub conditions: Vec<Condition>,
    /// The block's rows that failed when the filter was last applied.
    pub hidden: HashSet<RowId>,
}

impl BlockFilter {
    /// The filter once the block has lost some of its columns: a condition on
    /// a field that is gone goes with it, and the last one takes the filter.
    pub fn without_missing_cols(&self, cols: &imbl::Vector<ColId>) -> Option<Self> {
        let conditions: Vec<_> = self
            .conditions
            .iter()
            .filter(|c| cols.contains(&c.col))
            .cloned()
            .collect();
        (!conditions.is_empty()).then(|| BlockFilter {
            conditions,
            hidden: self.hidden.clone(),
        })
    }
}

/// A cell's value as a condition sees it.
#[derive(Debug, Clone, PartialEq)]
enum Val {
    Blank,
    Num(f64),
    Text(String),
    Bool(bool),
    Err(String),
}

impl Val {
    fn of(status: &Status, sheet_id: SheetId, id: BlockCellId) -> Self {
        let Some(cell) = status.container.get_cell(sheet_id, &CellId::BlockCell(id)) else {
            return Val::Blank;
        };
        let text = |s: String| match s.is_empty() {
            true => Val::Blank,
            false => Val::Text(s),
        };
        match &cell.value {
            CellValue::Blank => Val::Blank,
            CellValue::Number(n) => Val::Num(*n),
            CellValue::Boolean(b) => Val::Bool(*b),
            CellValue::Error(e) => Val::Err(e.to_string()),
            CellValue::String(id) => {
                text(status.text_id_manager.get_string(id).unwrap_or_default())
            }
            CellValue::FormulaStr(s) => text(s.to_string()),
            CellValue::InlineStr(rst) => text(rst.plain_text()),
        }
    }

    /// The value as a condition spells it.
    fn text(&self) -> String {
        match self {
            Val::Blank => String::new(),
            Val::Num(n) => number_to_text(*n),
            Val::Text(s) | Val::Err(s) => s.clone(),
            Val::Bool(b) => if *b { "TRUE" } else { "FALSE" }.to_string(),
        }
    }

    fn category(&self) -> u8 {
        match self {
            Val::Num(_) => 0,
            Val::Text(_) => 1,
            Val::Bool(_) => 2,
            Val::Err(_) => 3,
            Val::Blank => 4,
        }
    }
}

fn round15(n: f64) -> f64 {
    number_to_text(n).parse().unwrap_or(n)
}

/// A number, or a `YYYY-MM-DD` date as its serial.
fn parse_number(s: &str) -> Option<f64> {
    let s = s.trim();
    if let Ok(n) = s.parse::<f64>() {
        return n.is_finite().then_some(n);
    }
    let mut parts = s.split('-');
    let (y, m, d) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() || y.len() != 4 {
        return None;
    }
    let date = chrono::NaiveDate::from_ymd_opt(y.parse().ok()?, m.parse().ok()?, d.parse().ok()?)?;
    let epoch = chrono::NaiveDate::from_ymd_opt(1899, 12, 30)?;
    let days = (date - epoch).num_days();
    // Serials before March 1900 count a 29 February that never was.
    (days >= 61).then_some(days as f64)
}

/// A condition with what it compares to worked out once, not once per row.
enum Test {
    In(HashSet<String>, bool),
    Num(FilterOp, f64, f64),
    Text(FilterOp, String),
    Blank(bool),
}

/// How equality spells a value: the same for a number and the text of it, and
/// for text in any case.
fn eq_key(s: &str) -> String {
    match parse_number(s) {
        Some(n) => number_to_text(n),
        None => s.to_lowercase(),
    }
}

impl Test {
    fn new(op: FilterOp, values: &[String]) -> Result<Self, String> {
        let one = || match values {
            [v] => Ok(v),
            _ => Err(format!("\"{}\" compares with one value", op.row().0)),
        };
        let num = |v: &String| {
            parse_number(v)
                .map(round15)
                .ok_or_else(|| format!("\"{v}\" is not a number or a YYYY-MM-DD date"))
        };
        Ok(match op {
            FilterOp::In | FilterOp::NotIn => {
                if values.is_empty() {
                    return Err(format!("\"{}\" needs at least one value", op.row().0));
                }
                Test::In(
                    values.iter().map(|v| eq_key(v)).collect(),
                    op == FilterOp::In,
                )
            }
            FilterOp::Gt | FilterOp::Gte | FilterOp::Lt | FilterOp::Lte | FilterOp::AbsGt => {
                Test::Num(op, num(one()?)?, 0.)
            }
            FilterOp::Between => match values {
                [a, b] => {
                    let (a, b) = (num(a)?, num(b)?);
                    Test::Num(op, a.min(b), a.max(b))
                }
                _ => return Err("\"between\" compares with two values".to_string()),
            },
            FilterOp::Contains
            | FilterOp::NotContains
            | FilterOp::BeginsWith
            | FilterOp::EndsWith => Test::Text(op, one()?.to_lowercase()),
            FilterOp::IsBlank => Test::Blank(true),
            FilterOp::NotBlank => Test::Blank(false),
        })
    }

    fn pass(&self, v: &Val) -> bool {
        match self {
            Test::In(keys, listed) => {
                let key = match v {
                    // Already in the form `eq_key` gives a number.
                    Val::Num(_) => v.text(),
                    _ => eq_key(&v.text()),
                };
                keys.contains(&key) == *listed
            }
            Test::Num(op, a, b) => {
                let Val::Num(n) = v else {
                    return *op == FilterOp::AbsGt && !matches!(v, Val::Blank);
                };
                let n = round15(*n);
                match op {
                    FilterOp::Gt => n > *a,
                    FilterOp::Gte => n >= *a,
                    FilterOp::Lt => n < *a,
                    FilterOp::Lte => n <= *a,
                    FilterOp::AbsGt => n.abs() > *a,
                    _ => *a <= n && n <= *b,
                }
            }
            Test::Text(op, t) => {
                let s = v.text().to_lowercase();
                match op {
                    FilterOp::Contains => s.contains(t),
                    FilterOp::NotContains => !s.contains(t),
                    FilterOp::BeginsWith => s.starts_with(t),
                    _ => s.ends_with(t),
                }
            }
            Test::Blank(want) => matches!(v, Val::Blank) == *want,
        }
    }
}

/// The block's place, and its records' rows in order: every row but the one
/// holding field names.
fn records(
    status: &Status,
    sheet_id: SheetId,
    block_id: BlockId,
) -> EngineResult<(&BlockPlace, &Schema, Vec<RowId>)> {
    let bp = status.navigator.get_block_place(&sheet_id, &block_id)?;
    let schema = status
        .block_schema_manager
        .schemas
        .get(&(sheet_id, block_id));
    let Some(schema @ Schema::RowSchema(_)) = schema else {
        return Err(Error::PayloadError(format!(
            "block {block_id} cannot be filtered: only a block with fields whose records are rows can"
        )));
    };
    let header = schema.header_line();
    let rows = bp
        .rows
        .iter()
        .copied()
        .filter(|r| Some(*r) != header)
        .collect();
    Ok((bp, schema, rows))
}

/// The records `conditions` turn away.
fn failing(
    status: &Status,
    sheet_id: SheetId,
    block_id: BlockId,
    rows: &[RowId],
    conditions: &[Condition],
) -> EngineResult<HashSet<RowId>> {
    let tests = conditions
        .iter()
        .map(|c| Ok((c.col, Test::new(c.op, &c.values)?)))
        .collect::<Result<Vec<_>, String>>()
        .map_err(Error::PayloadError)?;
    let passes = |row: RowId| {
        tests.iter().all(|(col, t)| {
            t.pass(&Val::of(
                status,
                sheet_id,
                BlockCellId {
                    block_id,
                    row,
                    col: *col,
                },
            ))
        })
    };
    Ok(rows.iter().copied().filter(|r| !passes(*r)).collect())
}

/// Put the payload's conditions on the block. Which records they hide is not
/// decided here: formulas the same transaction touched are not computed yet.
/// [`apply`] does that once they are.
pub fn set(status: &mut Status, p: &SetBlockFilter) -> EngineResult<(SheetId, BlockId)> {
    let sheet_id = status
        .sheet_info_manager
        .get_sheet_id(p.sheet_idx)
        .ok_or(Error::UnavailableSheetIdx(p.sheet_idx))?;
    let (bp, schema, _) = records(status, sheet_id, p.block_id)?;
    let conditions = p
        .conditions
        .iter()
        .map(|c| {
            let col = schema.resolve_field_id(&c.field).ok_or_else(|| {
                Error::PayloadError(format!(
                    "unknown field \"{}\" in block {}",
                    c.field, p.block_id
                ))
            })? as ColId;
            Test::new(c.op, &c.values)
                .map_err(|e| Error::PayloadError(format!("field \"{}\": {e}", c.field)))?;
            Ok(Condition {
                col,
                op: c.op,
                values: c.values.clone(),
            })
        })
        .collect::<EngineResult<Vec<_>>>()?;
    let filter = (!conditions.is_empty()).then(|| BlockFilter {
        conditions,
        hidden: bp
            .filter
            .as_ref()
            .map(|f| f.hidden.clone())
            .unwrap_or_default(),
    });
    let place = bp.clone().with_filter(filter);
    status
        .navigator
        .get_sheet_nav_mut(&sheet_id)
        .data
        .blocks
        .insert(p.block_id, place);
    Ok((sheet_id, p.block_id))
}

/// Judge the block's records against its filter, on the values as they are.
pub fn apply(status: &mut Status, sheet_id: SheetId, block_id: BlockId) -> EngineResult<()> {
    // A later payload of the same transaction may have removed the block.
    let Ok(bp) = status.navigator.get_block_place(&sheet_id, &block_id) else {
        return Ok(());
    };
    let Some(filter) = bp.filter.clone() else {
        return Ok(());
    };
    let (bp, _, rows) = records(status, sheet_id, block_id)?;
    let hidden = failing(status, sheet_id, block_id, &rows, &filter.conditions)?;
    let place = bp.clone().with_filter(Some(BlockFilter {
        conditions: filter.conditions.clone(),
        hidden,
    }));
    status
        .navigator
        .get_sheet_nav_mut(&sheet_id)
        .data
        .blocks
        .insert(block_id, place);
    Ok(())
}

/// The sheet rows (0-based) that filters hide. Empty, and cheap to find out,
/// on a sheet without one.
pub fn filtered_rows(nav: &Navigator, sheet_id: SheetId) -> HashSet<usize> {
    let mut out = HashSet::new();
    let Ok(sheet_nav) = nav.get_sheet_nav(&sheet_id) else {
        return out;
    };
    for bp in sheet_nav.data.blocks.values() {
        let Some(f) = bp.filter.as_ref().filter(|f| !f.hidden.is_empty()) else {
            continue;
        };
        let Ok((top, _)) = nav.fetch_normal_cell_idx(&sheet_id, &bp.master) else {
            continue;
        };
        out.extend(
            bp.rows
                .iter()
                .enumerate()
                .filter(|(_, r)| f.hidden.contains(r))
                .map(|(i, _)| top + i),
        );
    }
    out
}

/// The sheets on which filters hide other rows in `after` than in `before`.
pub fn sheets_refiltered(before: &Navigator, after: &Navigator) -> Vec<SheetId> {
    let filtered = |nav: &Navigator| {
        nav.sheet_navs
            .iter()
            .filter(|(_, s)| s.data.blocks.values().any(|b| b.filter.is_some()))
            .map(|(id, _)| *id)
            .collect::<HashSet<_>>()
    };
    let mut sheets = filtered(before);
    sheets.extend(filtered(after));
    sheets.retain(|s| filtered_rows(before, *s) != filtered_rows(after, *s));
    sheets.into_iter().collect()
}

/// The cells whose formulas count only visible rows. Hiding a row changes no
/// cell, so nothing else would tell them to recalculate.
pub fn visibility_formulas(status: &Status) -> Vec<(SheetId, CellId)> {
    let ids: Vec<_> = ["SUBTOTAL", "AGGREGATE"]
        .iter()
        .filter_map(|n| status.func_id_manager.get_id(n).copied())
        .collect();
    fn uses(n: &Node, ids: &[logisheets_base::FuncId]) -> bool {
        let PureNode::Func(f) = &n.pure else {
            return false;
        };
        matches!(&f.op, Operator::Function(id) if ids.contains(id))
            || f.args.iter().any(|a| uses(a, ids))
    }
    status
        .formula_manager
        .formulas
        .iter()
        .filter(|(_, n)| uses(n, &ids))
        .map(|(k, _)| *k)
        .collect()
}

pub fn info(status: &Status, sheet_id: SheetId, block_id: BlockId) -> Option<BlockFilterInfo> {
    let bp = status
        .navigator
        .get_block_place(&sheet_id, &block_id)
        .ok()?;
    let filter = bp.filter.as_ref()?;
    let (_, schema, rows) = records(status, sheet_id, block_id).ok()?;
    let conditions = filter
        .conditions
        .iter()
        .filter_map(|c| {
            Some(BlockFilterCondition {
                field: schema.fetch_field_name(c.col as logisheets_base::BlockFieldId)?,
                op: c.op,
                values: c.values.clone(),
            })
        })
        .collect();
    let now = failing(status, sheet_id, block_id, &rows, &filter.conditions).ok()?;
    let hidden = |r: &RowId| filter.hidden.contains(r);
    Some(BlockFilterInfo {
        conditions,
        shown: rows.iter().filter(|r| !hidden(r)).count(),
        total: rows.len(),
        stale: rows.iter().any(|r| hidden(r) != now.contains(r)),
    })
}

pub fn filters_on(status: &Status, sheet_id: SheetId) -> Vec<SheetFilter> {
    let Ok(sheet_nav) = status.navigator.get_sheet_nav(&sheet_id) else {
        return vec![];
    };
    let mut out: Vec<_> = sheet_nav
        .data
        .blocks
        .iter()
        .filter_map(|(id, bp)| {
            let hidden = &bp.filter.as_ref()?.hidden;
            let (_, schema, rows) = records(status, sheet_id, *id).ok()?;
            Some(SheetFilter {
                block_id: *id,
                name: schema.get_ref_name(),
                shown: rows.iter().filter(|r| !hidden.contains(r)).count(),
                total: rows.len(),
            })
        })
        .collect();
    out.sort_by_key(|f| f.block_id);
    out
}

/// The filter in a line, for a list of changes: `diff <> 0; region = EU, US`.
pub fn describe(status: &Status, sheet_id: SheetId, block_id: BlockId) -> String {
    let Some(info) = info(status, sheet_id, block_id) else {
        return String::new();
    };
    info.conditions
        .iter()
        .map(|c| {
            let values = c
                .values
                .iter()
                .map(|v| if v.is_empty() { "\"\"" } else { v.as_str() })
                .collect::<Vec<_>>()
                .join(", ");
            format!("{} {} {values}", c.field, c.op.row().1)
                .trim_end()
                .to_string()
        })
        .collect::<Vec<_>>()
        .join("; ")
}

/// One distinct value found by [`distinct`], and a row to read its look from.
pub(crate) struct Distinct {
    pub value: String,
    pub number: Option<f64>,
    pub count: usize,
    pub cell: BlockCellId,
}

/// `field`'s distinct values among the records the OTHER fields' conditions
/// let through, so that the lists of two fields narrow each other.
pub(crate) fn distinct(
    status: &Status,
    sheet_id: SheetId,
    block_id: BlockId,
    field: &str,
) -> EngineResult<Vec<Distinct>> {
    let (bp, schema, rows) = records(status, sheet_id, block_id)?;
    let col = schema.resolve_field_id(field).ok_or_else(|| {
        Error::PayloadError(format!("unknown field \"{field}\" in block {block_id}"))
    })? as ColId;
    let others: Vec<_> = bp
        .filter
        .iter()
        .flat_map(|f| f.conditions.iter())
        .filter(|c| c.col != col)
        .cloned()
        .collect();
    let out = failing(status, sheet_id, block_id, &rows, &others)?;

    let mut found: Vec<(Val, Distinct)> = vec![];
    let mut at = std::collections::HashMap::<String, usize>::new();
    for row in rows.into_iter().filter(|r| !out.contains(r)) {
        let cell = BlockCellId { block_id, row, col };
        let v = Val::of(status, sheet_id, cell);
        let value = v.text();
        match at.get(&eq_key(&value)) {
            Some(i) => found[*i].1.count += 1,
            None => {
                at.insert(eq_key(&value), found.len());
                let number = match v {
                    Val::Num(n) => Some(n),
                    _ => None,
                };
                found.push((
                    v,
                    Distinct {
                        value,
                        number,
                        count: 1,
                        cell,
                    },
                ));
            }
        }
    }
    found.sort_by(|(a, _), (b, _)| match (a, b) {
        (Val::Num(x), Val::Num(y)) => x.total_cmp(y),
        _ => a
            .category()
            .cmp(&b.category())
            .then_with(|| a.text().to_lowercase().cmp(&b.text().to_lowercase())),
    });
    Ok(found.into_iter().map(|(_, d)| d).collect())
}

/// Whether another block, or a cell of the sheet's own, stands on a row this
/// block takes.
pub(crate) fn shares_rows(status: &Status, sheet_id: SheetId, block_id: BlockId) -> bool {
    let nav = &status.navigator;
    let span = |bp: &BlockPlace| {
        let (top, _) = nav.fetch_normal_cell_idx(&sheet_id, &bp.master).ok()?;
        Some((top, top + bp.rows.len()))
    };
    let Ok(sheet_nav) = nav.get_sheet_nav(&sheet_id) else {
        return false;
    };
    let blocks = &sheet_nav.data.blocks;
    let Some((top, end)) = blocks.get(&block_id).and_then(span) else {
        return false;
    };
    let overlaps = |bp| span(bp).is_some_and(|(t, e)| t < end && top < e);
    if blocks
        .iter()
        .any(|(id, bp)| *id != block_id && overlaps(bp))
    {
        return true;
    }
    let rows: HashSet<RowId> = (top..end)
        .filter_map(|r| nav.fetch_row_id(&sheet_id, r).ok())
        .collect();
    status.container.data.get(&sheet_id).is_some_and(|s| {
        s.cells.iter().any(|(id, cell)| {
            matches!(id, CellId::NormalCell(c) if rows.contains(&c.row))
                && !matches!(cell.value, CellValue::Blank)
        })
    })
}

/// In the file, rows and columns are the block's own, counted from 0: their
/// ids do not outlive the session. `by_hand` are the hidden records whose rows
/// the user had hidden too — the sheet's own `hidden` flag has to cover both,
/// for Excel's sake, and cannot tell them apart.
pub fn to_xml(bp: &BlockPlace, mut by_hand: impl FnMut(usize) -> bool) -> Option<BlockFilterXml> {
    let f = bp.filter.as_ref()?;
    let hidden: Vec<usize> = bp
        .rows
        .iter()
        .enumerate()
        .filter(|(_, r)| f.hidden.contains(r))
        .map(|(i, _)| i)
        .collect();
    let list = |v: &[usize]| {
        v.iter()
            .map(|i| i.to_string())
            .collect::<Vec<_>>()
            .join(" ")
    };
    let both: Vec<usize> = hidden.iter().copied().filter(|i| by_hand(*i)).collect();
    Some(BlockFilterXml {
        hidden: list(&hidden),
        by_hand: (!both.is_empty()).then(|| list(&both)),
        conditions: f
            .conditions
            .iter()
            .filter_map(|c| {
                Some(BlockFilterConditionXml {
                    col: bp.cols.iter().position(|id| *id == c.col)?,
                    op: c.op.row().0.to_string(),
                    values: c
                        .values
                        .iter()
                        .map(|v| FilterValueXml { value: v.clone() })
                        .collect(),
                })
            })
            .collect(),
    })
}

fn lines(s: &str) -> impl Iterator<Item = usize> + '_ {
    s.split_ascii_whitespace().filter_map(|n| n.parse().ok())
}

/// `None` for a filter this version cannot judge, which then shows every
/// record rather than some it cannot explain.
pub fn from_xml(x: &BlockFilterXml, bp: &BlockPlace) -> Option<BlockFilter> {
    let conditions = x
        .conditions
        .iter()
        .map(|c| {
            let op = FilterOp::from_wire(&c.op)?;
            let values: Vec<_> = c.values.iter().map(|v| v.value.clone()).collect();
            Test::new(op, &values).ok()?;
            Some(Condition {
                col: *bp.cols.get(c.col)?,
                op,
                values,
            })
        })
        .collect::<Option<Vec<_>>>()?;
    (!conditions.is_empty()).then(|| BlockFilter {
        conditions,
        hidden: lines(&x.hidden)
            .filter_map(|i| bp.rows.get(i).copied())
            .collect(),
    })
}

/// The block's rows whose `hidden` flag in the file came from the filter
/// alone, and so is not the user's.
pub fn hidden_by_filter_only(x: &BlockFilterXml) -> Vec<usize> {
    let by_hand: HashSet<usize> = lines(x.by_hand.as_deref().unwrap_or("")).collect();
    lines(&x.hidden).filter(|i| !by_hand.contains(i)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Workbook;
    use crate::edit_action::{
        BindFormSchema, CellInput, CreateBlock, DeleteColsInBlock, EditAction, EditPayload,
        InsertRowsInBlock, PayloadsAction, RemoveBlock, ReorderBlockLines, SchemaFieldSpec,
        SetVisible, StatusCode,
    };

    fn run(wb: &mut Workbook, payloads: Vec<EditPayload>) -> StatusCode {
        wb.handle_action(EditAction::Payloads(PayloadsAction {
            payloads,
            undoable: true,
            init: false,
        }))
        .status
    }

    fn ok(wb: &mut Workbook, payloads: Vec<EditPayload>) {
        let status = run(wb, payloads);
        assert!(matches!(status, StatusCode::Ok(_)), "{status:?}");
    }

    fn input(row: usize, col: usize, content: &str) -> EditPayload {
        EditPayload::CellInput(CellInput {
            sheet_idx: 0,
            row,
            col,
            content: content.to_string(),
        })
    }

    fn cond(field: &str, op: FilterOp, values: &[&str]) -> BlockFilterCondition {
        BlockFilterCondition {
            field: field.to_string(),
            op,
            values: values.iter().map(|v| v.to_string()).collect(),
        }
    }

    fn filter(conditions: Vec<BlockFilterCondition>) -> EditPayload {
        EditPayload::SetBlockFilter(SetBlockFilter {
            sheet_idx: 0,
            block_id: 1,
            conditions,
        })
    }

    fn bind(fields: &[&str]) -> EditPayload {
        EditPayload::BindFormSchema(BindFormSchema {
            ref_name: "orders".to_string(),
            sheet_idx: 0,
            block_id: 1,
            field_from: 0,
            key_idx: 0,
            fields: fields
                .iter()
                .map(|f| SchemaFieldSpec::new(*f, format!("r-{f}")))
                .collect(),
            row: true,
            header_idx: Some(0),
            unique_together: None,
        })
    }

    /// Block 1 at B3: a header, then six orders with `ours`, `theirs` and
    /// `diff`, the last computed. Rows are 0-based: records are rows 3..=8.
    fn orders() -> Workbook {
        let mut wb = Workbook::default();
        let rows = [
            ["id", "ours", "theirs", "diff"],
            ["A1", "10", "10", "=C4-D4"],
            ["A2", "20", "25", "=C5-D5"],
            ["A3", "=0.1+0.2", "0.3", "=C6-D6"],
            ["A4", "5", "", "=NA()"],
            ["A5", "7", "7", "=C8-D8"],
            ["a6", "1", "3", "=C9-D9"],
        ];
        let mut p = vec![EditPayload::CreateBlock(CreateBlock {
            sheet_idx: 0,
            id: 1,
            master_row: 2,
            master_col: 1,
            row_cnt: 7,
            col_cnt: 4,
            owner: None,
            modify_policy: None,
            permissions: None,
            description: None,
            analyzes: None,
            pivot: None,
        })];
        for (r, row) in rows.iter().enumerate() {
            for (c, v) in row.iter().enumerate() {
                p.push(input(r + 2, c + 1, v));
            }
        }
        p.push(bind(&["id", "ours", "theirs", "diff"]));
        ok(&mut wb, p);
        wb
    }

    /// The ids of the records on screen, top to bottom.
    fn shown(wb: &Workbook) -> Vec<String> {
        let ws = wb.get_sheet_by_idx(0).unwrap();
        (3..12)
            .filter(|r| !ws.is_row_hidden(*r))
            .filter_map(|r| match ws.get_value(r, 1).unwrap() {
                crate::Value::Str(s) => Some(s),
                _ => None,
            })
            .collect()
    }

    fn info_of(wb: &Workbook) -> Option<BlockFilterInfo> {
        let ws = wb.get_sheet_by_idx(0).unwrap();
        ws.get_block_info(1).unwrap().filter
    }

    fn number(wb: &Workbook, row: usize, col: usize) -> f64 {
        match wb.get_sheet_by_idx(0).unwrap().get_value(row, col).unwrap() {
            crate::Value::Number(n) => n,
            v => panic!("{v:?}"),
        }
    }

    fn undo(wb: &mut Workbook) {
        wb.handle_action(EditAction::Undo);
    }

    #[test]
    fn only_the_rows_that_differ() {
        let mut wb = orders();
        ok(
            &mut wb,
            vec![filter(vec![cond("diff", FilterOp::NotIn, &["0"])])],
        );
        // The error is a difference too. A3 is one: 5.55e-17 is not 0.
        assert_eq!(shown(&wb), ["A2", "A3", "A4", "a6"]);
        ok(
            &mut wb,
            vec![filter(vec![cond("diff", FilterOp::AbsGt, &["0.005"])])],
        );
        assert_eq!(shown(&wb), ["A2", "A4", "a6"]);
        let info = info_of(&wb).unwrap();
        assert_eq!((info.shown, info.total, info.stale), (3, 6, false));
        let on_sheet = &wb.get_all_sheet_info()[0].filters;
        assert_eq!(on_sheet.len(), 1);
        let f = &on_sheet[0];
        assert_eq!((f.name.as_str(), f.shown, f.total), ("orders", 3, 6));
        // The header is no record, so it stays.
        assert!(!wb.get_sheet_by_idx(0).unwrap().is_row_hidden(2));

        undo(&mut wb);
        assert_eq!(shown(&wb), ["A2", "A3", "A4", "a6"]);
        undo(&mut wb);
        assert_eq!(shown(&wb).len(), 6);
        assert_eq!(info_of(&wb), None);
    }

    #[test]
    fn each_way_to_compare() {
        let mut wb = orders();
        let cases: Vec<(BlockFilterCondition, &[&str])> = vec![
            (cond("id", FilterOp::In, &["a1", "A6"]), &["A1", "a6"]),
            (cond("ours", FilterOp::In, &["0.3", "7.0"]), &["A3", "A5"]),
            (cond("ours", FilterOp::Gt, &["7"]), &["A1", "A2"]),
            (cond("ours", FilterOp::Gte, &["7"]), &["A1", "A2", "A5"]),
            (cond("ours", FilterOp::Lt, &["5"]), &["A3", "a6"]),
            (cond("ours", FilterOp::Lte, &["5"]), &["A3", "A4", "a6"]),
            (
                cond("ours", FilterOp::Between, &["10", "5"]),
                &["A1", "A4", "A5"],
            ),
            (cond("theirs", FilterOp::IsBlank, &[]), &["A4"]),
            (cond("theirs", FilterOp::In, &["", "3"]), &["A4", "a6"]),
            (
                cond("theirs", FilterOp::NotBlank, &[]),
                &["A1", "A2", "A3", "A5", "a6"],
            ),
            (
                cond("id", FilterOp::Contains, &["a"]),
                &["A1", "A2", "A3", "A4", "A5", "a6"],
            ),
            (
                cond("id", FilterOp::NotContains, &["2"]),
                &["A1", "A3", "A4", "A5", "a6"],
            ),
            (cond("id", FilterOp::BeginsWith, &["a6"]), &["a6"]),
            (cond("id", FilterOp::EndsWith, &["5"]), &["A5"]),
            (cond("diff", FilterOp::In, &["#N/A"]), &["A4"]),
        ];
        for (c, want) in cases {
            ok(&mut wb, vec![filter(vec![c.clone()])]);
            assert_eq!(shown(&wb), want, "{c:?}");
        }
        // Every condition has to hold.
        ok(
            &mut wb,
            vec![filter(vec![
                cond("ours", FilterOp::Gt, &["5"]),
                cond("diff", FilterOp::In, &["0"]),
            ])],
        );
        assert_eq!(shown(&wb), ["A1", "A5"]);
    }

    #[test]
    fn dates_are_given_as_dates() {
        assert_eq!(parse_number("2026-01-05"), Some(46027.));
        assert_eq!(parse_number("2026-13-05"), None);
        assert_eq!(parse_number("inf"), None);
    }

    #[test]
    fn what_cannot_be_judged_is_refused_and_changes_nothing() {
        let mut wb = orders();
        for bad in [
            cond("nope", FilterOp::In, &["1"]),
            cond("ours", FilterOp::Gt, &["many"]),
            cond("ours", FilterOp::Gt, &[]),
            cond("ours", FilterOp::Between, &["1"]),
            cond("ours", FilterOp::In, &[]),
        ] {
            let status = run(&mut wb, vec![filter(vec![bad.clone()])]);
            assert!(matches!(status, StatusCode::Err(_)), "{bad:?}");
            assert_eq!(info_of(&wb), None);
        }
    }

    #[test]
    fn judged_on_the_values_the_same_transaction_computes() {
        let mut wb = orders();
        // A1's difference becomes 1 in the very transaction that filters.
        ok(
            &mut wb,
            vec![
                filter(vec![cond("diff", FilterOp::In, &["1"])]),
                input(3, 2, "11"),
            ],
        );
        assert_eq!(shown(&wb), ["A1"]);
    }

    #[test]
    fn hides_records_not_rows() {
        let mut wb = orders();
        ok(
            &mut wb,
            vec![filter(vec![cond("diff", FilterOp::AbsGt, &["0.005"])])],
        );
        // Turned over, the same records show, on other rows.
        ok(
            &mut wb,
            vec![EditPayload::ReorderBlockLines(ReorderBlockLines {
                sheet_idx: 0,
                block_id: 1,
                is_row: true,
                new_order: vec![0, 6, 5, 4, 3, 2, 1],
            })],
        );
        assert_eq!(shown(&wb), ["a6", "A4", "A2"]);
        assert!(!info_of(&wb).unwrap().stale);
        // A new record shows until the filter is applied again.
        ok(
            &mut wb,
            vec![
                EditPayload::InsertRowsInBlock(InsertRowsInBlock {
                    sheet_idx: 0,
                    block_id: 1,
                    start: 1,
                    cnt: 1,
                }),
                input(3, 1, "A7"),
                input(3, 4, "0"),
            ],
        );
        assert_eq!(shown(&wb), ["A7", "a6", "A4", "A2"]);
        let info = info_of(&wb).unwrap();
        assert_eq!((info.shown, info.total, info.stale), (4, 7, true));
        ok(&mut wb, vec![filter(info.conditions)]);
        assert_eq!(shown(&wb), ["a6", "A4", "A2"]);
        // The block gone, its rows come back.
        ok(
            &mut wb,
            vec![EditPayload::RemoveBlock(RemoveBlock {
                sheet_idx: 0,
                id: 1,
            })],
        );
        let ws = wb.get_sheet_by_idx(0).unwrap();
        assert!((0..12).all(|r| !ws.is_row_hidden(r)));
    }

    #[test]
    fn a_condition_goes_with_its_field() {
        let mut wb = orders();
        ok(
            &mut wb,
            vec![filter(vec![cond("theirs", FilterOp::Gt, &["9"])])],
        );
        assert_eq!(shown(&wb), ["A1", "A2"]);
        // A renamed field keeps its condition.
        ok(&mut wb, vec![bind(&["id", "ours", "paid", "diff"])]);
        assert_eq!(info_of(&wb).unwrap().conditions[0].field, "paid");
        ok(
            &mut wb,
            vec![
                EditPayload::DeleteColsInBlock(DeleteColsInBlock {
                    sheet_idx: 0,
                    block_id: 1,
                    start: 2,
                    cnt: 1,
                }),
                bind(&["id", "ours", "diff"]),
            ],
        );
        assert_eq!(shown(&wb).len(), 6);
        assert_eq!(info_of(&wb), None);
    }

    #[test]
    fn subtotal_counts_what_shows() {
        let mut wb = orders();
        let hide = |row, visible| {
            EditPayload::SetVisible(SetVisible {
                is_row: true,
                sheet_idx: 0,
                start: row,
                visible,
            })
        };
        // H1.. : all, not filtered, not hidden at all, the same by AGGREGATE.
        ok(
            &mut wb,
            vec![
                input(0, 7, "=SUM(C4:C9)"),
                input(0, 8, "=SUBTOTAL(9,C4:C9)"),
                input(0, 9, "=SUBTOTAL(109,C4:C9)"),
                input(0, 10, "=AGGREGATE(9,5,C4:C9)"),
                input(0, 11, "=I1*2"),
            ],
        );
        let sums = |wb: &Workbook| (7..12).map(|c| number(wb, 0, c)).collect::<Vec<_>>();
        assert_eq!(sums(&wb), [43.3, 43.3, 43.3, 43.3, 86.6]);
        ok(
            &mut wb,
            vec![filter(vec![cond("ours", FilterOp::Gt, &["5"])])],
        );
        assert_eq!(sums(&wb), [43.3, 37., 37., 37., 74.]);
        ok(&mut wb, vec![hide(3, false)]);
        assert_eq!(sums(&wb), [43.3, 37., 27., 27., 74.]);
        ok(&mut wb, vec![filter(vec![])]);
        // The row hidden by hand stays hidden.
        assert_eq!(sums(&wb), [43.3, 43.3, 33.3, 33.3, 86.6]);
        assert_eq!(shown(&wb), ["A2", "A3", "A4", "A5", "a6"]);
        ok(&mut wb, vec![hide(3, true)]);
        assert_eq!(sums(&wb), [43.3, 43.3, 43.3, 43.3, 86.6]);
    }

    #[test]
    fn survives_a_save_apart_from_rows_hidden_by_hand() {
        let mut wb = orders();
        let hide = |row| {
            EditPayload::SetVisible(SetVisible {
                is_row: true,
                sheet_idx: 0,
                start: row,
                visible: false,
            })
        };
        // Row 3 (A1) is hidden twice over, row 4 (A2) by hand only.
        ok(
            &mut wb,
            vec![
                hide(3),
                hide(4),
                filter(vec![cond("diff", FilterOp::AbsGt, &["0.005"])]),
            ],
        );
        assert_eq!(shown(&wb), ["A4", "a6"]);
        let saved = wb.save().unwrap();

        // Excel, which knows no block, sees every one of them hidden.
        let raw = logisheets_workbook::workbook::Wb::from_file(&saved).unwrap();
        let sheet = raw.xl.worksheets.values().next().unwrap();
        let mut last = 0;
        let hidden: Vec<u32> = sheet
            .worksheet_part
            .sheet_data
            .rows
            .iter()
            .filter_map(|r| {
                last = r.r.unwrap_or(last + 1);
                r.hidden.then_some(last)
            })
            .collect();
        assert_eq!(hidden, [4, 5, 6, 8]);

        let mut again = Workbook::from_file(&saved, "f.xlsx".to_string()).unwrap();
        assert_eq!(shown(&again), ["A4", "a6"]);
        let info = info_of(&again).unwrap();
        assert_eq!(info.conditions, info_of(&wb).unwrap().conditions);
        assert_eq!((info.shown, info.stale), (3, false));
        ok(&mut again, vec![filter(vec![])]);
        assert_eq!(shown(&again), ["A3", "A4", "A5", "a6"]);
    }

    #[test]
    fn values_to_choose_from() {
        let mut wb = orders();
        let list = |wb: &Workbook, field: &str, limit: usize| {
            let ws = wb.get_sheet_by_idx(0).unwrap();
            let v = ws.get_block_filter_values(1, field, limit).unwrap();
            let values: Vec<_> = v.values.into_iter().map(|v| (v.value, v.count)).collect();
            (values, v.truncated, v.shares_rows)
        };
        let pairs = |v: &[(&str, usize)]| -> Vec<(String, usize)> {
            v.iter().map(|(s, n)| (s.to_string(), *n)).collect()
        };
        let theirs = pairs(&[
            ("0.3", 1),
            ("3", 1),
            ("7", 1),
            ("10", 1),
            ("25", 1),
            ("", 1),
        ]);
        assert_eq!(list(&wb, "theirs", 100), (theirs.clone(), false, false));
        assert_eq!(list(&wb, "theirs", 2), (theirs[..2].to_vec(), true, false));
        // Another field's condition narrows the list; its own does not.
        ok(
            &mut wb,
            vec![filter(vec![cond("ours", FilterOp::Gte, &["10"])])],
        );
        assert_eq!(list(&wb, "theirs", 9).0, pairs(&[("10", 1), ("25", 1)]));
        assert_eq!(list(&wb, "ours", 9).0.len(), 6);
        // A note beside the block would go with its row.
        ok(&mut wb, vec![input(5, 9, "note")]);
        assert!(list(&wb, "ours", 9).2);
    }
}
