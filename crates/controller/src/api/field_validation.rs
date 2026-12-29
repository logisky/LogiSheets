//! Ask, before writing, whether a value would violate a block field's
//! validation rule.
//!
//! The rule itself is already live: a field with a `validation_formula` gets a
//! `ShadowKind::Validation` shadow per record, wired into the dependency graph
//! with `#PLACEHOLDER` bound to the cell it guards, and readers use its value
//! to draw the warning marker. That is a verdict on the value the cell *has*.
//!
//! [`BlockOp::OverrideValidation`](crate::edit_action::BlockOp) needs the
//! verdict on a value the cell does not have yet — the host has to know whether
//! the write it is about to allow is a violating one *before* it happens, or
//! the only way to refuse would be to write and then undo.
//!
//! So this evaluates the shadow's existing AST against a proposed value: swap
//! the value into the container, run the calculator on that one node, put the
//! old value back. Nothing is registered, nothing is dirtied, and no history
//! entry is made — the workbook is unchanged when this returns. Re-using the
//! shadow's AST (rather than re-parsing the template) also means the answer
//! cannot drift from what the marker will say once the write lands.

use std::collections::{HashMap, HashSet};

use gents_derives::TS;
use logisheets_base::{Addr, CellId, CellValue, SheetId, TextId, errors::BasicError};

// NB: do not `use crate::errors::Result` here — the local alias would shadow
// `std::result::Result` and break the serde impls the `TS` derive generates for
// `FieldValidationVerdict` (the same trap `sort_block` documents). Reference it
// fully-qualified in the signature instead.
use crate::{
    calc_engine::calculator::{calc_vertex::CalcValue, calc_vertex::Value, calculator::calc},
    cell::Cell,
    connectors::CalcConnector,
    errors::Error,
    sid_assigner::ShadowKind,
};

use super::Workbook;

/// What a proposed write would do to a cell's validation rule.
#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "field_validation_verdict.ts", rename_all = "camelCase")]
pub struct FieldValidationVerdict {
    /// `false` when the cell has no validation rule at all — the other two
    /// fields are then meaningless and the caller has nothing to gate on.
    pub has_rule: bool,
    /// `true` when the proposed value fails the rule. Only meaningful when
    /// `has_rule`.
    pub violates: bool,
    /// The rule's raw template, so a refusal can say what was expected.
    /// Empty when the field carries no rule.
    pub rule: String,
}

/// A write that lands before the one being judged, in the same transaction.
///
/// A transaction is applied in order, so a later write's rule must see the
/// earlier ones: one paste that adds a person to a staff table and names them
/// in a posts table is valid as a whole, but judged against the workbook as it
/// was before the paste, the name looks unknown and the write is refused.
///
/// Only plain values are applied. A formula or a structural payload (inserted
/// rows, a moved block) is not simulated, and cells computed FROM these writes
/// keep their old values for the length of the check.
#[derive(Debug, Clone, Default, TS)]
#[ts(file_name = "earlier_cell_write.ts", rename_all = "camelCase")]
pub struct EarlierCellWrite {
    pub sheet_idx: usize,
    /// Sheet-absolute, like the cell being judged.
    pub row: usize,
    pub col: usize,
    pub content: String,
}

/// How a computed validation result is read as a verdict.
///
/// Mirrors `interpretValidation` in `logisheets-core` deliberately: a rule is
/// satisfied when it evaluates truthy, and an error (`#VALUE!`, `#NAME?`, a
/// rule that cannot resolve) counts as a violation rather than as a pass — a
/// rule nobody can evaluate is not a rule anybody has met. A blank result is
/// treated as passing, so an optional field is not flagged for being empty.
fn scalar_violates(v: &Value) -> bool {
    match v {
        Value::Boolean(b) => !*b,
        Value::Number(n) => *n == 0.0,
        Value::Error(_) => true,
        Value::Blank => false,
        Value::Text(_) => false,
    }
}

fn violates(value: &CalcValue) -> bool {
    match value {
        CalcValue::Scalar(v) => scalar_violates(v),
        // A rule that yields a range or a union is malformed for this purpose;
        // judge it on its first element rather than silently passing, which
        // would let a broken rule read as "everything is fine".
        CalcValue::Range(m) => match m.visit(0, 0) {
            Ok(v) => scalar_violates(v),
            Err(v) => scalar_violates(&v),
        },
        CalcValue::Cube(_) => true,
        CalcValue::Union(parts) => parts.first().map(|p| violates(p)).unwrap_or(false),
    }
}

impl Workbook {
    /// Whether writing `proposed` into the cell at (`row`, `col`) would break
    /// its field's validation rule.
    ///
    /// Returns `has_rule: false` — never an error — for every cell that is not
    /// a validated block cell: cells outside a block, fields with no rule, and
    /// rows whose shadow has not been installed yet. A caller gating a write
    /// wants one question answered, and "there is nothing to check here" is an
    /// answer, not a failure.
    pub fn check_field_validation(
        &mut self,
        sheet_idx: usize,
        row: usize,
        col: usize,
        proposed: String,
    ) -> std::result::Result<FieldValidationVerdict, Error> {
        self.check_field_validation_after(sheet_idx, row, col, proposed, &[])
    }

    /// [`check_field_validation`](Self::check_field_validation), judged as if
    /// `earlier` had already been written — what a host gating a whole
    /// transaction needs for every write after the first. See
    /// [`EarlierCellWrite`] for what is and is not simulated.
    pub fn check_field_validation_after(
        &mut self,
        sheet_idx: usize,
        row: usize,
        col: usize,
        proposed: String,
        earlier: &[EarlierCellWrite],
    ) -> std::result::Result<FieldValidationVerdict, Error> {
        let sheet_id = self
            .controller
            .status
            .sheet_info_manager
            .get_sheet_id(sheet_idx)
            .ok_or(BasicError::SheetIdxExceed(sheet_idx))?;

        let cell_id = self
            .controller
            .status
            .navigator
            .fetch_cell_id(&sheet_id, row, col)?;
        let CellId::BlockCell(bcid) = cell_id else {
            return Ok(FieldValidationVerdict::default());
        };

        // The EFFECTIVE rule — what the field's declaration implies ANDed with
        // what its author wrote — because that is what the shadow evaluates.
        // Reporting the stored template alone would let a refusal cite a
        // narrower rule than the one it enforced, and a required-only field
        // would report no rule at all while still refusing the write.
        let place = self
            .controller
            .status
            .navigator
            .get_block_place(&sheet_id, &bcid.block_id)
            .ok();
        let analysis = place.and_then(|bp| {
            Some(crate::block_manager::analysis::AnalysisTarget {
                source: bp.analyzes?,
                pivot: bp.pivot.as_ref(),
            })
        });
        let Some(rule) = crate::block_manager::derived_rules::effective_validation(
            &self.controller.status.block_schema_manager,
            &self.controller.status.enum_set_manager,
            sheet_id,
            &bcid,
            analysis,
        ) else {
            return Ok(FieldValidationVerdict::default());
        };

        // The shadow carries the rule already substituted for this record —
        // its `#FIELD` siblings and `#KEY` resolved against this row. Without
        // one there is nothing to evaluate; that happens only in the window
        // between a bind and the calc pass, so report the rule but no verdict
        // rather than guessing at one.
        let unknown = FieldValidationVerdict {
            has_rule: true,
            violates: false,
            rule: rule.clone(),
        };
        let Some(eid) =
            self.controller
                .sid_assigner
                .find_shadow_id(sheet_id, cell_id, ShadowKind::Validation)
        else {
            return Ok(unknown);
        };
        let Some(ast) = self
            .controller
            .status
            .formula_manager
            .formulas
            .get(&(sheet_id, CellId::EphemeralCell(eid)))
            .cloned()
        else {
            return Ok(unknown);
        };

        // Earlier writes to this very cell are superseded by `proposed`; any
        // that cannot be placed (a bad sheet, a cell that does not exist) are
        // skipped rather than failing the question.
        let mut pending = Vec::with_capacity(earlier.len() + 1);
        for w in earlier {
            let Some(sid) = self
                .controller
                .status
                .sheet_info_manager
                .get_sheet_id(w.sheet_idx)
            else {
                continue;
            };
            let Ok(cid) = self
                .controller
                .status
                .navigator
                .fetch_cell_id(&sid, w.row, w.col)
            else {
                continue;
            };
            if sid == sheet_id && cid == cell_id {
                continue;
            }
            pending.push((sid, cid, w.content.clone()));
        }
        pending.push((sheet_id, cell_id, proposed));
        let violated = self.eval_against_all(sheet_id, cell_id, pending, &ast);
        Ok(FieldValidationVerdict {
            has_rule: true,
            violates: violated,
            rule,
        })
    }

    /// Evaluate `ast` with `cell_id` temporarily holding `proposed`, then put
    /// the cell back exactly as it was.
    ///
    /// The restore is unconditional and covers the "cell had no entry" case
    /// too: a validated-but-empty cell has nothing in the container, and
    /// leaving a blank one behind would turn a question into an edit.
    pub(crate) fn eval_against(
        &mut self,
        sheet_id: SheetId,
        cell_id: CellId,
        proposed: String,
        ast: &logisheets_parser::ast::Node,
    ) -> bool {
        self.eval_against_all(sheet_id, cell_id, vec![(sheet_id, cell_id, proposed)], ast)
    }

    /// Evaluate `ast` (anchored at `cell_id`) with every cell in `writes`
    /// temporarily holding its value, applied in order, then put each back
    /// exactly as it was — in reverse, so a cell written twice ends up with
    /// its original and not with an intermediate value.
    fn eval_against_all(
        &mut self,
        sheet_id: SheetId,
        cell_id: CellId,
        writes: Vec<(SheetId, CellId, String)>,
        ast: &logisheets_parser::ast::Node,
    ) -> bool {
        let status = &mut self.controller.status;
        let mut saved: Vec<(SheetId, CellId, Option<Cell>)> = Vec::with_capacity(writes.len());
        for (sid, cid, content) in writes {
            let value = {
                let text_ids = &mut status.text_id_manager;
                CellValue::from_string(content, &mut |t| -> TextId {
                    text_ids.get_or_register_id(t)
                })
            };
            saved.push((sid, cid, status.container.get_cell(sid, &cid).cloned()));
            status.container.update_value(sid, cid, value);
        }

        let (row, col) = status
            .navigator
            .fetch_cell_idx(&sheet_id, &cell_id)
            .unwrap_or((0, 0));

        let mut dirty_next: imbl::HashSet<(SheetId, CellId)> = imbl::HashSet::new();
        let mut calc_cells: HashSet<(SheetId, CellId)> = HashSet::new();
        let mut async_func_manager = crate::async_func_manager::AsyncFuncManager::default();
        let async_funcs: HashSet<String> = HashSet::new();

        let value = {
            let mut connector = CalcConnector {
                range_manager: &status.range_manager,
                cube_manager: &status.cube_manager,
                navigator: &mut status.navigator,
                container: &mut status.container,
                ext_links: &mut status.external_links_manager,
                text_id_manager: &mut status.text_id_manager,
                func_id_manager: &status.func_id_manager,
                sheet_id_manager: &status.sheet_id_manager,
                names_storage: HashMap::new(),
                cells_storage: HashMap::new(),
                sheet_pos_manager: &status.sheet_info_manager,
                async_func_manager: &mut async_func_manager,
                async_funcs: &async_funcs,
                active_sheet: sheet_id,
                curr_addr: Addr { row, col },
                dirty_cells_in_next_run: &mut dirty_next,
                calc_cells: &mut calc_cells,
                block_range_cache: Default::default(),
                range_value_cache: Default::default(),
                block_key_index: Default::default(),
                filtered_rows: Default::default(),
                block_schema_manager: &status.block_schema_manager,
                formula_manager: &status.formula_manager,
                name_id_manager: &status.name_id_manager,
                ext_ref_manager: &status.ext_ref_manager,
            };
            calc(ast, &mut connector)
        };

        for (sid, cid, before) in saved.into_iter().rev() {
            match before {
                Some(cell) => status.container.add_cell(sid, cid, cell),
                None => {
                    status.container.remove_cell(sid, &cid);
                }
            }
        }

        violates(&value)
    }
}
