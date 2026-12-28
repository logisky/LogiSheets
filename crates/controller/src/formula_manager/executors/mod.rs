mod input_formula;

pub(crate) use input_formula::get_all_vertices_from_ast;

use std::collections::HashSet;

pub use input_formula::{
    add_ast_node, convert_cells_to_block, input_block_cell_shadow_template,
    input_block_cell_template, input_block_formula, input_ephemeral_formula, input_formula,
    rebuild_range_deps, remove_block_formula, remove_block_formulas, remove_ephemeral_formula,
    remove_formula,
};
use logisheets_base::{
    BlockId, BlockRange, CellId, CubeId, Range, RangeId, SheetId, errors::BasicError,
};

use crate::a1_refs::shift_formula;
use crate::block_manager::schema_manager::schema::BlockCellRole;
use crate::{Error, edit_action::EditPayload};

use super::{FormulaManager, Vertex, ctx::FormulaExecCtx};

pub struct FormulaExecutor {
    pub manager: FormulaManager,
    pub dirty_vertices: HashSet<Vertex>,
    pub dirty_ranges: HashSet<(SheetId, RangeId)>,
    /// Blocks whose structure changed (bind/rebind, row or field added/removed).
    /// These translate into `Vertex::BlockAll(sheet, block)` dirty entries.
    pub dirty_blocks: HashSet<(SheetId, BlockId)>,
    pub dirty_cubes: HashSet<CubeId>,
    /// The cell an input wrote (see `RangeExecutor::trigger`).
    pub trigger: Option<(SheetId, Range)>,
    /// Ephemeral (shadow) cells whose formula was just removed — e.g. a
    /// per-field validation/editability rule cleared to `None`. Removing the
    /// formula only detaches it from the dep graph; the shadow's last computed
    /// value lingers in the container (the calc engine never revisits a
    /// formula-less cell). Readers that key off shadow-id existence would keep
    /// surfacing that stale warning / lock, so the controller purges these from
    /// the container after formula execution.
    pub ephemeral_shadows_cleared: HashSet<(SheetId, CellId)>,
}

/// True when the cell at `(row, col)` is a block cell whose field carries a
/// value-formula template. The template owns that cell, so user-facing write
/// payloads have to leave it alone.
fn is_templated_at<C: FormulaExecCtx>(
    ctx: &mut C,
    sheet_idx: usize,
    row: usize,
    col: usize,
) -> Result<bool, Error> {
    let sheet = ctx
        .fetch_sheet_id_by_index(sheet_idx)
        .map_err(|l| BasicError::SheetIdxExceed(l))?;
    match ctx.fetch_cell_id(&sheet, row, col) {
        Ok(CellId::BlockCell(bcid)) => Ok(ctx.is_block_cell_templated(sheet, &bcid)),
        _ => Ok(false),
    }
}

impl FormulaExecutor {
    pub fn execute<C: FormulaExecCtx>(
        self,
        payload: EditPayload,
        ctx: &mut C,
    ) -> Result<Self, Error> {
        let executor = match payload {
            EditPayload::CellInput(mut cell_input) => {
                // A cell in a field with a value-formula template is
                // engine-owned. `CellInput` is the grid's write path, so
                // this is where a person typing lands: refuse both a plain
                // value (which would be overwritten on the next recalc
                // anyway) and a literal `=formula` (which would silently
                // replace the field's template for this one row). Crafts
                // that genuinely want the per-row escape hatch still have
                // it through `BlockInput`.
                if is_templated_at(ctx, cell_input.sheet_idx, cell_input.row, cell_input.col)? {
                    return Ok(self);
                }
                if cell_input.content.starts_with("=") {
                    let formula = cell_input.content.split_off(1);
                    input_formula(
                        self,
                        cell_input.sheet_idx,
                        cell_input.row,
                        cell_input.col,
                        formula,
                        ctx,
                    )
                } else {
                    // Plain value overwriting whatever was here. If the
                    // cell previously held a formula, drop it — otherwise
                    // the next recalc re-evaluates the stale formula and
                    // overwrites the value the user just typed, making
                    // numeric/text input over a formula cell appear to
                    // silently do nothing.
                    let sheet = ctx
                        .fetch_sheet_id_by_index(cell_input.sheet_idx)
                        .map_err(|l| BasicError::SheetIdxExceed(l))?;
                    match ctx.fetch_cell_id(&sheet, cell_input.row, cell_input.col) {
                        Ok(cell_id) if self.manager.formulas.contains_key(&(sheet, cell_id)) => {
                            remove_formula(
                                self,
                                cell_input.sheet_idx,
                                cell_input.row,
                                cell_input.col,
                                ctx,
                            )
                        }
                        _ => Ok(self),
                    }
                }
            }
            EditPayload::EphemeralCellInput(mut ephemeral_cell_input) => {
                let formula = ephemeral_cell_input.content.split_off(1);
                input_ephemeral_formula(
                    self,
                    ephemeral_cell_input.sheet_idx,
                    ephemeral_cell_input.id,
                    formula,
                    ctx,
                )
            }
            EditPayload::EphemeralCellRemove(p) => {
                remove_ephemeral_formula(self, p.sheet_idx, p.id, ctx)
            }
            EditPayload::BlockInput(p) => {
                // If the player wrote a literal formula (`=…`) into this
                // block cell, register it directly. This is the
                // per-cell escape hatch from field-level value-formula
                // templates: when only a few rows of a column need a
                // formula and the rest are plain values, you don't have
                // to fold every row's logic into a single templated
                // expression — just blockInput `=…` on the cells that
                // need it.
                //
                // Otherwise (no `=` prefix), fall through to the
                // templated-field path: if the cell sits in a field
                // with a schema-level valueFormula, that template is
                // materialized. A non-templated cell takes the plain
                // value from the container path; any formula it held is
                // dropped here, or the next recalc would overwrite the
                // value just written (the same reason `CellInput` drops it).
                if let Some(formula) = p.input.strip_prefix('=') {
                    input_block_formula(
                        self,
                        p.sheet_idx,
                        p.block_id,
                        p.row,
                        p.col,
                        formula.to_string(),
                        ctx,
                    )
                } else {
                    let sheet = ctx
                        .fetch_sheet_id_by_index(p.sheet_idx)
                        .map_err(|l| BasicError::SheetIdxExceed(l))?;
                    let bcid = ctx.fetch_block_cell_id(&sheet, &p.block_id, p.row, p.col)?;
                    if ctx.is_block_cell_templated(sheet, &bcid) {
                        input_block_cell_template(self, p.sheet_idx, p.block_id, p.row, p.col, ctx)
                    } else {
                        remove_block_formula(self, p.sheet_idx, p.block_id, p.row, p.col, ctx)
                    }
                }
            }
            EditPayload::InsertRowsInBlock(p) => {
                // Newly inserted rows start blank. For each (new row × field)
                // we materialize three engine-managed templates:
                //   1. value_formula        → written as the cell's main
                //                              formula
                //   2. validation_formula   → installed on the cell's
                //                              ShadowKind::Validation shadow
                //                              (drives the red-marker UX)
                //   3. editability_formula  → installed on the cell's
                //                              ShadowKind::UserEditable
                //                              shadow (drives the host
                //                              permission gate)
                //
                // Free-form cells (no template) are no-ops inside each
                // helper so the loop stays simple. Block size at this
                // point reflects the post-insert state — navigator runs
                // before formula_manager.
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(p.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                let (_, col_cnt) = ctx
                    .get_block_size(sheet_id, p.block_id)
                    .map_err(|e: BasicError| -> Error { e.into() })?;
                let mut exec = self;
                for r in p.start..(p.start + p.cnt as usize) {
                    for c in 0..col_cnt {
                        exec = input_block_cell_template(exec, p.sheet_idx, p.block_id, r, c, ctx)?;
                        exec = input_block_cell_shadow_template(
                            exec,
                            p.sheet_idx,
                            p.block_id,
                            r,
                            c,
                            crate::sid_assigner::ShadowKind::Validation,
                            ctx,
                        )?;
                        exec = input_block_cell_shadow_template(
                            exec,
                            p.sheet_idx,
                            p.block_id,
                            r,
                            c,
                            crate::sid_assigner::ShadowKind::UserEditable,
                            ctx,
                        )?;
                    }
                }
                Ok(exec)
            }
            EditPayload::UpsertFieldFormulas(p) => {
                // The schema_manager executor has already swapped in the
                // new per-field rules. Re-walk every (row × col) and
                // re-materialize all three template kinds — that way a
                // template change (or clear) propagates uniformly to
                // every existing row. Free-form / template-absent paths
                // no-op inside the helpers.
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(p.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                let (row_cnt, col_cnt) = ctx
                    .get_block_size(sheet_id, p.block_id)
                    .map_err(|e: BasicError| -> Error { e.into() })?;
                let mut exec = self;
                for r in 0..row_cnt {
                    for c in 0..col_cnt {
                        exec = input_block_cell_template(exec, p.sheet_idx, p.block_id, r, c, ctx)?;
                        exec = input_block_cell_shadow_template(
                            exec,
                            p.sheet_idx,
                            p.block_id,
                            r,
                            c,
                            crate::sid_assigner::ShadowKind::Validation,
                            ctx,
                        )?;
                        exec = input_block_cell_shadow_template(
                            exec,
                            p.sheet_idx,
                            p.block_id,
                            r,
                            c,
                            crate::sid_assigner::ShadowKind::UserEditable,
                            ctx,
                        )?;
                    }
                }
                Ok(exec)
            }
            EditPayload::BindFormSchema(p) => {
                // The bind itself happens in the schema_manager
                // executor (earlier in the pass order). By the time we
                // land here the schema is in place AND the block's rows
                // already exist (from a prior CreateBlock). For each
                // (row × col) install value / validation / editability
                // templates declared on the schema; absent templates
                // no-op.
                let sheet_id = ctx
                    .fetch_sheet_id_by_index(p.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                let (row_cnt, col_cnt) = ctx
                    .get_block_size(sheet_id, p.block_id)
                    .map_err(|e: BasicError| -> Error { e.into() })?;
                let mut exec = self;
                for r in 0..row_cnt {
                    for c in 0..col_cnt {
                        exec = input_block_cell_template(exec, p.sheet_idx, p.block_id, r, c, ctx)?;
                        exec = input_block_cell_shadow_template(
                            exec,
                            p.sheet_idx,
                            p.block_id,
                            r,
                            c,
                            crate::sid_assigner::ShadowKind::Validation,
                            ctx,
                        )?;
                        exec = input_block_cell_shadow_template(
                            exec,
                            p.sheet_idx,
                            p.block_id,
                            r,
                            c,
                            crate::sid_assigner::ShadowKind::UserEditable,
                            ctx,
                        )?;
                    }
                }
                // Any block that ANALYSES this one has generated formulas that
                // name this block's fields as runtime strings. Re-binding here
                // may have renamed or dropped one of them, and nothing else
                // would re-materialize the analysis — its formula would keep
                // naming a field that no longer exists, which a `BLOCKREFS`
                // resolves to nothing rather than an error. So regenerate
                // them. See `design/block-analysis.md` §4.
                for analysis in ctx.analyzed_by(sheet_id, p.block_id) {
                    let Ok((a_rows, a_cols)) = ctx.get_block_size(sheet_id, analysis) else {
                        continue;
                    };
                    for r in 0..a_rows {
                        for c in 0..a_cols {
                            exec =
                                input_block_cell_template(exec, p.sheet_idx, analysis, r, c, ctx)?;
                        }
                    }
                }
                Ok(exec)
            }
            EditPayload::ConvertBlock(p) => convert_cells_to_block(
                self,
                p.sheet_idx,
                p.id,
                p.master_row,
                p.master_col,
                p.row_cnt,
                p.col_cnt,
                ctx,
            ),
            EditPayload::ReproduceCells(p) => {
                let sheet_idx = p.sheet_idx;
                let sheet = ctx
                    .fetch_sheet_id_by_index(sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                let mut exec = self;
                for (row, col, cell) in p.placed()? {
                    // As for `CellInput`: the container skipped it too.
                    if is_templated_at(ctx, sheet_idx, row, col)? {
                        continue;
                    }
                    // `trigger` names one cell only, and here every written
                    // cell has readers to recalculate.
                    let cell_id = ctx.fetch_cell_id(&sheet, row, col)?;
                    let range = Range::from(cell_id);
                    if let Some(id) = ctx.lookup_range_id(sheet, &range) {
                        exec.dirty_vertices.insert(Vertex::Range(sheet, id));
                    }
                    dirty_block_nodes(&mut exec.dirty_vertices, sheet, &range, ctx);
                    if let Some(formula) = cell.formula {
                        let from = cell.coordinate;
                        let formula = shift_formula(
                            &formula,
                            row as i32 - from.row as i32,
                            col as i32 - from.col as i32,
                        );
                        exec = input_formula(exec, sheet_idx, row, col, formula, ctx)?;
                        continue;
                    }
                    if exec.manager.formulas.contains_key(&(sheet, cell_id)) {
                        exec = remove_formula(exec, sheet_idx, row, col, ctx)?;
                    }
                }
                Ok(exec)
            }
            EditPayload::CellClear(p) => {
                // Clearing a templated cell must not strip the field's
                // formula off that row — the container drops the clear too.
                if is_templated_at(ctx, p.sheet_idx, p.row, p.col)? {
                    return Ok(self);
                }
                remove_formula(self, p.sheet_idx, p.row, p.col, ctx)
            }
            EditPayload::RemoveBlock(p) => {
                let sheet = ctx
                    .fetch_sheet_id_by_index(p.sheet_idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                remove_block_formulas(self, sheet, p.id, ctx)
            }
            EditPayload::DeleteSheet(p) => {
                // Runs before the sheet list drops the sheet, so the index
                // still names it.
                let sheet = ctx
                    .fetch_sheet_id_by_index(p.idx)
                    .map_err(|l| BasicError::SheetIdxExceed(l))?;
                let mut exec = self;
                exec.manager.remove_sheet(sheet);
                Ok(exec)
            }
            EditPayload::CreateLink(_) => {
                // Creating a link remaps existing formulas' ranges to the block
                // (in the range executor). Their dependency edges were built
                // against the OLD literal cells, so rebuild them now — this adds
                // the block-field / block-all edges via `get_range_deps`, so the
                // formulas track the record column as the block grows.
                let mut exec = self;
                rebuild_range_deps(&mut exec.manager, ctx);
                Ok(exec)
            }
            _ => Ok(self),
        }?;
        let FormulaExecutor {
            mut manager,
            mut dirty_vertices,
            dirty_ranges,
            dirty_blocks,
            dirty_cubes,
            trigger,
            ephemeral_shadows_cleared,
        } = executor;

        // The written cell's own vertex. Registered only when an edge has to
        // start from it: when a multi-cell range or a cube around it was
        // dirtied (they then depend on the cell, as before), or for a shadow
        // cell. Otherwise it is looked up: a cell no formula reads and no
        // formula sits in has no vertex, and nothing to dirty.
        let trigger_vertex = trigger.and_then(|(sheet, range)| {
            let needs_edge = !dirty_ranges.is_empty() || !dirty_cubes.is_empty();
            let id = if needs_edge || matches!(range, Range::Ephemeral(_)) {
                Some(ctx.fetch_range_id(&sheet, &range))
            } else {
                ctx.lookup_range_id(sheet, &range)
            };
            id.map(|id| Vertex::Range(sheet, id))
        });
        if let Some(v) = &trigger_vertex {
            dirty_vertices.insert(v.clone());
        }
        if let Some((sheet, range)) = trigger {
            dirty_block_nodes(&mut dirty_vertices, sheet, &range, ctx);
        }

        dirty_ranges
            .into_iter()
            .map(|(s, r)| Vertex::Range(s, r))
            .for_each(|v| {
                if let Some(t) = &trigger_vertex {
                    manager.graph.add_dep(v, t.clone());
                } else {
                    dirty_vertices.insert(v);
                }
            });
        dirty_cubes
            .into_iter()
            .map(|r| Vertex::Cube(r))
            .for_each(|v| {
                if let Some(t) = &trigger_vertex {
                    manager.graph.add_dep(v, t.clone());
                } else {
                    dirty_vertices.insert(v);
                }
            });

        // Structural block changes dirty BlockAll. We don't enumerate Block
        // / BlockKey here because BlockAll already covers any formula that
        // depends on this block.
        for (sheet, block) in dirty_blocks {
            dirty_vertices.insert(Vertex::BlockAll(sheet, block));
        }

        Ok(FormulaExecutor {
            manager,
            dirty_vertices,
            trigger,
            dirty_cubes: Default::default(),
            dirty_ranges: Default::default(),
            dirty_blocks: Default::default(),
            ephemeral_shadows_cleared,
        })
    }
}

/// A block-cell write must also dirty the virtual node(s) for that block:
/// BlockRef formulas don't have edges into the underlying single-cell range.
/// We always dirty `BlockAll` on top of the more specific node because:
///   * `BLOCKREFS` (Multi) depends only on BlockAll/BlockKey (the parser can't
///     know which fields the runtime `field_condition` will pick), so a
///     field-cell change must reach it via BlockAll.
///   * Over-invalidation is fine; the topo sort still only re-runs formulas
///     that subscribed.
fn dirty_block_nodes<C: FormulaExecCtx>(
    dirty_vertices: &mut HashSet<Vertex>,
    sheet: SheetId,
    range: &Range,
    ctx: &C,
) {
    let Range::Block(BlockRange::Single(bcid)) = range else {
        return;
    };
    match ctx.block_cell_role(sheet, bcid) {
        BlockCellRole::Field(field_id) => {
            dirty_vertices.insert(Vertex::Block(sheet, bcid.block_id, field_id));
            dirty_vertices.insert(Vertex::BlockAll(sheet, bcid.block_id));
        }
        BlockCellRole::Key => {
            dirty_vertices.insert(Vertex::BlockKey(sheet, bcid.block_id));
            dirty_vertices.insert(Vertex::BlockAll(sheet, bcid.block_id));
        }
        // A header cell holds a field NAME. Nothing subscribes to it:
        // `BLOCKREFS` filters on names as they are declared on the schema,
        // never on what a cell of the block happens to say, so changing this
        // cell changes no formula's answer.
        BlockCellRole::Header => {}
        BlockCellRole::None => {}
    }
}
