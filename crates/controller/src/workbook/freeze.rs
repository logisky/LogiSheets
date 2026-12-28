//! Frozen rows and columns of a sheet, and their `<pane>` in the file.

use gents_derives::TS;
use logisheets_workbook::prelude::{
    CtPane, CtSheetView, CtSheetViews, StPane, StPaneState, StSheetViewType,
};

use crate::{
    edit_action::EditPayload, file_loader::utils::parse_cell, file_saver::utils::unparse_cell,
};

/// The lines that stay put while the rest of a sheet scrolls. A count of 0
/// leaves that direction free; at least one count is above 0.
///
/// `start_row` / `start_col` are 0 unless the panes were frozen while the view
/// was scrolled down or right: then, as in Excel, the frozen part begins there
/// and the lines before it are out of reach until the panes are unfrozen.
#[derive(Debug, Clone, Copy, PartialEq, Eq, TS)]
#[ts(file_name = "freeze_panes.ts", rename_all = "camelCase")]
pub struct FreezePanes {
    pub start_row: usize,
    pub row_count: usize,
    pub start_col: usize,
    pub col_count: usize,
}

impl FreezePanes {
    /// `None` when nothing would be frozen. The start of a free direction
    /// means nothing, so it is dropped.
    pub fn new(
        start_row: usize,
        row_count: usize,
        start_col: usize,
        col_count: usize,
    ) -> Option<Self> {
        (row_count > 0 || col_count > 0).then(|| FreezePanes {
            start_row: if row_count > 0 { start_row } else { 0 },
            row_count,
            start_col: if col_count > 0 { start_col } else { 0 },
            col_count,
        })
    }

    /// Where the panes stand once `payload` has inserted or deleted lines of
    /// their sheet: a line added among the frozen ones is frozen too.
    pub fn follow(self, payload: &EditPayload) -> Option<Self> {
        let mut rows = (self.start_row, self.row_count);
        let mut cols = (self.start_col, self.col_count);
        match payload {
            EditPayload::InsertRows(p) => rows = inserted(rows, p.start, p.count),
            EditPayload::DeleteRows(p) => rows = deleted(rows, p.start, p.count),
            EditPayload::InsertCols(p) => cols = inserted(cols, p.start, p.count),
            EditPayload::DeleteCols(p) => cols = deleted(cols, p.start, p.count),
            _ => return Some(self),
        }
        FreezePanes::new(rows.0, rows.1, cols.0, cols.1)
    }
}

fn inserted((start, count): (usize, usize), at: usize, n: usize) -> (usize, usize) {
    if at < start {
        (start + n, count)
    } else if at < start + count {
        (start, count + n)
    } else {
        (start, count)
    }
}

fn deleted((start, count): (usize, usize), at: usize, n: usize) -> (usize, usize) {
    let end = start + count;
    // How many of the lines before `line` go.
    let gone_before = |line: usize| line.min(at.saturating_add(n)).saturating_sub(at);
    let new_start = start - gone_before(start);
    (new_start, end - gone_before(end) - new_start)
}

/// The frozen panes a file's sheet view describes.
pub fn load_freeze(views: &CtSheetViews) -> Option<FreezePanes> {
    let view = views.sheet_views.first()?;
    let pane = view.pane.as_ref()?;
    // A `split` pane is a movable divider measured in twips, not a freeze.
    if pane.state == StPaneState::Split {
        return None;
    }
    let (start_row, start_col) = view
        .top_left_cell
        .as_deref()
        .and_then(parse_cell)
        .unwrap_or((0, 0));
    FreezePanes::new(
        start_row,
        pane.y_split.max(0.) as usize,
        start_col,
        pane.x_split.max(0.) as usize,
    )
}

/// The sheet views to write: the file's own, untouched while they still say
/// what `freeze` says, so that saving keeps the scroll position they carry.
pub fn save_freeze(
    kept: Option<CtSheetViews>,
    freeze: Option<FreezePanes>,
) -> Option<CtSheetViews> {
    if kept.as_ref().and_then(load_freeze) == freeze {
        return kept;
    }
    let mut views = kept.unwrap_or(CtSheetViews {
        sheet_views: vec![],
    });
    if views.sheet_views.is_empty() {
        views.sheet_views.push(default_view());
    }
    let view = &mut views.sheet_views[0];
    // These name panes that may no longer exist, which Excel calls corrupt.
    view.selection.clear();
    view.pivot_selection.clear();
    view.top_left_cell = freeze
        .filter(|f| f.start_row > 0 || f.start_col > 0)
        .map(|f| unparse_cell(f.start_row, f.start_col));
    view.pane = freeze.map(|f| CtPane {
        x_split: f.col_count as f64,
        y_split: f.row_count as f64,
        top_left_cell: Some(unparse_cell(
            f.start_row + f.row_count,
            f.start_col + f.col_count,
        )),
        active_pane: match (f.row_count > 0, f.col_count > 0) {
            (true, true) => StPane::BottomRight,
            (true, false) => StPane::BottomLeft,
            _ => StPane::TopRight,
        },
        state: StPaneState::Frozen,
    });
    Some(views)
}

/// A view with every attribute at the default the format gives it.
fn default_view() -> CtSheetView {
    CtSheetView {
        pane: None,
        selection: vec![],
        pivot_selection: vec![],
        window_protection: false,
        show_formulas: false,
        show_grid_lines: true,
        show_row_col_headers: true,
        show_zeros: true,
        right_to_left: false,
        tab_selected: false,
        show_ruler: true,
        show_outline_symbols: true,
        default_grid_color: true,
        show_white_space: true,
        view: StSheetViewType::Normal,
        top_left_cell: None,
        color_id: 64,
        zoom_scale: 100,
        zoom_scale_normal: 0,
        zoom_scale_sheet_layout_view: 0,
        zoom_scale_page_layout_view: 0,
        workbook_view_id: 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inserted_lines_join_the_frozen_ones_only_from_inside() {
        assert_eq!(inserted((0, 2), 0, 1), (0, 3));
        assert_eq!(inserted((0, 2), 1, 1), (0, 3));
        assert_eq!(inserted((0, 2), 2, 1), (0, 2));
        assert_eq!(inserted((4, 2), 1, 3), (7, 2));
    }

    #[test]
    fn deleted_lines_leave_the_frozen_ones() {
        assert_eq!(deleted((0, 2), 0, 1), (0, 1));
        assert_eq!(deleted((0, 2), 1, 5), (0, 1));
        assert_eq!(deleted((0, 2), 2, 5), (0, 2));
        assert_eq!(deleted((4, 2), 1, 2), (2, 2));
        assert_eq!(deleted((4, 3), 2, 3), (2, 2));
        assert_eq!(deleted((0, 2), 0, 9), (0, 0));
    }

    #[test]
    fn a_view_that_still_holds_is_kept_as_it_was() {
        let freeze = FreezePanes::new(0, 1, 0, 0);
        let mut views = save_freeze(None, freeze).unwrap();
        let pane = views.sheet_views[0].pane.as_mut().unwrap();
        pane.top_left_cell = Some("A500".into());
        let kept = save_freeze(Some(views), freeze).unwrap();
        let pane = kept.sheet_views[0].pane.as_ref().unwrap();
        assert_eq!(pane.top_left_cell.as_deref(), Some("A500"));
    }

    #[test]
    fn panes_frozen_away_from_the_corner_survive_a_save() {
        for freeze in [
            FreezePanes::new(4, 2, 0, 0),
            FreezePanes::new(0, 1, 3, 2),
            None,
        ] {
            let saved = save_freeze(save_freeze(None, FreezePanes::new(0, 9, 0, 9)), freeze);
            assert_eq!(load_freeze(&saved.unwrap()), freeze);
        }
    }
}
