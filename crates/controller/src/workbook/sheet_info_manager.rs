use imbl::{HashMap, HashSet, Vector};
use itertools::Itertools;
use logisheets_base::{SheetId, errors::BasicError};

use crate::edit_action::{DeleteCols, DeleteRows, EditPayload, InsertCols, InsertRows};

use super::ctx::SheetInfoExecCtx;
use super::freeze::FreezePanes;

const MAX_ROW_COUNT: u32 = 1_048_576;
const MAX_COL_COUNT: u32 = 16_384;

/// Frozen lines must leave at least one line to scroll.
fn check_lines(start: usize, count: usize, max: u32) -> Result<(), BasicError> {
    if start.saturating_add(count) < max as usize {
        return Ok(());
    }
    let count = u32::try_from(count).unwrap_or(u32::MAX);
    Err(BasicError::LineRangeOutOfSheet(count, start, max))
}

#[derive(Debug, Clone, Default)]
pub struct SheetInfoManager {
    pub pos: Vector<SheetId>,
    pub hiddens: HashSet<SheetId>,
    pub colors: HashMap<SheetId, String>,
    pub freezes: HashMap<SheetId, FreezePanes>,
}

impl SheetInfoManager {
    pub fn execute<C: SheetInfoExecCtx>(
        mut self,
        payload: &EditPayload,
        ctx: &mut C,
    ) -> Result<Self, BasicError> {
        match payload {
            EditPayload::CreateSheet(p) => {
                // A new sheet may land anywhere from the front to just past the
                // last one; `split_at` panics beyond that.
                if p.idx > self.pos.len() {
                    return Err(BasicError::SheetIdxExceed(self.pos.len()));
                }
                let (mut left, right) = self.pos.split_at(p.idx);
                let id = ctx.fetch_sheet_id(&p.new_name);
                left.push_back(id);
                left.append(right);
                ctx.has_updated();
                Ok(SheetInfoManager {
                    pos: left,
                    hiddens: self.hiddens,
                    colors: self.colors,
                    freezes: self.freezes,
                })
            }
            EditPayload::DeleteSheet(p) => {
                if p.idx >= self.pos.len() {
                    return Err(BasicError::SheetIdxExceed(self.pos.len()));
                }
                ctx.has_updated();
                let id = self.pos.remove(p.idx);
                self.hiddens.remove(&id);
                self.freezes.remove(&id);
                Ok(self)
            }
            EditPayload::SetSheetColor(p) => {
                let id = self
                    .get_sheet_id(p.idx)
                    .ok_or(BasicError::SheetIdxExceed(self.pos.len()))?;
                self.colors.insert(id, p.color.clone());
                ctx.has_updated();
                Ok(self)
            }
            EditPayload::SetSheetVisible(p) => {
                let id = self
                    .get_sheet_id(p.idx)
                    .ok_or(BasicError::SheetIdxExceed(self.pos.len()))?;
                self.hiddens.insert(id);
                ctx.has_updated();
                Ok(self)
            }
            EditPayload::SetFreezePanes(p) => {
                let id = self
                    .get_sheet_id(p.sheet_idx)
                    .ok_or(BasicError::SheetIdxExceed(self.pos.len()))?;
                check_lines(p.start_row, p.row_count, MAX_ROW_COUNT)?;
                check_lines(p.start_col, p.col_count, MAX_COL_COUNT)?;
                let freeze = FreezePanes::new(p.start_row, p.row_count, p.start_col, p.col_count);
                self.set_freeze(id, freeze);
                ctx.has_updated();
                Ok(self)
            }
            EditPayload::InsertRows(InsertRows { sheet_idx, .. })
            | EditPayload::DeleteRows(DeleteRows { sheet_idx, .. })
            | EditPayload::InsertCols(InsertCols { sheet_idx, .. })
            | EditPayload::DeleteCols(DeleteCols { sheet_idx, .. }) => {
                let Some(id) = self.get_sheet_id(*sheet_idx) else {
                    return Ok(self);
                };
                let Some(freeze) = self.freezes.get(&id).copied() else {
                    return Ok(self);
                };
                let followed = freeze.follow(payload);
                if followed != Some(freeze) {
                    self.set_freeze(id, followed);
                    ctx.has_updated();
                }
                Ok(self)
            }
            _ => Ok(self),
        }
    }

    pub fn set_freeze(&mut self, sheet_id: SheetId, freeze: Option<FreezePanes>) {
        match freeze {
            Some(f) => self.freezes.insert(sheet_id, f),
            None => self.freezes.remove(&sheet_id),
        };
    }

    pub fn get_freeze(&self, sheet_id: &SheetId) -> Option<FreezePanes> {
        self.freezes.get(sheet_id).copied()
    }

    pub fn is_hidden(&self, sheet_id: &SheetId) -> bool {
        self.hiddens.contains(sheet_id)
    }

    pub fn get_color(&self, sheet_id: &SheetId) -> Option<String> {
        self.colors.get(sheet_id).cloned()
    }

    pub fn get_sheet_id(&self, idx: usize) -> Option<SheetId> {
        let id = self.pos.get(idx)?;
        Some(id.clone())
    }

    pub fn get_sheet_idx(&self, id: &SheetId) -> Option<usize> {
        let result = self.pos.iter().find_position(|each| *each == id);
        match result {
            Some(r) => Some(r.0),
            None => None,
        }
    }
}
