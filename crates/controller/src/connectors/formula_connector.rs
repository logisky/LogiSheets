use logisheets_base::block_affect::BlockAffectTrait;
use logisheets_base::block_ref::BlockRefResolverTrait;
use logisheets_base::errors::BasicError;
use logisheets_base::get_book_name::GetBookNameTrait;
use logisheets_base::id_fetcher::{IdFetcherTrait, SheetIdFetcherByIdxTrait, VertexFetcherTrait};
use logisheets_base::index_fetcher::IndexFetcherTrait;
use logisheets_base::matrix_value::cross_product_usize;
use logisheets_base::{
    BlockCellId, BlockFieldId, BlockId, BlockRange, CellId, ColId, Cube, CubeId, ExtBookId, ExtRef,
    ExtRefId, FuncId, NameId, NormalCellId, NormalRange, Range, RangeId, RowId, SheetId, TextId,
};

use crate::block_manager::schema_manager::SchemaManager;
use crate::block_manager::schema_manager::schema::BlockCellRole;
use crate::cube_manager::CubeManager;
use crate::ext_book_manager::ExtBooksManager;
use crate::ext_ref_manager::ExtRefManager;
use crate::formula_manager::Vertex;
use crate::formula_manager::ctx::FormulaExecCtx;
use crate::id_manager::{FuncIdManager, NameIdManager, SheetIdManager, TextIdManager};
use crate::navigator::Navigator;
use crate::range_manager::RangeManager;
use crate::sid_assigner::ShadowIdAssigner;
use crate::workbook::sheet_info_manager::SheetInfoManager;

use super::IdFetcher;

type Result<T> = std::result::Result<T, BasicError>;

pub struct FormulaConnector<'a> {
    pub book_name: &'a str,
    pub sheet_pos_manager: &'a mut SheetInfoManager,
    pub sheet_id_manager: &'a mut SheetIdManager,
    pub text_id_manager: &'a mut TextIdManager,
    pub func_id_manager: &'a mut FuncIdManager,
    pub range_manager: &'a mut RangeManager,
    pub cube_manager: &'a mut CubeManager,
    pub ext_ref_manager: &'a mut ExtRefManager,
    pub name_id_manager: &'a mut NameIdManager,
    pub id_navigator: &'a Navigator,
    pub idx_navigator: &'a Navigator,
    pub external_links_manager: &'a mut ExtBooksManager,
    pub block_schema_manager: &'a SchemaManager,
    /// The workbook's enum sets. Needed because a field declaring
    /// `enum{setId}` names its options rather than carrying them, and the
    /// membership rule is generated from them.
    pub enum_set_manager: &'a crate::block_manager::enum_manager::EnumSetManager,
    /// Read-only access to the container so the formula executor can
    /// fetch the current `#KEY` value when materializing a templated
    /// block cell's formula.
    pub container: &'a crate::container::DataContainer,

    pub sid_assigner: &'a mut ShadowIdAssigner,
}

impl<'a> FormulaConnector<'a> {
    /// What this block analyses and how, if anything. `None` for an ordinary
    /// block, and for a block that has gone missing — a marker pointing at
    /// nothing yields no generated formula rather than a broken one.
    fn analysis_of(
        &self,
        sheet_id: SheetId,
        block_id: logisheets_base::BlockId,
    ) -> Option<crate::block_manager::analysis::AnalysisTarget<'_>> {
        let bp = self
            .id_navigator
            .get_block_place(&sheet_id, &block_id)
            .ok()?;
        Some(crate::block_manager::analysis::AnalysisTarget {
            source: bp.analyzes?,
            pivot: bp.pivot.as_ref(),
        })
    }

    fn get_id_fetcher(&mut self) -> IdFetcher<'_> {
        IdFetcher {
            sheet_id_manager: self.sheet_id_manager,
            text_id_manager: self.text_id_manager,
            func_id_manager: self.func_id_manager,
            name_id_manager: self.name_id_manager,
            external_links_manager: self.external_links_manager,
            navigator: self.id_navigator,
        }
    }

    /// Dependency vertices that make a formula track a block's field column(s) as
    /// the block grows/shrinks: `BlockAll` + the `Block(field)` vertex for the
    /// range's corner columns, all on the block's OWN `sheet` (may be cross-sheet
    /// for a linked record). Dirtied by any field-cell edit (incl. appended rows)
    /// and by structural changes.
    fn block_field_deps(&self, sheet: SheetId, block_range: &BlockRange) -> Vec<Vertex> {
        let mut deps = Vec::new();
        if let BlockRange::AddrRange(start, end) = block_range {
            let block_id = start.block_id;
            deps.push(Vertex::BlockAll(sheet, block_id));
            for cell in [start, end] {
                if let BlockCellRole::Field(field_id) =
                    self.block_schema_manager.cell_role(sheet, cell)
                {
                    deps.push(Vertex::Block(sheet, block_id, field_id));
                }
            }
        }
        deps
    }
}

impl<'a> IdFetcherTrait for FormulaConnector<'a> {
    fn fetch_row_id(&self, sheet_id: &SheetId, row_idx: usize) -> Result<RowId> {
        self.id_navigator.fetch_row_id(sheet_id, row_idx)
    }

    fn fetch_col_id(&self, sheet_id: &SheetId, col_idx: usize) -> Result<ColId> {
        self.id_navigator.fetch_col_id(sheet_id, col_idx)
    }

    fn fetch_cell_id(&self, sheet_id: &SheetId, row_idx: usize, col_idx: usize) -> Result<CellId> {
        self.id_navigator.fetch_cell_id(sheet_id, row_idx, col_idx)
    }

    fn fetch_sheet_id(&mut self, sheet_name: &str) -> SheetId {
        self.get_id_fetcher().fetch_sheet_id(sheet_name)
    }

    fn fetch_name_id(&mut self, workbook: &Option<&str>, name: &str) -> NameId {
        self.get_id_fetcher().fetch_name_id(workbook, name)
    }

    fn fetch_ext_book_id(&mut self, book: &str) -> ExtBookId {
        self.get_id_fetcher().fetch_ext_book_id(book)
    }

    fn fetch_text_id(&mut self, text: &str) -> TextId {
        self.get_id_fetcher().fetch_text_id(text)
    }

    fn fetch_func_id(&mut self, func_name: &str) -> FuncId {
        self.get_id_fetcher().fetch_func_id(func_name)
    }

    fn fetch_norm_cell_id(
        &self,
        sheet_id: &SheetId,
        row_idx: usize,
        col_idx: usize,
    ) -> Result<NormalCellId> {
        self.id_navigator
            .fetch_norm_cell_id(sheet_id, row_idx, col_idx)
    }

    fn fetch_block_cell_id(
        &self,
        sheet_id: &SheetId,
        block_id: &BlockId,
        row: usize,
        col: usize,
    ) -> Result<BlockCellId> {
        self.id_navigator
            .fetch_block_cell_id(sheet_id, block_id, row, col)
    }
}

impl<'a> GetBookNameTrait for FormulaConnector<'a> {
    fn get_book_name(&self) -> &str {
        self.book_name
    }
}
impl<'a> BlockAffectTrait for FormulaConnector<'a> {
    fn get_all_block_cells(
        &self,
        sheet_id: SheetId,
        block_id: BlockId,
    ) -> Result<Vec<BlockCellId>> {
        let bp = self.id_navigator.get_block_place(&sheet_id, &block_id)?;
        let mut res = Vec::<BlockCellId>::new();
        bp.rows.iter().for_each(|r| {
            bp.cols.iter().for_each(|c| {
                let bid = BlockCellId {
                    block_id,
                    row: r.clone(),
                    col: c.clone(),
                };
                res.push(bid)
            })
        });
        Ok(res)
    }

    fn get_master_cell(&self, sheet_id: SheetId, block_id: BlockId) -> Result<NormalCellId> {
        self.id_navigator.get_master_cell(&sheet_id, &block_id)
    }

    fn get_block_cells_by_line(
        &self,
        sheet_id: SheetId,
        block_id: BlockId,
        idx: usize,
        cnt: usize,
        is_row: bool,
    ) -> Result<Vec<BlockCellId>> {
        let bp = self.id_navigator.get_block_place(&sheet_id, &block_id)?;
        let (row_cnt, col_cnt) = bp.get_block_size();
        let (sr, sc, er, ec) = if is_row {
            let start_row = idx;
            let end_row = start_row + cnt - 1;
            (start_row, 0, end_row, col_cnt - 1)
        } else {
            let start_col = idx;
            let end_col = start_col + cnt - 1;
            (0, start_col, row_cnt - 1, end_col)
        };
        let cells = cross_product_usize(sr, er, sc, ec).into_iter().fold(
            Vec::new(),
            |prev, (r, c)| match bp.get_inner_id(r, c) {
                Some((rid, cid)) => {
                    let bid = BlockCellId {
                        block_id,
                        row: rid,
                        col: cid,
                    };
                    let mut res = prev;
                    res.push(bid);
                    res
                }
                None => prev,
            },
        );
        Ok(cells)
    }

    fn get_block_size(&self, sheet_id: SheetId, block_id: BlockId) -> Result<(usize, usize)> {
        self.id_navigator.get_block_size(&sheet_id, &block_id)
    }

    fn get_blocks_across_line(
        &self,
        sheet_id: SheetId,
        from_idx: usize,
        cnt: usize,
        is_row: bool,
    ) -> Result<Vec<BlockId>> {
        self.id_navigator
            .get_affected_blockplace(&sheet_id, from_idx, cnt, is_row)
    }

    fn any_other_blocks_in(
        &self,
        sheet_id: SheetId,
        block_id: BlockId,
        start_row: usize,
        end_row: usize,
        start_col: usize,
        end_col: usize,
    ) -> bool {
        self.idx_navigator
            .any_other_blocks_in(sheet_id, block_id, start_row, end_row, start_col, end_col)
    }

    fn get_affected_blockplace(
        &self,
        sheet_id: SheetId,
        line_idx: usize,
        cnt: usize,
        is_row: bool,
    ) -> std::prelude::v1::Result<Vec<BlockId>, BasicError> {
        self.id_navigator
            .get_affected_blockplace(&sheet_id, line_idx, cnt, is_row)
    }

    fn get_block_cell_id(
        &self,
        sheet_id: SheetId,
        block_id: BlockId,
        row: usize,
        col: usize,
    ) -> std::prelude::v1::Result<BlockCellId, BasicError> {
        self.id_navigator
            .fetch_block_cell_id(&sheet_id, &block_id, row, col)
    }
}

impl<'a> VertexFetcherTrait for FormulaConnector<'a> {
    fn fetch_range_id(&mut self, sheet_id: &SheetId, range: &Range) -> RangeId {
        // Link resolution (a record column -> its block column, or an invalid
        // record reference -> #VALUE) is done at RESOLUTION time — in the calc
        // engine (value) and `get_range_deps` (dependencies) — NOT here. The
        // formula keeps its ORIGINAL range id (e.g. `A1:A2`), so it round-trips
        // through save/load with the facade intact and links are restored
        // independently. See `range_manager::link`.
        self.range_manager.get_range_id(sheet_id, range)
    }

    fn fetch_cube_id(&mut self, cube: &Cube) -> CubeId {
        self.cube_manager.get_cube_id(cube)
    }

    fn fetch_ext_ref_id(&mut self, ext_ref: &ExtRef) -> ExtRefId {
        self.ext_ref_manager.get_ext_ref_id(ext_ref)
    }
}

impl<'a> SheetIdFetcherByIdxTrait for FormulaConnector<'a> {
    fn fetch_sheet_id_by_index(&self, idx: usize) -> std::prelude::v1::Result<SheetId, usize> {
        self.sheet_pos_manager
            .get_sheet_id(idx)
            .ok_or(self.sheet_pos_manager.pos.len())
    }
}

impl<'a> IndexFetcherTrait for FormulaConnector<'a> {
    fn fetch_row_index(
        &self,
        sheet_id: &SheetId,
        row_id: &RowId,
    ) -> std::result::Result<usize, BasicError> {
        self.idx_navigator.fetch_row_idx(sheet_id, row_id)
    }

    fn fetch_col_index(
        &self,
        sheet_id: &SheetId,
        col_id: &ColId,
    ) -> std::result::Result<usize, BasicError> {
        self.idx_navigator.fetch_col_idx(sheet_id, col_id)
    }

    fn fetch_cell_index(
        &self,
        sheet_id: &SheetId,
        cell_id: &CellId,
    ) -> std::result::Result<(usize, usize), BasicError> {
        self.idx_navigator.fetch_cell_idx(sheet_id, cell_id)
    }

    fn fetch_sheet_index(&self, sheet_id: &SheetId) -> std::result::Result<usize, BasicError> {
        self.sheet_pos_manager
            .get_sheet_idx(sheet_id)
            .ok_or(BasicError::SheetIdNotFound(*sheet_id))
    }

    fn fetch_normal_cell_index(
        &self,
        sheet_id: &SheetId,
        normal_cell_id: &NormalCellId,
    ) -> std::result::Result<(usize, usize), BasicError> {
        self.idx_navigator
            .fetch_normal_cell_idx(sheet_id, normal_cell_id)
    }

    fn fetch_block_cell_index(
        &self,
        sheet: &SheetId,
        block_cell_id: &BlockCellId,
    ) -> std::result::Result<(usize, usize), BasicError> {
        self.idx_navigator
            .fetch_block_cell_idx(sheet, block_cell_id)
    }
}

impl<'a> BlockRefResolverTrait for FormulaConnector<'a> {
    fn resolve_block_ref_name(&self, ref_name: &str) -> Option<(SheetId, BlockId)> {
        self.block_schema_manager.resolve_block_ref_name(ref_name)
    }

    fn resolve_block_field(
        &self,
        sheet_id: SheetId,
        block_id: BlockId,
        field: &str,
    ) -> Option<BlockFieldId> {
        self.block_schema_manager
            .resolve_field_id(sheet_id, block_id, field)
    }

    fn fetch_block_ref_name(&self, sheet_id: SheetId, block_id: BlockId) -> Option<String> {
        self.block_schema_manager
            .fetch_block_ref_name(sheet_id, block_id)
    }

    fn fetch_block_field_name(
        &self,
        sheet_id: SheetId,
        block_id: BlockId,
        field_id: BlockFieldId,
    ) -> Option<String> {
        self.block_schema_manager
            .fetch_field_name(sheet_id, block_id, field_id)
    }
}

impl<'a> logisheets_parser::context::ContextTrait for FormulaConnector<'a> {}

impl<'a> FormulaExecCtx for FormulaConnector<'a> {
    fn get_cell_id_by_shadow_id(&self, shadow_id: &u64) -> Option<(SheetId, CellId)> {
        self.sid_assigner.get_cell_id(*shadow_id)
    }

    fn lookup_range(&self, sheet_id: SheetId, range_id: RangeId) -> Option<Range> {
        self.range_manager.get_range(&sheet_id, &range_id)
    }

    fn lookup_range_id(&self, sheet_id: SheetId, range: &Range) -> Option<RangeId> {
        self.range_manager.get_range_id_assert(&sheet_id, range)
    }

    fn block_cell_role(&self, sheet_id: SheetId, cell: &BlockCellId) -> BlockCellRole {
        self.block_schema_manager.cell_role(sheet_id, cell)
    }

    fn analyzed_by(
        &self,
        sheet_id: SheetId,
        block_id: logisheets_base::BlockId,
    ) -> Vec<logisheets_base::BlockId> {
        self.id_navigator.analyzed_by(&sheet_id, block_id)
    }

    fn block_is_analysis(&self, sheet_id: SheetId, block_id: logisheets_base::BlockId) -> bool {
        self.id_navigator
            .get_block_place(&sheet_id, &block_id)
            .is_ok_and(|p| p.analyzes.is_some())
    }

    fn is_block_cell_templated(&self, sheet_id: SheetId, cell: &BlockCellId) -> bool {
        self.block_schema_manager
            .formula_for_block_cell(sheet_id, cell, self.analysis_of(sheet_id, cell.block_id))
            .is_some()
    }

    fn block_cell_template(
        &self,
        sheet_id: SheetId,
        cell: &BlockCellId,
    ) -> Option<crate::formula_manager::ctx::BlockCellTemplate> {
        let template = self.block_schema_manager.formula_for_block_cell(
            sheet_id,
            cell,
            self.analysis_of(sheet_id, cell.block_id),
        )?;
        let ctx = self.block_cell_row_substitutes(sheet_id, cell)?;
        Some(crate::formula_manager::ctx::BlockCellTemplate {
            template,
            siblings: ctx.siblings,
            key_value: ctx.key_value,
        })
    }

    fn block_cell_at_key(
        &self,
        sheet_id: SheetId,
        cell: &BlockCellId,
        key: &str,
        field: &str,
    ) -> Option<BlockCellId> {
        let block_id = cell.block_id;
        let bp = self
            .id_navigator
            .get_block_place(&sheet_id, &block_id)
            .ok()?;
        let key_cells = self
            .block_schema_manager
            .get_all_key_cell_ids_by_block(sheet_id, block_id, bp)?;
        let tm = &*self.text_id_manager;
        let text_fetcher = |id: TextId| tm.get_string(&id).unwrap_or_default();
        // Keys are compared by their rendered string, the same way
        // BLOCKREF matches them, so `#FIELD("v","Y1")` and
        // `BLOCKREF("m","Y1","v")` agree on what row "Y1" is.
        let matched = key_cells.into_iter().find(|id| {
            self.container
                .get_cell(sheet_id, &CellId::BlockCell(*id))
                .map(|c| c.value.to_string(&text_fetcher) == key)
                .unwrap_or(false)
        })?;
        self.block_schema_manager.partially_resolve_by_block(
            sheet_id,
            block_id,
            matched,
            &field.to_string(),
        )
    }

    fn block_cell_shadow_template(
        &self,
        sheet_id: SheetId,
        cell: &BlockCellId,
        kind: crate::sid_assigner::ShadowKind,
    ) -> Option<String> {
        match kind {
            // Not the stored template — the EFFECTIVE rule: what the field's
            // declaration implies (required / unique / membership /
            // reference), ANDed with what its author wrote. Composing it here,
            // at the single point where the shadow's formula is materialized,
            // is what makes the declaration mean the same thing in every host
            // and lets a rename regenerate the rule instead of leaving a
            // stale copy behind. See `block_manager::derived_rules`.
            crate::sid_assigner::ShadowKind::Validation => {
                crate::block_manager::derived_rules::effective_validation(
                    self.block_schema_manager,
                    self.enum_set_manager,
                    sheet_id,
                    cell,
                    self.analysis_of(sheet_id, cell.block_id),
                )
            }
            crate::sid_assigner::ShadowKind::UserEditable => self
                .block_schema_manager
                .editability_for_block_cell(sheet_id, cell),
            // Conditional formatting shadows are driven by the sheet's cf
            // rules, not by a block schema field template.
            crate::sid_assigner::ShadowKind::ConditionalFormat
            | crate::sid_assigner::ShadowKind::ConditionalFormatScale => None,
        }
    }

    fn allocate_block_cell_shadow_id(
        &mut self,
        sheet_id: SheetId,
        cell: &BlockCellId,
        kind: crate::sid_assigner::ShadowKind,
    ) -> u64 {
        self.sid_assigner
            .get_shawdow_id(sheet_id, CellId::BlockCell(*cell), kind)
    }

    fn find_block_cell_shadow_id(
        &self,
        sheet_id: SheetId,
        cell: &BlockCellId,
        kind: crate::sid_assigner::ShadowKind,
    ) -> Option<u64> {
        self.sid_assigner
            .find_shadow_id(sheet_id, CellId::BlockCell(*cell), kind)
    }

    fn block_cell_row_substitutes(
        &self,
        sheet_id: SheetId,
        cell: &BlockCellId,
    ) -> Option<crate::formula_manager::ctx::BlockCellRowContext> {
        let siblings = self
            .block_schema_manager
            .siblings_for_block_cell(sheet_id, cell)?;
        // Resolve the key cell's current string value. May be empty if
        // the row was just inserted and the caller hasn't written the
        // key yet — `#KEY` then substitutes to `""`, which is a
        // semantically correct (if useless) value.
        let key_value = match self
            .block_schema_manager
            .key_cell_for_block_cell(sheet_id, cell)
        {
            Some(key_cell) => self
                .container
                .get_cell(sheet_id, &CellId::BlockCell(key_cell))
                .map(|c| {
                    let tm = &*self.text_id_manager;
                    let text_fetcher = |id: TextId| tm.get_string(&id).unwrap_or_default();
                    c.value.to_string(&text_fetcher)
                })
                .unwrap_or_default(),
            None => String::new(),
        };
        Some(crate::formula_manager::ctx::BlockCellRowContext {
            siblings,
            key_value,
        })
    }

    fn get_range_deps(&self, vertex: &Vertex) -> Vec<Vertex> {
        let (sheet_id, range_id) = match vertex {
            Vertex::Range(s, r) => (s, r),
            _ => return Vec::new(),
        };

        let range = match self.range_manager.get_range(sheet_id, range_id) {
            Some(r) => r,
            None => return Vec::new(),
        };

        let sheet_mgr = match self.range_manager.get_sheet_manager_assert(sheet_id) {
            Some(mgr) => mgr,
            None => return Vec::new(),
        };

        // A reference to a full column of a linked record region depends on the
        // BLOCK column (so it tracks the block as it grows). Resolve it here, at
        // dependency-build time, using the current links — the formula's own
        // range id is left untouched (`A1:A2`), so save/load keeps the facade.
        // The block may be on ANOTHER sheet (cross-sheet link); depend on its
        // field vertices there.
        if let Range::Normal(nr) = &range {
            use crate::range_manager::link::{LinkRef, NavLink, resolve_normal};
            if let LinkRef::Column { sheet: tgt, block } =
                resolve_normal(&NavLink(self.id_navigator), *sheet_id, &sheet_mgr.links, nr)
            {
                return self.block_field_deps(tgt, &block);
            }
            // Passthrough / Invalid keep the literal range: an invalid record
            // reference is a `#VALUE!` at calc time and has no block deps.
        }

        // Both shortcuts below give the same answer as the sheet-wide scan at
        // the bottom, which costs one position lookup per single-cell
        // reference on the sheet. Run once per reference a new formula
        // makes, that scan made entering n formulas O(n²): 13k formulas took
        // half a minute.
        match range {
            // A single cell has no member cells but itself, and the formula
            // already depends on that vertex.
            Range::Normal(NormalRange::Single(_)) => Vec::new(),
            Range::Normal(ref normal_range) => {
                // A rectangle smaller than the sheet's set of single-cell
                // references: look its own cells up instead.
                if let NormalRange::AddrRange(start, end) = normal_range {
                    if let Some(deps) = self.single_cells_in_rect(
                        sheet_id,
                        start,
                        end,
                        sheet_mgr.normal_range_to_id.len(),
                    ) {
                        return deps;
                    }
                }
                sheet_mgr
                    .normal_range_to_id
                    .iter()
                    .filter_map(|(r, id)| match r {
                        NormalRange::Single(cell) => {
                            match cell_in_normal_range(self, sheet_id, cell, normal_range) {
                                Ok(true) => Some(Vertex::Range(*sheet_id, *id)),
                                _ => None,
                            }
                        }
                        _ => None,
                    })
                    .collect()
            }
            // As for a normal cell: nothing inside but itself. The scan below
            // found nothing for a single cell either (`cell_in_block_range`
            // answers false), but only after placing every block cell on the
            // sheet, so entering a block of n formulas was O(n²).
            Range::Block(BlockRange::Single(_)) => Vec::new(),
            Range::Block(ref block_range) => {
                // A rectangle smaller than the sheet's set of single block
                // cell references: look its own cells up instead.
                if let BlockRange::AddrRange(start, end) = block_range {
                    if let Some(mut deps) = self.single_block_cells_in_rect(
                        sheet_id,
                        start,
                        end,
                        sheet_mgr.block_range_to_id.len(),
                    ) {
                        deps.extend(self.block_field_deps(*sheet_id, block_range));
                        return deps;
                    }
                }
                let mut deps: Vec<Vertex> = sheet_mgr
                    .block_range_to_id
                    .iter()
                    .filter_map(|(r, id)| match r {
                        BlockRange::Single(cell) => {
                            match cell_in_block_range(self, sheet_id, cell, block_range) {
                                Ok(true) => Some(Vertex::Range(*sheet_id, *id)),
                                _ => None,
                            }
                        }
                        _ => None,
                    })
                    .collect();
                // The per-cell edges above only cover cells inside the range's
                // FIXED bounds. A block reference must ALSO follow the block as it
                // grows/shrinks — depend on its field column(s) + the whole block.
                deps.extend(self.block_field_deps(*sheet_id, block_range));
                deps
            }
            Range::Ephemeral(_) => Vec::new(),
        }
    }
}

impl<'a> FormulaConnector<'a> {
    /// [`Self::single_cells_in_rect`] for a block range: the single block cell
    /// references inside `start:end`, which lie in one block. `None` when the
    /// rectangle has more cells than `budget` or its corners cannot be placed.
    fn single_block_cells_in_rect(
        &self,
        sheet_id: &SheetId,
        start: &BlockCellId,
        end: &BlockCellId,
        budget: usize,
    ) -> Option<Vec<Vertex>> {
        let (sr, sc) = self.fetch_block_cell_index(sheet_id, start).ok()?;
        let (er, ec) = self.fetch_block_cell_index(sheet_id, end).ok()?;
        if er < sr || ec < sc {
            return Some(Vec::new());
        }
        let area = (er - sr + 1).checked_mul(ec - sc + 1)?;
        if area > budget {
            return None;
        }
        let ranges = &self
            .range_manager
            .get_sheet_manager_assert(sheet_id)?
            .block_range_to_id;
        let mut deps = Vec::new();
        for row in sr..=er {
            for col in sc..=ec {
                let Ok(cell) = self.fetch_block_cell_id(sheet_id, &start.block_id, row, col) else {
                    continue;
                };
                if let Some(id) = ranges.get(&BlockRange::Single(cell)) {
                    deps.push(Vertex::Range(*sheet_id, *id));
                }
            }
        }
        Some(deps)
    }

    /// The single-cell references inside the rectangle `start:end`, found by
    /// looking up each of its cells. `None` when the rectangle has more cells
    /// than `budget` (the sheet's count of references, which the caller then
    /// scans instead) or its corners cannot be placed.
    fn single_cells_in_rect(
        &self,
        sheet_id: &SheetId,
        start: &NormalCellId,
        end: &NormalCellId,
        budget: usize,
    ) -> Option<Vec<Vertex>> {
        let (sr, sc) = self
            .idx_navigator
            .fetch_normal_cell_idx(sheet_id, start)
            .ok()?;
        let (er, ec) = self
            .idx_navigator
            .fetch_normal_cell_idx(sheet_id, end)
            .ok()?;
        if er < sr || ec < sc {
            return Some(Vec::new());
        }
        let area = (er - sr + 1).checked_mul(ec - sc + 1)?;
        if area > budget {
            return None;
        }
        let ranges = &self
            .range_manager
            .get_sheet_manager_assert(sheet_id)?
            .normal_range_to_id;
        let mut deps = Vec::new();
        for row in sr..=er {
            for col in sc..=ec {
                let Ok(cell) = self.idx_navigator.fetch_norm_cell_id(sheet_id, row, col) else {
                    continue;
                };
                if let Some(id) = ranges.get(&NormalRange::Single(cell)) {
                    deps.push(Vertex::Range(*sheet_id, *id));
                }
            }
        }
        Some(deps)
    }
}

fn cell_in_normal_range<C: FormulaExecCtx>(
    ctx: &C,
    sheet_id: &SheetId,
    cell: &NormalCellId,
    range: &NormalRange,
) -> std::result::Result<bool, BasicError> {
    let (row, col) = ctx.fetch_normal_cell_index(sheet_id, cell)?;

    Ok(match range {
        NormalRange::Single(_) => false,
        NormalRange::RowRange(start, end) => {
            let s = ctx.fetch_row_index(sheet_id, start)?;
            let e = ctx.fetch_row_index(sheet_id, end)?;
            row >= s && row <= e
        }
        NormalRange::ColRange(start, end) => {
            let s = ctx.fetch_col_index(sheet_id, start)?;
            let e = ctx.fetch_col_index(sheet_id, end)?;
            col >= s && col <= e
        }
        NormalRange::AddrRange(start, end) => {
            let (sr, sc) = ctx.fetch_normal_cell_index(sheet_id, start)?;
            let (er, ec) = ctx.fetch_normal_cell_index(sheet_id, end)?;
            row >= sr && row <= er && col >= sc && col <= ec
        }
    })
}

fn cell_in_block_range<C: FormulaExecCtx>(
    ctx: &C,
    sheet_id: &SheetId,
    cell: &BlockCellId,
    range: &BlockRange,
) -> std::result::Result<bool, BasicError> {
    let (row, col) = ctx.fetch_block_cell_index(sheet_id, cell)?;

    Ok(match range {
        BlockRange::Single(_) => false,
        BlockRange::AddrRange(start, end) => {
            let (sr, sc) = ctx.fetch_block_cell_index(sheet_id, start)?;
            let (er, ec) = ctx.fetch_block_cell_index(sheet_id, end)?;
            row >= sr && row <= er && col >= sc && col <= ec
        }
    })
}
