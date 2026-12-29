use std::collections::{HashMap, HashSet};

use logisheets_base::{
    Addr, BlockId, BlockRange, CellId, CubeId, NormalRange, Range, RangeId, SheetId,
    errors::BasicError,
};

use crate::{
    Error,
    async_func_manager::AsyncFuncManager,
    block_manager::enum_manager::executor::EnumSetExecutor,
    block_manager::field_manager::executor::FieldRenderExecutor,
    block_manager::schema_manager::executor::BlockSchemaExecutor,
    calc_engine::CalcEngine,
    cell_attachments::executor::CellAttachmentsExecutor,
    chart_manager::ChartExecutor,
    checkpoint_manager::CheckpointManager,
    conditional_formatting_manager::executor::ConditionalFormattingExecutor,
    connectors::{
        BlockSchemaConnector, CalcConnector, CellAttachmentsConnector, ContainerConnector,
        CubeConnector, ExclusiveConnector, FormulaConnector, NavigatorConnector, RangeConnector,
        SheetInfoConnector,
    },
    container::ContainerExecutor,
    cube_manager::executors::CubeExecutor,
    edit_action::{EditPayload, PayloadsAction, SheetRename},
    exclusive::executor::ExclusiveManagerExecutor,
    formula_manager::{FormulaExecutor, Vertex},
    image_manager::ImageExecutor,
    navigator::{NavExecutor, Navigator},
    range_manager::RangeExecutor,
    range_manager::block_lines::{LineChange, follow_block_lines},
    settings::CalcConfig,
    sid_assigner::ShadowIdAssigner,
    version_manager::VersionManager,
    workbook::sheet_info_manager::SheetInfoManager,
};

use super::StepMeta;
use super::status::Status;

pub struct Executor<'a> {
    pub status: Status,
    pub sid_assigner: &'a mut ShadowIdAssigner,
    pub version_manager: &'a mut VersionManager,
    /// Read-only — the executor only loads snapshots from here. Saves
    /// happen via `Workbook::save_checkpoint` (not a payload), and
    /// deletes via `Workbook::delete_checkpoint` (also not a payload),
    /// so the executor never needs to mutate.
    pub checkpoint_manager: &'a CheckpointManager,
    pub async_func_manager: &'a mut AsyncFuncManager,
    pub book_name: &'a str,
    pub calc_config: CalcConfig,
    pub async_funcs: &'a HashSet<String>,
    pub updated_cells: HashSet<(SheetId, CellId)>,
    pub cells_removed: HashSet<(SheetId, CellId)>,
    pub style_updated: HashSet<(SheetId, CellId)>,
    pub dirty_vertices: HashSet<Vertex>,

    /// Lines and blocks the payloads inserted, removed, created or moved.
    pub changes: crate::navigator::NavChanges,
    /// Sheets, merges, sizes and block settings the payloads touched.
    pub props: Vec<super::step_props::PropKey>,

    /// Blocks whose filter a payload set, to be judged once values are in.
    pub filters_set: Vec<(SheetId, BlockId)>,

    pub sheet_updated: bool,
    pub cell_updated: bool, // todo: updated celll
    /// Sheets whose row-height or column-width changed. Cell content is
    /// unchanged, but viewers need to redraw row/column headers and re-layout
    /// any overlays positioned on top of the canvas.
    pub header_updated: HashSet<SheetId>,
}

impl<'a> Executor<'a> {
    /// `meta` is who is writing, stamped on the blocks the action creates.
    pub fn execute_and_calc(
        self,
        payload_action: PayloadsAction,
        meta: &StepMeta,
    ) -> Result<Self, Error> {
        let mut result = self;
        let before = result.status.navigator.clone();
        let total = payload_action.payloads.len();
        for (index, payload) in payload_action.payloads.iter().enumerate() {
            // Applied all or nothing, so a rejection has to name the payload
            // that caused it.
            result = result
                .apply(payload)
                .map_err(|e| e.at_payload(index, total, payload))?;
            super::block_origin::stamp(&mut result.status, &before, payload, meta);
        }

        // Row keys are the block's addressing scheme, so a duplicate corrupts
        // every lookup and aggregate over it without raising anything. Judge
        // the transaction's finished state — before `calc`, before the version
        // manager records it — so a collision aborts the whole thing and the
        // caller's status is left as it was. `init` builds a workbook's opening
        // state and is not a user edit; a file already carrying duplicates must
        // still open.
        if !payload_action.init {
            super::block_key_guard::check_block_key_uniqueness(
                &result.status,
                &result.updated_cells,
            )?;
            // Same place, same reason: a pivot recipe and a field's own
            // aggregate can each arrive in a payload that is fine on its own
            // and only conflict once both have landed.
            super::pivot_guard::check_pivot_field_conflicts(&result.status)?;
        }

        let hidden_by_hand = payload_action
            .payloads
            .iter()
            .any(|p| matches!(p, EditPayload::SetVisible(_)));
        let result = result.calc()?.apply_filters(&before, hidden_by_hand)?;

        if payload_action.init {
            result
                .version_manager
                .set_init_status(result.status.clone());
        } else if payload_action.undoable {
            result.version_manager.record(result.status.clone());
        }
        Ok(result)
    }

    /// Judge the filters this transaction set, on the values it left, and
    /// recalculate what counts only visible rows if those changed.
    fn apply_filters(self, before: &Navigator, hidden_by_hand: bool) -> Result<Self, Error> {
        use crate::block_manager::filter;
        let mut result = self;
        for (sheet_id, block_id) in std::mem::take(&mut result.filters_set) {
            filter::apply(&mut result.status, sheet_id, block_id)?;
        }
        // Not only a filter that was set: a sort, a move or a removed block
        // brings other rows out as well.
        let refiltered = filter::sheets_refiltered(before, &result.status.navigator);
        if refiltered.is_empty() && !hidden_by_hand {
            return Ok(result);
        }
        if !refiltered.is_empty() {
            result.cell_updated = true;
            result.header_updated.extend(refiltered);
        }
        let formulas = filter::visibility_formulas(&result.status);
        if formulas.is_empty() {
            return Ok(result);
        }
        result.status.dirty_cells_next_round.extend(formulas);
        result.calc()
    }

    /// Apply one payload of a transaction, plus whatever it implies.
    fn apply(mut self, payload: &EditPayload) -> Result<Self, Error> {
        // Removing a block removes the blocks that analyse it. Expanded
        // into extra `RemoveBlock` payloads rather than handled inside the
        // navigator's arm, so the cells, the schema and the nav state all
        // go the way they do for any other removal — and one undo brings
        // the whole set back. Computed against the status as it stands, so
        // a transaction that creates and then removes in sequence sees
        // what it just did.
        if let EditPayload::RemoveBlock(rb) = payload {
            if let Some(sheet_id) = self.status.sheet_info_manager.get_sheet_id(rb.sheet_idx) {
                let cascade = crate::block_manager::analysis::remove_cascade(
                    &self.status.navigator,
                    sheet_id,
                    rb.id,
                );
                for analysis in cascade {
                    self = self.execute_payload(EditPayload::RemoveBlock(
                        crate::edit_action::RemoveBlock {
                            sheet_idx: rb.sheet_idx,
                            id: analysis,
                        },
                    ))?;
                }
            }
        }
        let touched = super::step_props::touched_before(&self.status, payload);
        let mut result = self.execute_payload(payload.clone())?;
        result.props.extend(touched);
        let created = super::step_props::touched_after(&result.status, payload);
        result.props.extend(created);
        Ok(result)
    }

    fn execute_payload(self, payload: EditPayload) -> Result<Self, Error> {
        let mut result = self;

        // Before anything runs, while the OLD field names are still in place:
        // carry a source field's rename into the declarations that name it.
        //
        // An analysis block's `SUM of "amt"` and a pivot's `rows = "region"`
        // reach a source field by NAME. Renaming it on the source would leave
        // them naming nothing, and a `BLOCKREFS` that matches nothing yields
        // an empty matrix — so every dependent cell would read 0, with no
        // error anywhere. The re-materialization this same payload triggers
        // then regenerates their formulas from the updated declarations.
        if let EditPayload::BindFormSchema(ref p) = payload {
            if let Some(sheet_id) = result.status.sheet_info_manager.get_sheet_id(p.sheet_idx) {
                super::rename_propagation::propagate_field_renames(
                    &mut result.status,
                    sheet_id,
                    p.block_id,
                    &p.fields,
                );
            }
        }

        // RestoreCheckpoint replaces the entire Status with a previously-
        // saved snapshot. Bypasses the per-manager pipeline because
        // there's nothing to incrementally update — the snapshot was
        // already a fully-calc'd state. Standard tx flow records the
        // (now-old) live status onto VersionManager's undo stack, so
        // user Ctrl-Z reverses the restore.
        if let EditPayload::RestoreCheckpoint(ref rc) = payload {
            let snapshot = result
                .checkpoint_manager
                .get(&rc.label)
                .map_err(|e| Error::Basic(e))?;
            result.status = snapshot.clone();
            // Treat every cell as having potentially changed — the swap
            // is opaque to the per-vertex dirty machinery. Marking the
            // tx itself as cell_updated + sheet_updated forces the host
            // to refresh canvases and re-render widgets.
            result.cell_updated = true;
            result.sheet_updated = true;
            return Ok(result);
        }

        // A filter reads the block's schema and touches only its place, so it
        // skips the per-manager pipeline too. See `apply_filters`.
        if let EditPayload::SetBlockFilter(ref p) = payload {
            let set = crate::block_manager::filter::set(&mut result.status, p)?;
            result.filters_set.push(set);
            result.cell_updated = true;
            return Ok(result);
        }

        if let EditPayload::SheetRename(rename) = payload {
            let manager = &mut result.status.sheet_id_manager;
            let SheetRename {
                old_name,
                idx,
                new_name,
            } = rename;
            if let Some(old_name) = old_name {
                manager.rename(&old_name, new_name);
            } else {
                if let Some(idx) = idx {
                    let id = result
                        .status
                        .sheet_info_manager
                        .get_sheet_id(idx)
                        .ok_or(Error::Basic(BasicError::SheetIdxExceed(idx)))?;
                    let old_name = manager
                        .get_string(&id)
                        .ok_or(Error::Basic(BasicError::SheetIdNotFound(id)))?;
                    manager.rename(&old_name, new_name);
                } else {
                    return Err(Error::PayloadError("".to_string()));
                }
            }
            result.sheet_updated = true;
            return Ok(result);
        }

        // Defined names are workbook-level and touch nothing but the name
        // table and the formula graph, so like a sheet rename they bypass the
        // per-manager pipeline. Dirtying the name's vertex recalculates every
        // formula that uses it.
        let name_vertex = match payload {
            EditPayload::DefineName(p) => Some(super::defined_names::define_name(
                &mut result.status,
                result.book_name,
                &mut *result.sid_assigner,
                p,
            )?),
            EditPayload::RenameName(p) => {
                Some(super::defined_names::rename_name(&mut result.status, p)?)
            }
            EditPayload::RemoveName(p) => {
                Some(super::defined_names::remove_name(&mut result.status, p)?)
            }
            payload => {
                return result.execute_pipeline(payload);
            }
        };
        if let Some(v) = name_vertex {
            result.dirty_vertices.insert(v);
            result.cell_updated = true;
        }
        Ok(result)
    }

    fn execute_pipeline(self, payload: EditPayload) -> Result<Self, Error> {
        let mut result = self;

        // Deleting a sheet must also release its name from the sheet-id
        // manager so a later CreateSheet can reuse that name. The per-manager
        // delete executors below drop the sheet's data, position and nav
        // state, but none of them touch the name->id map; leaving the entry
        // behind makes NavigatorConnector::get_sheet_id reject the reused name
        // with SheetNameAlreadyExists (e.g. recreating a board sheet after
        // deleting it would fail). We free only the name here — the numeric
        // SheetId is left as-is, so any dangling id references stay untouched.
        // This resolves the name before the normal pipeline runs the actual
        // deletion; it does not return early. An out-of-range idx is ignored
        // so the pipeline can surface the proper error.
        if let EditPayload::DeleteSheet(ref ds) = payload {
            if let Some(id) = result.status.sheet_info_manager.get_sheet_id(ds.idx) {
                if let Some(name) = result.status.sheet_id_manager.get_string(&id) {
                    result.status.sheet_id_manager.remove_name(&name);
                }
            }
        }

        let old_navigator = result.status.navigator.clone();
        let (nav_executor, nav_updated) = result.execute_navigator(payload.clone())?;

        let range_executor = result.execute_range(payload.clone())?;
        let cube_executor = result.execute_cube(payload.clone())?;

        let (container_executor, cell_attatchment_updated) =
            result.execute_container(payload.clone())?;
        result.status.container = container_executor.container;

        result
            .cells_removed
            .extend(container_executor.cells_removed);
        result
            .updated_cells
            .extend(container_executor.value_changed);
        result
            .style_updated
            .extend(container_executor.style_changed);

        let (exclusive, exclusive_updated) = result.execute_exclusive(payload.clone())?;
        result.status.exclusive_manager = exclusive.manager;

        let (cell_attachments, updated) = result.execute_cell_attachments(payload.clone())?;
        result.status.cell_attachment_manager = cell_attachments.manager;

        let (image_executor, image_updated) = result.execute_image(payload.clone())?;
        result.status.image_manager = image_executor.manager;

        let (chart_executor, chart_updated) = result.execute_chart(payload.clone())?;
        result.status.chart_manager = chart_executor.manager;

        let (cf_executor, cf_updated) = result.execute_conditional_formatting(payload.clone())?;
        result.status.conditional_formatting_manager = cf_executor.manager;

        let (dv_executor, dv_updated) =
            crate::data_validation_manager::executor::DataValidationExecutor::new(
                result.status.data_validation_manager.clone(),
            )
            .execute(
                &result.status.navigator,
                &result.status.sheet_info_manager,
                payload.clone(),
            )?;
        result.status.data_validation_manager = dv_executor.manager;

        let mut range_executor = range_executor;
        if let Some((sheet_idx, block, change)) = block_line_change(&payload) {
            let sheet = result
                .status
                .sheet_info_manager
                .get_sheet_id(sheet_idx)
                .ok_or(BasicError::SheetIdxExceed(sheet_idx))?;
            let affected = follow_block_lines(
                &mut range_executor.manager,
                sheet,
                block,
                old_navigator.get_block_place(&sheet, &block)?,
                nav_executor.nav.get_block_place(&sheet, &block)?,
                change,
            );
            let on_sheet = |id| (sheet, id);
            range_executor
                .dirty_ranges
                .extend(affected.dirty.into_iter().map(on_sheet));
            range_executor
                .removed_ranges
                .extend(affected.removed.into_iter().map(on_sheet));
        }

        let mut dirty_ranges = range_executor.dirty_ranges;
        range_executor.removed_ranges.into_iter().for_each(|e| {
            dirty_ranges.insert(e);
        });
        let mut dirty_cubes = cube_executor.dirty_cubes;
        cube_executor.removed_cubes.into_iter().for_each(|e| {
            dirty_cubes.insert(e);
        });

        let (block_schema_executor, _block_schema_updated) =
            result.execute_bind_schema(payload.clone())?;
        let dirty_blocks = block_schema_executor.dirty_blocks;
        result.status.block_schema_manager = block_schema_executor.manager;

        let (field_render_executor, _field_render_updated) =
            result.execute_field_render(payload.clone())?;
        result.status.field_render_manager = field_render_executor.manager;

        // An enum set is workbook-level, so it is applied here rather than per
        // sheet. Changing one changes what the fields declaring it allow, so
        // every block that references a touched set is marked dirty and its
        // per-record membership rules are regenerated.
        let (enum_set_executor, enum_sets_updated) = result.execute_enum_sets(payload.clone())?;
        result.status.enum_set_manager = enum_set_executor.manager;
        let mut dirty_blocks = dirty_blocks;
        if !enum_set_executor.dirty_sets.is_empty() {
            dirty_blocks.extend(blocks_using_enum_sets(
                &result.status,
                &enum_set_executor.dirty_sets,
            ));
        }

        result.status.navigator = nav_executor.nav;
        result.changes.append(nav_executor.changes);
        result.status.range_manager = range_executor.manager;
        result.status.cube_manager = cube_executor.manager;

        let formula_executor = result.execute_formula(
            payload.clone(),
            &old_navigator,
            dirty_ranges,
            dirty_blocks,
            dirty_cubes,
            range_executor.trigger,
        )?;

        // A cleared per-field rule (validation/editability going `Some -> None`)
        // detaches its shadow formula but leaves the shadow's last computed
        // value in the container; the calc engine won't revisit a formula-less
        // cell to blank it. Purge those values here so readers that key off
        // shadow-id existence stop surfacing the stale warning / lock.
        for (sheet_id, cell_id) in &formula_executor.ephemeral_shadows_cleared {
            result.status.container.remove_cell(*sheet_id, cell_id);
            // Signal the value changed (now empty) so the transaction reports
            // an update and hosts re-read the affected block's shadow values.
            // Ephemeral cells already flow through `updated_cells` elsewhere
            // (e.g. EphemeralCellInput), so this is consistent.
            result.updated_cells.insert((*sheet_id, *cell_id));
        }

        // Accumulate across the transaction's payloads: if ANY payload changed
        // cells (or the block/nav structure), the whole transaction did — even
        // when a later payload (e.g. the trailing `upsertFieldRenderInfo` of a
        // block convert/create) touches no cells. `result.cell_updated` carries
        // the running total from earlier payloads, so it must be OR'd in rather
        // than overwritten; otherwise a block convert reports `DoNothing` and
        // the host never re-renders the new block overlay.
        let cell_updated = result.cell_updated
            || updated
            || nav_updated
            || cell_attatchment_updated
            || exclusive_updated
            || image_updated
            || chart_updated
            || cf_updated
            || dv_updated
            || enum_sets_updated
            || result.updated_cells.len() > 0
            || result.cells_removed.len() > 0;

        let (sheet_pos_manager, sheet_updated_now) = result.execute_sheet_info(&payload)?;
        result.status.sheet_info_manager = sheet_pos_manager;
        let sheet_updated = result.sheet_updated || sheet_updated_now;

        // Track row/column header changes per sheet. Headers (and any UI
        // chrome positioned by row height / column width) need to be
        // re-rendered for these sheets, even though cell content didn't
        // change. We accumulate across payloads via `result.header_updated`.
        let mut header_updated = result.header_updated;
        match &payload {
            EditPayload::SetColWidth(p) => {
                if let Some(sheet_id) = result.status.sheet_info_manager.get_sheet_id(p.sheet_idx) {
                    header_updated.insert(sheet_id);
                }
            }
            EditPayload::SetRowHeight(p) => {
                if let Some(sheet_id) = result.status.sheet_info_manager.get_sheet_id(p.sheet_idx) {
                    header_updated.insert(sheet_id);
                }
            }
            EditPayload::SetFreezePanes(p) => {
                if let Some(sheet_id) = result.status.sheet_info_manager.get_sheet_id(p.sheet_idx) {
                    header_updated.insert(sheet_id);
                }
            }
            EditPayload::SetVisible(p) => {
                if let Some(sheet_id) = result.status.sheet_info_manager.get_sheet_id(p.sheet_idx) {
                    header_updated.insert(sheet_id);
                }
            }
            _ => {}
        }

        // Fold this payload's few vertices into the transaction's running
        // set, not the other way round: copying the running set into a fresh
        // one per payload made a bulk input quadratic.
        let mut dirty_vertices = result.dirty_vertices;
        dirty_vertices.extend(formula_executor.dirty_vertices);

        Ok(Executor {
            status: Status {
                navigator: result.status.navigator,
                range_manager: result.status.range_manager,
                cube_manager: result.status.cube_manager,
                ext_ref_manager: result.status.ext_ref_manager,
                formula_manager: formula_executor.manager,
                container: result.status.container,
                sheet_id_manager: result.status.sheet_id_manager,
                func_id_manager: result.status.func_id_manager,
                text_id_manager: result.status.text_id_manager,
                name_id_manager: result.status.name_id_manager,
                external_links_manager: result.status.external_links_manager,
                sheet_info_manager: result.status.sheet_info_manager,
                style_manager: result.status.style_manager,
                cell_attachment_manager: result.status.cell_attachment_manager,
                dirty_cells_next_round: result.status.dirty_cells_next_round,
                exclusive_manager: result.status.exclusive_manager,
                block_schema_manager: result.status.block_schema_manager,
                field_render_manager: result.status.field_render_manager,
                enum_set_manager: result.status.enum_set_manager,
                image_manager: result.status.image_manager,
                chart_manager: result.status.chart_manager,
                data_validation_manager: result.status.data_validation_manager,
                conditional_formatting_manager: result.status.conditional_formatting_manager,
            },
            version_manager: result.version_manager,
            async_func_manager: result.async_func_manager,
            book_name: result.book_name,
            calc_config: result.calc_config,
            async_funcs: result.async_funcs,
            dirty_vertices: dirty_vertices,
            updated_cells: result.updated_cells,
            cells_removed: result.cells_removed,
            sheet_updated,
            cell_updated,
            sid_assigner: result.sid_assigner,
            checkpoint_manager: result.checkpoint_manager,
            style_updated: result.style_updated,
            changes: result.changes,
            props: result.props,
            filters_set: result.filters_set,
            header_updated,
        })
    }

    pub fn calc(self) -> Result<Self, Error> {
        let mut dirty_cells_in_next_run = imbl::HashSet::new();
        let mut calc_cells: HashSet<(SheetId, CellId)> = HashSet::new();
        let Executor {
            mut status,
            sid_assigner,
            checkpoint_manager,
            version_manager,
            mut async_func_manager,
            book_name,
            calc_config,
            async_funcs,
            mut updated_cells,
            cells_removed,
            style_updated,
            dirty_vertices,
            sheet_updated,
            cell_updated,
            changes,
            props,
            filters_set,
            header_updated,
        } = self;

        // Volatile cells (RAND / NOW / OFFSET / … that called
        // `set_curr_as_dirty` on their previous run) were parked in
        // `dirty_cells_next_round`. Fold them into this run's dirty set so they
        // recalculate, then clear the carry-over — it's repopulated below with
        // whatever marks itself volatile during this run.
        let mut dirty_vertices = dirty_vertices;
        for (sheet_id, cell_id) in std::mem::take(&mut status.dirty_cells_next_round) {
            // The cell may have been deleted (or lost its formula) since it was
            // parked. Registering a range for a gone cell leaves one no line
            // edit can resolve, and the next row/column delete is rejected.
            let has_formula = status
                .formula_manager
                .formulas
                .contains_key(&(sheet_id, cell_id));
            if !has_formula
                || status
                    .navigator
                    .fetch_cell_idx(&sheet_id, &cell_id)
                    .is_err()
            {
                continue;
            }
            let range = match cell_id {
                CellId::NormalCell(c) => Range::Normal(NormalRange::Single(c)),
                CellId::BlockCell(b) => Range::Block(BlockRange::Single(b)),
                CellId::EphemeralCell(e) => Range::Ephemeral(e),
            };
            let range_id = status.range_manager.get_range_id(&sheet_id, &range);
            dirty_vertices.insert(Vertex::Range(sheet_id, range_id));
        }

        let connector = CalcConnector {
            range_manager: &status.range_manager,
            cube_manager: &status.cube_manager,
            navigator: &mut status.navigator,
            container: &mut status.container,
            ext_links: &mut status.external_links_manager,
            text_id_manager: &mut status.text_id_manager,
            func_id_manager: &mut status.func_id_manager,
            sheet_id_manager: &status.sheet_id_manager,
            names_storage: HashMap::new(),
            cells_storage: HashMap::new(),
            sheet_pos_manager: &mut status.sheet_info_manager,
            async_func_manager: &mut async_func_manager,
            async_funcs: &async_funcs,
            active_sheet: 0,
            curr_addr: Addr::default(),
            dirty_cells_in_next_run: &mut dirty_cells_in_next_run,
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
        let engine = CalcEngine {
            formula_manager: &status.formula_manager,
            dirty_vertices,
            config: self.calc_config,
            connector,
        };

        engine.start();

        updated_cells.extend(calc_cells);
        // Carry cells that marked themselves volatile this run into the next
        // one so they recalculate again (the loop that makes RAND/NOW/OFFSET
        // recalc on every transaction).
        status.dirty_cells_next_round = dirty_cells_in_next_run.into_iter().collect();
        Ok(Executor {
            status,
            sid_assigner,
            checkpoint_manager,
            version_manager,
            async_func_manager,
            book_name,
            calc_config,
            async_funcs,
            updated_cells,
            cells_removed,
            style_updated,
            dirty_vertices: HashSet::new(),
            sheet_updated,
            cell_updated,
            changes,
            props,
            filters_set,
            header_updated,
        })
    }

    fn execute_range(&mut self, payload: EditPayload) -> Result<RangeExecutor, Error> {
        let ctx = RangeConnector {
            sheet_id_manager: &mut self.status.sheet_id_manager,
            text_id_manager: &mut self.status.text_id_manager,
            func_id_manager: &mut self.status.func_id_manager,
            name_id_manager: &mut self.status.name_id_manager,
            external_links_manager: &mut self.status.external_links_manager,
            navigator: &self.status.navigator,
            sheet_pos_manager: &self.status.sheet_info_manager,
        };
        let executor = RangeExecutor::new(self.status.range_manager.clone());
        executor.execute(&ctx, payload)
    }

    fn execute_bind_schema(
        &mut self,
        payload: EditPayload,
    ) -> Result<(BlockSchemaExecutor, bool), Error> {
        let mut ctx = BlockSchemaConnector {
            id_navigator: &self.status.navigator,
            sheet_info_manager: &mut self.status.sheet_info_manager,
            sheet_id_manager: &mut self.status.sheet_id_manager,
        };
        let executor = BlockSchemaExecutor::new(self.status.block_schema_manager.clone());
        executor.execute(&mut ctx, payload)
    }

    fn execute_field_render(
        &mut self,
        payload: EditPayload,
    ) -> Result<(FieldRenderExecutor, bool), Error> {
        let mut ctx = crate::connectors::FieldRenderConnector {
            style_manager: &mut self.status.style_manager,
        };
        let executor = FieldRenderExecutor::new(self.status.field_render_manager.clone());
        executor.execute(&mut ctx, payload)
    }

    fn execute_enum_sets(
        &mut self,
        payload: EditPayload,
    ) -> Result<(EnumSetExecutor, bool), Error> {
        let executor = EnumSetExecutor::new(self.status.enum_set_manager.clone());
        executor.execute(payload)
    }

    fn execute_cube(&mut self, payload: EditPayload) -> Result<CubeExecutor, Error> {
        let ctx = CubeConnector {
            sheet_id_manager: &mut self.status.sheet_id_manager,
            text_id_manager: &mut self.status.text_id_manager,
            func_id_manager: &mut self.status.func_id_manager,
            name_id_manager: &mut self.status.name_id_manager,
            external_links_manager: &mut self.status.external_links_manager,
            navigator: &self.status.navigator,
            sheet_pos_manager: &self.status.sheet_info_manager,
        };
        let executor = CubeExecutor::new(self.status.cube_manager.clone());
        executor.execute(&ctx, payload)
    }

    fn execute_navigator(&mut self, payload: EditPayload) -> Result<(NavExecutor, bool), Error> {
        let mut ctx = NavigatorConnector {
            sheet_pos_manager: &self.status.sheet_info_manager,
            sheet_id_manager: &mut self.status.sheet_id_manager,
        };
        let executor = NavExecutor::new(self.status.navigator.clone());
        executor.execute(&mut ctx, payload)
    }

    fn execute_cell_attachments(
        &mut self,
        payload: EditPayload,
    ) -> Result<(CellAttachmentsExecutor, bool), Error> {
        let mut ctx = CellAttachmentsConnector {
            sheet_pos_manager: &self.status.sheet_info_manager,
            navigator: &self.status.navigator,
            sheet_id_manager: &mut self.status.sheet_id_manager,
            name_id_manager: &mut self.status.name_id_manager,
            external_links_manager: &mut self.status.external_links_manager,
            func_id_manager: &mut self.status.func_id_manager,
            text_id_manager: &mut self.status.text_id_manager,
        };
        let executor = CellAttachmentsExecutor::new(self.status.cell_attachment_manager.clone());
        executor.execute(&mut ctx, payload)
    }

    fn execute_image(&mut self, payload: EditPayload) -> Result<(ImageExecutor, bool), Error> {
        let mut ctx = CellAttachmentsConnector {
            sheet_pos_manager: &self.status.sheet_info_manager,
            navigator: &self.status.navigator,
            sheet_id_manager: &mut self.status.sheet_id_manager,
            name_id_manager: &mut self.status.name_id_manager,
            external_links_manager: &mut self.status.external_links_manager,
            func_id_manager: &mut self.status.func_id_manager,
            text_id_manager: &mut self.status.text_id_manager,
        };
        let executor = ImageExecutor::new(self.status.image_manager.clone());
        executor.execute(&mut ctx, payload)
    }

    /// Conditional formatting takes the pieces it needs directly rather than a
    /// connector: sheet lookup, the navigator (to anchor a new rule's range on
    /// cell ids) and the dxf store (to intern the rule's format). The three are
    /// disjoint fields of `status`, so the borrows don't collide.
    fn execute_conditional_formatting(
        &mut self,
        payload: EditPayload,
    ) -> Result<(ConditionalFormattingExecutor, bool), Error> {
        let executor =
            ConditionalFormattingExecutor::new(self.status.conditional_formatting_manager.clone());
        executor.execute(
            &self.status.navigator,
            &self.status.sheet_info_manager,
            &mut self.status.style_manager.dxf_manager,
            payload,
        )
    }

    fn execute_chart(&mut self, payload: EditPayload) -> Result<(ChartExecutor, bool), Error> {
        // Resolved out here because a block's ranges come from its place and
        // its schema, which the chart executor's context does not carry.
        let block_refs = self.resolve_chart_block_source(&payload);
        let mut ctx = CellAttachmentsConnector {
            sheet_pos_manager: &self.status.sheet_info_manager,
            navigator: &self.status.navigator,
            sheet_id_manager: &mut self.status.sheet_id_manager,
            name_id_manager: &mut self.status.name_id_manager,
            external_links_manager: &mut self.status.external_links_manager,
            func_id_manager: &mut self.status.func_id_manager,
            text_id_manager: &mut self.status.text_id_manager,
        };
        let executor = ChartExecutor::new(self.status.chart_manager.clone());
        let (mut executor, changed) = executor.execute(&mut ctx, payload.clone(), block_refs)?;
        // `ctx` borrowed the sheet-name table mutably, so turning the chart's
        // A1 text into cell ids has to wait until it is gone.
        self.attach_chart_refs(&mut executor, &payload);
        Ok((executor, changed))
    }

    /// Give a chart just created or re-pointed its id-based ranges.
    ///
    /// The executor states them as A1, because that is what the payload and
    /// the file speak; from here on the ids are what follow the cells.
    fn attach_chart_refs(&self, executor: &mut ChartExecutor, payload: &EditPayload) {
        if let EditPayload::UpdateChartEx(p) = payload {
            self.attach_chart_ex_ranges(executor, p.sheet_idx, &p.chart_id);
            return;
        }
        let (sheet_idx, chart_id) = match payload {
            EditPayload::CreateChart(p) => (p.sheet_idx, &p.chart_id),
            EditPayload::UpdateChart(p) => (p.sheet_idx, &p.chart_id),
            _ => return,
        };
        let Some(sheet_id) = self.status.sheet_info_manager.get_sheet_id(sheet_idx) else {
            return;
        };
        let Some(data) = executor
            .manager
            .charts_of_sheet(sheet_id)
            .find(|c| &c.id == chart_id)
            .map(|c| c.data.clone())
        else {
            return;
        };
        let refs = crate::chart_manager::ChartRefs::from_data(
            &self.status.navigator,
            &self.status.sheet_id_manager,
            sheet_id,
            &data,
        );
        executor.manager.set_refs(sheet_id, chart_id, refs);
    }

    /// Resolve the dimensions an `UpdateChartEx` re-pointed (their range is
    /// `None`) to cell ids. The rest keep theirs: their A1 text may be stale,
    /// since the ids are what follow the cells.
    fn attach_chart_ex_ranges(
        &self,
        executor: &mut ChartExecutor,
        sheet_idx: usize,
        chart_id: &str,
    ) {
        let Some(sheet_id) = self.status.sheet_info_manager.get_sheet_id(sheet_idx) else {
            return;
        };
        let Some(mut kept) = executor
            .manager
            .charts_of_sheet(sheet_id)
            .find(|c| c.id == chart_id)
            .and_then(|c| c.preserved.clone())
        else {
            return;
        };
        let Some(data) = kept.data.as_ref() else {
            return;
        };
        let fresh = crate::chart_manager::chart_ex_ranges(
            data,
            &self.status.navigator,
            &self.status.sheet_id_manager,
            sheet_id,
        );
        for (si, series) in fresh.into_iter().enumerate() {
            for (di, range) in series.into_iter().enumerate() {
                if let Some(slot) = kept.ranges.get_mut(si).and_then(|r| r.get_mut(di)) {
                    if slot.is_none() {
                        *slot = range;
                    }
                }
            }
        }
        executor.manager.set_preserved(sheet_id, chart_id, kept);
    }

    /// The ranges a chart payload's `block_source` currently covers, or `None`
    /// when the payload has no block source (and when it names one that cannot
    /// be charted — the executor treats both as "do not create a chart").
    fn resolve_chart_block_source(
        &self,
        payload: &EditPayload,
    ) -> Option<crate::chart_manager::ResolvedBlockRefs> {
        let (sheet_idx, source) = match payload {
            EditPayload::CreateChart(p) => (p.sheet_idx, p.block_source.as_ref()?),
            EditPayload::UpdateChart(p) => (p.sheet_idx, p.block_source.as_ref()?),
            _ => return None,
        };
        let sheet_id = self.status.sheet_info_manager.get_sheet_id(sheet_idx)?;
        let sheet_name = self.status.sheet_id_manager.get_string(&sheet_id)?;
        crate::chart_manager::resolve_block_refs(
            &self.status.navigator,
            &self.status.block_schema_manager,
            sheet_id,
            &sheet_name,
            &crate::chart_manager::ChartBlockSource {
                block_id: source.block_id,
                category_field: source.category_field.clone(),
                value_fields: source.value_fields.clone(),
            },
        )
    }

    fn execute_container(
        &mut self,
        payload: EditPayload,
    ) -> Result<(ContainerExecutor, bool), Error> {
        let mut ctx = ContainerConnector {
            sheet_id_manager: &mut self.status.sheet_id_manager,
            text_id_manager: &mut self.status.text_id_manager,
            func_id_manager: &mut self.status.func_id_manager,
            name_id_manager: &mut self.status.name_id_manager,
            external_links_manager: &mut self.status.external_links_manager,
            navigator: &self.status.navigator,
            sheet_pos_manager: &self.status.sheet_info_manager,
            style_manager: &mut self.status.style_manager,
            block_schema_manager: &self.status.block_schema_manager,
        };
        let executor = ContainerExecutor::new(self.status.container.clone());
        executor.execute(&mut ctx, payload)
    }

    fn execute_exclusive(
        &mut self,
        payload: EditPayload,
    ) -> Result<(ExclusiveManagerExecutor, bool), Error> {
        let mut ctx = ExclusiveConnector {
            sheet_id_manager: &mut self.status.sheet_id_manager,
            text_id_manager: &mut self.status.text_id_manager,
            func_id_manager: &mut self.status.func_id_manager,
            name_id_manager: &mut self.status.name_id_manager,
            external_links_manager: &mut self.status.external_links_manager,
            navigator: &self.status.navigator,
            sheet_pos_manager: &self.status.sheet_info_manager,
            style_manager: &mut self.status.style_manager,
            block_schema_manager: &self.status.block_schema_manager,
        };
        let executor = ExclusiveManagerExecutor::new(self.status.exclusive_manager.clone());
        executor.execute(&mut ctx, payload)
    }

    fn execute_sheet_info(
        &mut self,
        payload: &EditPayload,
    ) -> Result<(SheetInfoManager, bool), Error> {
        let mut ctx = SheetInfoConnector {
            sheet_id_manager: &mut self.status.sheet_id_manager,
            text_id_manager: &mut self.status.text_id_manager,
            func_id_manager: &mut self.status.func_id_manager,
            name_id_manager: &mut self.status.name_id_manager,
            external_links_manager: &mut self.status.external_links_manager,
            navigator: &self.status.navigator,
            updated: false,
        };
        let new_manager = self
            .status
            .sheet_info_manager
            .clone()
            .execute(payload, &mut ctx)?;
        Ok((new_manager, ctx.updated))
    }

    fn execute_formula(
        &mut self,
        payload: EditPayload,
        old_navigator: &Navigator,
        dirty_ranges: HashSet<(SheetId, RangeId)>,
        dirty_blocks: HashSet<(SheetId, BlockId)>,
        dirty_cubes: HashSet<CubeId>,
        trigger: Option<(SheetId, Range)>,
    ) -> Result<FormulaExecutor, Error> {
        let mut ctx = FormulaConnector {
            book_name: self.book_name,
            sheet_pos_manager: &mut self.status.sheet_info_manager,
            sheet_id_manager: &mut self.status.sheet_id_manager,
            text_id_manager: &mut self.status.text_id_manager,
            func_id_manager: &mut self.status.func_id_manager,
            range_manager: &mut self.status.range_manager,
            cube_manager: &mut self.status.cube_manager,
            ext_ref_manager: &mut self.status.ext_ref_manager,
            name_id_manager: &mut self.status.name_id_manager,
            id_navigator: &mut self.status.navigator,
            idx_navigator: old_navigator,
            external_links_manager: &mut self.status.external_links_manager,
            block_schema_manager: &self.status.block_schema_manager,
            enum_set_manager: &self.status.enum_set_manager,
            container: &self.status.container,
            sid_assigner: &mut *self.sid_assigner,
        };
        let executor = FormulaExecutor {
            manager: self.status.formula_manager.clone(),
            dirty_vertices: HashSet::new(),
            dirty_ranges,
            dirty_blocks,
            dirty_cubes,
            trigger,
            ephemeral_shadows_cleared: HashSet::new(),
        };
        executor.execute(payload, &mut ctx)
    }
}

/// The block whose lines `payload` adds, removes or reorders, if it does.
fn block_line_change(payload: &EditPayload) -> Option<(usize, BlockId, LineChange)> {
    use LineChange::{Edited, Reordered, Resized};
    match payload {
        EditPayload::InsertRowsInBlock(p) => Some((p.sheet_idx, p.block_id, Edited)),
        EditPayload::InsertColsInBlock(p) => Some((p.sheet_idx, p.block_id, Edited)),
        EditPayload::DeleteRowsInBlock(p) => Some((p.sheet_idx, p.block_id, Edited)),
        EditPayload::DeleteColsInBlock(p) => Some((p.sheet_idx, p.block_id, Edited)),
        EditPayload::ResizeBlock(p) => Some((p.sheet_idx, p.id, Resized)),
        EditPayload::ReorderBlockLines(p) => Some((p.sheet_idx, p.block_id, Reordered)),
        _ => None,
    }
}

/// Which blocks declare a field drawing on one of `sets`.
///
/// Changing an enum set changes what those fields allow, and the membership
/// rule is a per-record shadow — so the blocks have to be dirtied for it to be
/// regenerated. Scanning every schema is fine: enum-set edits are rare and a
/// workbook holds tens of blocks, not thousands.
fn blocks_using_enum_sets(status: &Status, sets: &[String]) -> Vec<(SheetId, BlockId)> {
    use crate::block_manager::schema_manager::schema::Schema;

    let mut out = Vec::new();
    for ((sheet_id, block_id), schema) in status.block_schema_manager.schemas.iter() {
        let fields = match schema {
            Schema::RowSchema(s) => &s.fields,
            Schema::ColSchema(s) => &s.fields,
            // RandomSchema carries no field declarations.
            Schema::RandomSchema(_) => continue,
        };
        let uses = fields.iter().any(|(_, e)| {
            e.field_type
                .enum_set_id()
                .is_some_and(|id| sets.iter().any(|s| s == id))
        });
        if uses {
            out.push((*sheet_id, *block_id));
        }
    }
    out
}
