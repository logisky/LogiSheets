use crate::{BlockCellId, BlockFieldId, BlockId, SheetId};

pub trait BlockRefTrait {
    fn get_all_keys(&self, ref_name: &str) -> Vec<(String, SheetId, BlockCellId)>;
    fn get_all_fields(&self, ref_name: &str) -> Vec<String>;
    fn resolve(
        &self,
        ref_name: &str,
        key: &String,
        field: &String,
    ) -> Option<(SheetId, BlockCellId)>;

    fn get_all_keys_by_block(
        &self,
        sheet_id: SheetId,
        block_id: BlockId,
    ) -> Vec<(String, SheetId, BlockCellId)>;
    /// The key cells of every row that has one, in row order — what
    /// `get_all_keys_by_block` returns minus the key TEXT. For a caller that
    /// takes every row regardless of key (`BLOCKREFS(…, "*", …)`), rendering
    /// each key to a string only to match it against `*` was wasted work done
    /// once per row per read.
    fn get_all_key_cells_by_block(
        &self,
        sheet_id: SheetId,
        block_id: BlockId,
    ) -> Vec<(SheetId, BlockCellId)>;
    fn get_all_fields_by_block(&self, sheet_id: SheetId, block_id: BlockId) -> Vec<String>;
    fn resolve_by_block(
        &self,
        sheet_id: SheetId,
        block_id: BlockId,
        key: &String,
        field: &String,
    ) -> Option<(SheetId, BlockCellId)>;

    /// Resolve `field` on the row whose KEY CELL is `key_cell` — the id that
    /// `get_all_keys_by_block` already returns beside each key.
    ///
    /// Use this, not `resolve_by_block`, when walking every row: resolving by
    /// key TEXT re-enumerates all keys to find one (quadratic over a column),
    /// and when two rows share a key it lands every one of them on the first —
    /// exactly the state a `unique` rule exists to report.
    fn resolve_by_key_cell(
        &self,
        sheet_id: SheetId,
        block_id: BlockId,
        key_cell: BlockCellId,
        field: &String,
    ) -> Option<(SheetId, BlockCellId)>;

    /// Resolve a single block-cell using the stable field id (preferred path
    /// after the parse-time id resolution).
    fn resolve_by_block_field_id(
        &self,
        sheet_id: SheetId,
        block_id: BlockId,
        key: &String,
        field_id: BlockFieldId,
    ) -> Option<(SheetId, BlockCellId)>;

    /// Returns `(field_name, field_id)` pairs for a block.
    fn get_all_field_ids_by_block(
        &self,
        sheet_id: SheetId,
        block_id: BlockId,
    ) -> Vec<(String, BlockFieldId)>;

    /// Lookup a field id from a field name within a block (used at parse time).
    fn resolve_field_id(
        &self,
        sheet_id: SheetId,
        block_id: BlockId,
        field: &str,
    ) -> Option<BlockFieldId>;

    /// Inverse of `resolve_field_id` — used for unparse.
    fn fetch_field_name(
        &self,
        sheet_id: SheetId,
        block_id: BlockId,
        field_id: BlockFieldId,
    ) -> Option<String>;
}

/// Resolves a `BlockRef` ref-name into a stable `(sheet_id, block_id)` pair, and
/// resolves field names to stable ids. Used by the parser to do the
/// id-substitution at parse time.
pub trait BlockRefResolverTrait {
    fn resolve_block_ref_name(&self, ref_name: &str) -> Option<(SheetId, BlockId)>;

    fn resolve_block_field(
        &self,
        sheet_id: SheetId,
        block_id: BlockId,
        field: &str,
    ) -> Option<BlockFieldId>;

    fn fetch_block_ref_name(&self, sheet_id: SheetId, block_id: BlockId) -> Option<String>;

    fn fetch_block_field_name(
        &self,
        sheet_id: SheetId,
        block_id: BlockId,
        field_id: BlockFieldId,
    ) -> Option<String>;
}
