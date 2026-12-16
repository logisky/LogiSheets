use imbl::HashMap;
use logisheets_base::{BlockRange, EphemeralId, NormalRange, Range, RangeId, SheetId};

#[derive(Debug, Clone, Default)]
pub struct RangeManager {
    data: HashMap<SheetId, SheetRangeManager>,
}

impl RangeManager {
    pub fn new() -> Self {
        RangeManager {
            data: HashMap::new(),
        }
    }

    pub fn get_range(&self, sheet_id: &SheetId, range_id: &RangeId) -> Option<Range> {
        self.data.get(sheet_id)?.get_range(range_id)
    }

    pub fn get_range_id_assert(&self, sheet_id: &SheetId, range: &Range) -> Option<RangeId> {
        self.data.get(sheet_id)?.get_range_id_assert(range)
    }

    pub fn get_range_id(&mut self, sheet_id: &SheetId, range: &Range) -> RangeId {
        if let Some(sheet_manager) = self.data.get_mut(sheet_id) {
            sheet_manager.get_range_id(range)
        } else {
            let mut manager = SheetRangeManager::new();
            let result = manager.get_range_id(range);
            self.data.insert(*sheet_id, manager);
            result
        }
    }

    pub fn remove_range_id(&mut self, sheet_id: &SheetId, range_id: &RangeId) {
        if let Some(sheet_manager) = self.data.get_mut(sheet_id) {
            sheet_manager.remove_range_id(range_id)
        }
    }

    /// Link a source normal range on `sheet_id` to a backing block range, so
    /// references to the source resolve to the block. See `SheetRangeManager`.
    pub fn add_link(
        &mut self,
        sheet_id: &SheetId,
        source: NormalRange,
        target_sheet: SheetId,
        target: BlockRange,
    ) {
        self.get_sheet_range_manager(sheet_id)
            .add_link(source, target_sheet, target)
    }

    pub fn remove_link(&mut self, sheet_id: &SheetId, source: &NormalRange) {
        if let Some(sheet_manager) = self.data.get_mut(sheet_id) {
            sheet_manager.remove_link(source)
        }
    }

    pub fn get_link(
        &self,
        sheet_id: &SheetId,
        source: &NormalRange,
    ) -> Option<(SheetId, BlockRange)> {
        self.data.get(sheet_id)?.get_link(source)
    }

    pub fn get_sheet_manager_assert(&self, sheet_id: &SheetId) -> Option<&SheetRangeManager> {
        self.data.get(sheet_id)
    }

    pub fn get_sheet_range_manager(&mut self, sheet_id: &SheetId) -> &mut SheetRangeManager {
        if !self.data.contains_key(sheet_id) {
            self.data.insert(*sheet_id, SheetRangeManager::new());
        }
        self.data.get_mut(sheet_id).unwrap()
    }

    pub fn add_sheet_range_manager(
        &mut self,
        sheet_id: &SheetId,
        sheet_manager: SheetRangeManager,
    ) {
        self.data.insert(*sheet_id, sheet_manager);
    }
}

#[derive(Debug, Clone)]
pub struct SheetRangeManager {
    /// Change normal ranges only through `set_normal_range` /
    /// `remove_normal_range`, which keep `multi_normal_ranges` in step.
    ///
    /// OrdMap, not HashMap: one entry per cell typed in, and imbl's HashMap
    /// costs 6-9x the entry size (32-slot nodes allocated whole) against ~2x.
    pub id_to_normal_range: imbl::OrdMap<RangeId, NormalRange>,
    pub normal_range_to_id: imbl::OrdMap<NormalRange, RangeId>,
    /// The multi-cell entries of `id_to_normal_range`. Every input registers
    /// a single-cell range for its own cell, so those are nearly all of them;
    /// an input only has to test whether it falls inside the multi-cell ones,
    /// and scanning the whole map made a bulk input quadratic.
    pub multi_normal_ranges: HashMap<RangeId, NormalRange>,
    /// Change block ranges only through `set_block_range` /
    /// `remove_block_range`, which keep `multi_block_ranges` in step.
    ///
    /// OrdMap for the same reason as the normal ranges: a block of formulas
    /// registers a range per cell, and as HashMaps these two cost a block
    /// grid ~1.4 KB a cell more than the same grid in plain cells.
    pub id_to_block_range: imbl::OrdMap<RangeId, BlockRange>,
    pub block_range_to_id: imbl::OrdMap<BlockRange, RangeId>,
    /// The multi-cell entries of `id_to_block_range`, for the same reason as
    /// `multi_normal_ranges`: a block of n formulas registers n single-cell
    /// ranges, and testing each input against all of them made filling the
    /// block quadratic.
    pub multi_block_ranges: HashMap<RangeId, BlockRange>,
    pub id_to_ephemeral_range: HashMap<RangeId, EphemeralId>,
    pub ephemeral_range_to_id: HashMap<EphemeralId, RangeId>,
    // Range links: a normal range the user references (e.g. `A1:A10`) is
    // transparently redirected to a block range that actually backs it. The
    // target is `(SheetId, BlockRange)` — the block may live on ANOTHER sheet
    // (cross-sheet link), e.g. the seller's `SUM(A1:A10)` on sheet 0 backed by a
    // hidden block on sheet 1. Resolution (calc value + dependency edges) is done
    // at reference-resolution time and navigates the block on its target sheet.
    // The source's own cells are left untouched (they become a facade).
    pub links: HashMap<NormalRange, (SheetId, BlockRange)>,
    pub next_id: RangeId,
}

impl SheetRangeManager {
    pub fn new() -> Self {
        SheetRangeManager {
            id_to_normal_range: imbl::OrdMap::new(),
            normal_range_to_id: imbl::OrdMap::new(),
            multi_normal_ranges: HashMap::new(),
            id_to_block_range: imbl::OrdMap::new(),
            block_range_to_id: imbl::OrdMap::new(),
            multi_block_ranges: HashMap::new(),
            id_to_ephemeral_range: HashMap::new(),
            ephemeral_range_to_id: HashMap::new(),
            links: HashMap::new(),
            next_id: 0,
        }
    }

    /// Redirect a source normal range to a backing block range on `target_sheet`
    /// (may differ from this sheet — a cross-sheet link).
    pub fn add_link(&mut self, source: NormalRange, target_sheet: SheetId, target: BlockRange) {
        self.links.insert(source, (target_sheet, target));
    }

    pub fn remove_link(&mut self, source: &NormalRange) {
        self.links.remove(source);
    }

    pub fn get_link(&self, source: &NormalRange) -> Option<(SheetId, BlockRange)> {
        self.links.get(source).copied()
    }

    /// Point `id` at `range`, dropping whatever normal range it had.
    pub fn set_normal_range(&mut self, id: RangeId, range: NormalRange) {
        self.remove_normal_range(&id);
        if !range.is_single() {
            self.multi_normal_ranges.insert(id, range.clone());
        }
        self.normal_range_to_id.insert(range.clone(), id);
        self.id_to_normal_range.insert(id, range);
    }

    pub fn remove_normal_range(&mut self, id: &RangeId) -> Option<NormalRange> {
        let range = self.id_to_normal_range.remove(id)?;
        self.normal_range_to_id.remove(&range);
        self.multi_normal_ranges.remove(id);
        Some(range)
    }

    /// Point `id` at `range`, dropping whatever block range it had.
    pub fn set_block_range(&mut self, id: RangeId, range: BlockRange) {
        self.remove_block_range(&id);
        if !range.is_single() {
            self.multi_block_ranges.insert(id, range);
        }
        self.block_range_to_id.insert(range, id);
        self.id_to_block_range.insert(id, range);
    }

    pub fn remove_block_range(&mut self, id: &RangeId) -> Option<BlockRange> {
        let range = self.id_to_block_range.remove(id)?;
        self.block_range_to_id.remove(&range);
        self.multi_block_ranges.remove(id);
        Some(range)
    }

    pub fn convert_normal_range_to_block_range(
        &mut self,
        normal_range: NormalRange,
        block_range: BlockRange,
    ) {
        if let Some(id) = self.normal_range_to_id.get(&normal_range).copied() {
            self.remove_normal_range(&id);
            self.set_block_range(id, block_range);
        }
    }

    pub fn get_range_id_assert(&self, range: &Range) -> Option<RangeId> {
        match range {
            Range::Normal(normal) => Some(self.normal_range_to_id.get(normal)?.clone()),
            Range::Block(b) => Some(self.block_range_to_id.get(b)?.clone()),
            Range::Ephemeral(e) => Some(self.ephemeral_range_to_id.get(e)?.clone()),
        }
    }

    pub fn get_range(&self, range_id: &RangeId) -> Option<Range> {
        if let Some(normal_range) = self.id_to_normal_range.get(range_id) {
            return Some(Range::Normal(normal_range.clone()));
        }
        if let Some(ephemeral_range) = self.id_to_ephemeral_range.get(range_id) {
            return Some(Range::Ephemeral(*ephemeral_range));
        }
        match self.id_to_block_range.get(range_id) {
            Some(block_range) => Some(Range::Block(block_range.clone())),
            None => None,
        }
    }

    pub fn remove_range_id(&mut self, range_id: &RangeId) {
        self.remove_normal_range(range_id);
        self.remove_block_range(range_id);
        if let Some(range) = self.id_to_ephemeral_range.remove(range_id) {
            self.ephemeral_range_to_id.remove(&range);
        }
    }

    pub fn get_range_id(&mut self, range: &Range) -> RangeId {
        // NOTE: link resolution (a record column → its block column, or an
        // invalid record reference) is done a level up in `FormulaConnector`
        // and the calc engine, which have navigator access for the index math.
        // This assigns/returns ids for concrete ranges only.
        match range {
            Range::Normal(normal_range) => match self.normal_range_to_id.get(normal_range) {
                Some(id) => *id,
                None => {
                    let r = normal_range.clone();
                    let id = if r.is_single() {
                        self.next_id
                    } else {
                        self.next_id + u16::MAX as u32
                    };
                    self.set_normal_range(id, r);
                    self.next_id += 1;
                    id
                }
            },
            Range::Block(block_range) => match self.block_range_to_id.get(block_range) {
                Some(id) => *id,
                None => {
                    let r = block_range.clone();
                    let id = if r.is_single() {
                        self.next_id
                    } else {
                        self.next_id + u16::MAX as u32
                    };
                    self.set_block_range(id, r);
                    self.next_id += 1;
                    id
                }
            },
            Range::Ephemeral(v) => match self.ephemeral_range_to_id.get(v) {
                Some(id) => *id,
                None => {
                    let id = self.next_id;
                    self.ephemeral_range_to_id.insert(*v, id);
                    self.id_to_ephemeral_range.insert(id, *v);
                    self.next_id += 1;
                    id
                }
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use logisheets_base::{BlockCellId, NormalCellId};

    // Link storage: add/get/remove. Resolution (record column → block, invalid
    // record reference → #VALUE) lives a level up in `FormulaConnector` / the
    // calc engine (they have the navigator for index math) and is covered by the
    // api-level tests; here we just check the map plumbing.
    #[test]
    fn link_storage_add_get_remove() {
        let mut rm = RangeManager::new();
        let sheet: SheetId = 0;
        let source = NormalRange::AddrRange(
            NormalCellId { row: 0, col: 0 },
            NormalCellId { row: 9, col: 0 },
        );
        let target = BlockRange::AddrRange(
            BlockCellId {
                block_id: 1,
                row: 0,
                col: 0,
            },
            BlockCellId {
                block_id: 1,
                row: 1,
                col: 0,
            },
        );

        // Cross-sheet: source on sheet 0, block on sheet 1.
        let tgt_sheet: SheetId = 1;
        rm.add_link(&sheet, source, tgt_sheet, target);
        assert_eq!(rm.get_link(&sheet, &source), Some((tgt_sheet, target)));

        // A plain normal range still resolves to a normal id (no redirect here).
        let id = rm.get_range_id(&sheet, &Range::Normal(source));
        assert_eq!(rm.get_range(&sheet, &id), Some(Range::Normal(source)));

        rm.remove_link(&sheet, &source);
        assert_eq!(rm.get_link(&sheet, &source), None);
    }
}
