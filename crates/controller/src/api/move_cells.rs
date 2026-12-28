//! What cutting cells and pasting them elsewhere does to formulas.
//!
//! A **read-only query**, like [`fill`](super::FillRange): it answers which
//! formulas have to be rewritten and to what. The caller sends those inputs in
//! the same transaction that writes the cells at their new place and clears the
//! old one, so the move is one undo step.

use std::collections::BTreeSet;

use gents_derives::TS;
use logisheets_base::{BlockRange, CellId, NormalRange, Range, SheetId};

use super::Workbook;
use crate::a1_refs::{Moved, follow_move};
use crate::edit_action::{CellInput, DefineName};
use crate::formula_manager::Vertex;

/// A rectangle of cells, 0-based and inclusive. Whole columns run to the last
/// row a sheet can have, whole rows to the last column.
#[derive(Debug, Clone, Copy)]
pub struct MoveCellsRange {
    pub start_row: usize,
    pub start_col: usize,
    pub end_row: usize,
    pub end_col: usize,
}

/// The formulas a move of cells rewrites.
#[derive(Debug, Clone, TS)]
#[ts(file_name = "move_plan.ts", rename_all = "camelCase")]
pub struct MovePlan {
    /// The moved cells' own formulas, at the cells' new places.
    pub moved: Vec<CellInput>,
    /// Formulas elsewhere that read the moved cells and follow them.
    pub followers: Vec<CellInput>,
    /// Defined names that pointed into the moved cells and follow them.
    pub names: Vec<DefineName>,
    /// How many formulas read the moved cells but cannot follow: those of a
    /// block's computed column or of a validation or formatting rule, which
    /// belong to the rule. They go on reading the old place.
    pub left_behind: usize,
}

impl Workbook {
    /// Plan moving `src` of sheet `src_sheet` so that its first cell lands on
    /// (`dst_row`, `dst_col`) of sheet `dst_sheet`. Both sheets are 0-based
    /// indices. As in Excel, a reference follows when all of it was moved and
    /// stays when only part of it was.
    pub fn plan_move_cells(
        &self,
        src_sheet: usize,
        src: MoveCellsRange,
        dst_sheet: usize,
        dst_row: usize,
        dst_col: usize,
    ) -> crate::errors::Result<MovePlan> {
        let ws = self.get_sheet_by_idx(src_sheet)?;
        let status = &self.controller.status;
        let src_id = ws.sheet_id();
        let dst_id = self.get_sheet_by_idx(dst_sheet)?.sheet_id();
        let src_name = self.get_sheet_name_by_idx(src_sheet)?;
        let dst_name = self.get_sheet_name_by_idx(dst_sheet)?;
        let moved = Moved {
            sheet: &src_name,
            start_row: src.start_row,
            start_col: src.start_col,
            end_row: src.end_row,
            end_col: src.end_col,
            dst_sheet: &dst_name,
            dst_row,
            dst_col,
        };
        let inside = |sheet: SheetId, row: usize, col: usize| {
            sheet == src_id
                && (src.start_row..=src.end_row).contains(&row)
                && (src.start_col..=src.end_col).contains(&col)
        };
        // Cells the move writes over: whatever they held is gone.
        let overwritten = |sheet: SheetId, row: usize, col: usize| {
            sheet == dst_id
                && (dst_row..=dst_row + (src.end_row - src.start_row)).contains(&row)
                && (dst_col..=dst_col + (src.end_col - src.start_col)).contains(&col)
        };

        let mut plan = MovePlan {
            moved: vec![],
            followers: vec![],
            names: vec![],
            left_behind: 0,
        };

        let used = ws.get_sheet_dimension()?;
        for row in src.start_row..=src.end_row.min(used.max_row) {
            for col in src.start_col..=src.end_col.min(used.max_col) {
                let formula = ws.get_formula(row, col)?;
                if formula.is_empty() {
                    continue;
                }
                plan.moved.push(CellInput {
                    sheet_idx: dst_sheet,
                    row: row - src.start_row + dst_row,
                    col: col - src.start_col + dst_col,
                    content: format!("={}", follow_move(&formula, &src_name, &dst_name, &moved)),
                });
            }
        }

        // Ordered, so the same move always gives the same transaction.
        let mut readers = BTreeSet::new();
        for (dep, owners) in status.formula_manager.graph.rdeps.iter() {
            let Vertex::Range(sheet, range) = dep else {
                continue;
            };
            if *sheet != src_id {
                continue;
            }
            let Some(rect) = ws.resolve_range_rect(*sheet, *range) else {
                continue;
            };
            let rows =
                rect.all_rows && src.start_row == 0 && src.end_row + 1 >= crate::a1_refs::MAX_ROWS
                    || !rect.all_rows && src.start_row <= rect.r0 && rect.r1 <= src.end_row;
            let cols =
                rect.all_cols && src.start_col == 0 && src.end_col + 1 >= crate::a1_refs::MAX_COLS
                    || !rect.all_cols && src.start_col <= rect.c0 && rect.c1 <= src.end_col;
            if rows && cols {
                readers.extend(owners.iter().cloned());
            }
        }
        for reader in readers {
            match reader {
                Vertex::Name(id) => {
                    let Some((_, name)) = status.name_id_manager.get_string(&id) else {
                        continue;
                    };
                    let Some(info) = self
                        .get_defined_names()
                        .into_iter()
                        .find(|n| n.name == name)
                    else {
                        continue;
                    };
                    plan.names.push(DefineName {
                        name,
                        // Every reference in it names its sheet already; a
                        // home no sheet is called keeps the new ones named.
                        formula: follow_move(&info.formula, "", "", &moved),
                        sheet_idx: dst_sheet,
                    });
                }
                Vertex::Range(sheet, range) => {
                    let cell = match status.range_manager.get_range(&sheet, &range) {
                        Some(Range::Normal(NormalRange::Single(c))) => CellId::NormalCell(c),
                        Some(Range::Block(BlockRange::Single(c))) => CellId::BlockCell(c),
                        Some(Range::Ephemeral(id)) => {
                            // A rule on a moved cell reads that cell itself;
                            // only a rule elsewhere is left behind.
                            let target = self.controller.sid_assigner.get_cell_id(id);
                            let at_home = target.is_some_and(|(s, c)| {
                                status
                                    .navigator
                                    .fetch_cell_idx(&s, &c)
                                    .is_ok_and(|(r, c)| inside(s, r, c))
                            });
                            plan.left_behind += usize::from(!at_home);
                            continue;
                        }
                        _ => continue,
                    };
                    let (row, col) = status.navigator.fetch_cell_idx(&sheet, &cell)?;
                    if inside(sheet, row, col) || overwritten(sheet, row, col) {
                        continue;
                    }
                    let sheet_idx = self.get_sheet_idx_by_id(sheet)?;
                    let reader = self.get_sheet_by_idx(sheet_idx)?;
                    if reader.is_computed(&cell) {
                        plan.left_behind += 1;
                        continue;
                    }
                    let name = self.get_sheet_name_by_idx(sheet_idx)?;
                    let formula = reader.get_formula(row, col)?;
                    let followed = follow_move(&formula, &name, &name, &moved);
                    if followed == formula {
                        // Reads them in a way the text cannot follow, such as
                        // a range over several sheets.
                        plan.left_behind += 1;
                        continue;
                    }
                    plan.followers.push(CellInput {
                        sheet_idx,
                        row,
                        col,
                        content: format!("={}", followed),
                    });
                }
                _ => {}
            }
        }
        Ok(plan)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Value;
    use crate::edit_action::{
        BindFormSchema, CellClear, CreateBlock, CreateSheet, EditAction, EditPayload,
        PayloadsAction, ReproduceCells, SchemaFieldSpec, StatusCode,
    };

    fn apply(wb: &mut Workbook, payloads: Vec<EditPayload>) {
        let r = wb.handle_action(EditAction::Payloads(PayloadsAction {
            payloads,
            undoable: true,
            init: false,
        }));
        assert!(matches!(r.status, StatusCode::Ok(_)), "{:?}", r.status);
    }

    fn input(sheet_idx: usize, row: usize, col: usize, content: &str) -> EditPayload {
        EditPayload::CellInput(CellInput {
            sheet_idx,
            row,
            col,
            content: content.to_string(),
        })
    }

    fn number(wb: &Workbook, sheet: usize, row: usize, col: usize) -> f64 {
        match wb
            .get_sheet_by_idx(sheet)
            .unwrap()
            .get_value(row, col)
            .unwrap()
        {
            Value::Number(n) => n,
            v => panic!("{v:?} at {row},{col}"),
        }
    }

    fn formula(wb: &Workbook, sheet: usize, row: usize, col: usize) -> String {
        wb.get_sheet_by_idx(sheet)
            .unwrap()
            .get_formula(row, col)
            .unwrap()
    }

    /// Copy one cell of `from` to (`row`, `col`) of `to`.
    fn copy(wb: &Workbook, from: (usize, usize, usize), to: (usize, usize, usize)) -> EditPayload {
        let ws = wb.get_sheet_by_idx(from.0).unwrap();
        EditPayload::ReproduceCells(ReproduceCells {
            sheet_idx: to.0,
            start_row: to.1,
            start_col: to.2,
            cells: vec![ws.get_reproducible_cell(from.1, from.2).unwrap()],
        })
    }

    /// A1 = 2, B1 = 5, C1 = A1*10 on the first of two sheets.
    fn book() -> Workbook {
        let mut wb = Workbook::default();
        apply(
            &mut wb,
            vec![
                EditPayload::CreateSheet(CreateSheet {
                    idx: 1,
                    new_name: "Other".to_string(),
                }),
                input(0, 0, 0, "2"),
                input(0, 0, 1, "5"),
                input(0, 0, 2, "=A1*10"),
            ],
        );
        wb
    }

    #[test]
    fn a_copied_formula_takes_its_references_along() {
        let mut wb = book();
        let p = copy(&wb, (0, 0, 2), (0, 0, 3));
        apply(&mut wb, vec![p]);
        assert_eq!(formula(&wb, 0, 0, 3), "B1 * 10");
        assert_eq!(number(&wb, 0, 0, 3), 50.);
        // On another sheet it reads that sheet's cells.
        let p = copy(&wb, (0, 0, 2), (1, 0, 2));
        apply(&mut wb, vec![input(1, 0, 0, "7"), p]);
        assert_eq!(formula(&wb, 1, 0, 2), "A1 * 10");
        assert_eq!(number(&wb, 1, 0, 2), 70.);
    }

    #[test]
    fn a_copied_value_replaces_a_formula_and_reaches_its_readers() {
        let mut wb = book();
        apply(&mut wb, vec![input(0, 0, 4, "=C1+1")]);
        let p = copy(&wb, (0, 0, 1), (0, 0, 2));
        apply(&mut wb, vec![p]);
        assert_eq!(formula(&wb, 0, 0, 2), "");
        assert_eq!(number(&wb, 0, 0, 2), 5.);
        assert_eq!(number(&wb, 0, 0, 4), 6.);
        // Editing what the old formula read must not bring it back.
        apply(&mut wb, vec![input(0, 0, 0, "9")]);
        assert_eq!(number(&wb, 0, 0, 2), 5.);
        wb.undo();
        wb.undo();
        assert_eq!(formula(&wb, 0, 0, 2), "A1 * 10");
        assert_eq!(number(&wb, 0, 0, 4), 21.);
    }

    #[test]
    fn copied_text_stays_text() {
        let mut wb = book();
        apply(&mut wb, vec![input(0, 5, 5, "'001")]);
        let p = copy(&wb, (0, 5, 5), (0, 6, 5));
        apply(&mut wb, vec![p]);
        let v = wb.get_sheet_by_idx(0).unwrap().get_value(6, 5).unwrap();
        assert!(matches!(&v, Value::Str(s) if s == "001"), "{v:?}");
    }

    #[test]
    fn a_cell_before_the_first_is_an_error_not_a_panic() {
        let mut wb = book();
        let ws = wb.get_sheet_by_idx(0).unwrap();
        let cells = vec![
            ws.get_reproducible_cell(3, 3).unwrap(),
            ws.get_reproducible_cell(0, 0).unwrap(),
        ];
        let r = wb.handle_action(EditAction::Payloads(PayloadsAction {
            payloads: vec![EditPayload::ReproduceCells(ReproduceCells {
                sheet_idx: 0,
                start_row: 0,
                start_col: 0,
                cells,
            })],
            undoable: true,
            init: false,
        }));
        assert!(matches!(r.status, StatusCode::Err(_)));
    }

    #[test]
    fn a_move_carries_its_readers() {
        let mut wb = book();
        apply(
            &mut wb,
            vec![
                input(0, 5, 0, "=SUM(A1:B1)"),
                input(0, 6, 0, "=SUM(A1:C1)"),
                input(1, 0, 0, "=Sheet1!$A$1"),
                EditPayload::DefineName(DefineName {
                    name: "Rate".to_string(),
                    formula: "Sheet1!$A$1".to_string(),
                    sheet_idx: 0,
                }),
                input(1, 1, 0, "=Rate*2"),
            ],
        );
        let src = MoveCellsRange {
            start_row: 0,
            start_col: 0,
            end_row: 0,
            end_col: 1,
        };
        let plan = wb.plan_move_cells(0, src, 1, 9, 3).unwrap();
        assert_eq!(plan.left_behind, 0);
        assert!(plan.moved.is_empty());
        let ws = wb.get_sheet_by_idx(0).unwrap();
        let cells = (0..2)
            .map(|c| ws.get_reproducible_cell(0, c).unwrap())
            .collect();
        let mut payloads: Vec<EditPayload> = (0..2)
            .map(|col| {
                EditPayload::CellClear(CellClear {
                    sheet_idx: 0,
                    row: 0,
                    col,
                })
            })
            .collect();
        payloads.push(EditPayload::ReproduceCells(ReproduceCells {
            sheet_idx: 1,
            start_row: 9,
            start_col: 3,
            cells,
        }));
        payloads.extend(plan.followers.into_iter().map(EditPayload::CellInput));
        payloads.extend(plan.names.into_iter().map(EditPayload::DefineName));
        apply(&mut wb, payloads);

        assert_eq!(formula(&wb, 0, 0, 2), "Other!D10 * 10");
        assert_eq!(number(&wb, 0, 0, 2), 20.);
        assert_eq!(formula(&wb, 0, 5, 0), "SUM(Other!D10:E10)");
        assert_eq!(number(&wb, 0, 5, 0), 7.);
        // Only two of its three cells moved.
        assert_eq!(formula(&wb, 0, 6, 0), "SUM(A1:C1)");
        assert_eq!(formula(&wb, 1, 0, 0), "$D$10");
        assert_eq!(number(&wb, 1, 1, 0), 4.);
        wb.undo();
        assert_eq!(formula(&wb, 0, 0, 2), "A1 * 10");
        assert_eq!(number(&wb, 0, 0, 2), 20.);
        assert_eq!(number(&wb, 1, 1, 0), 4.);
    }

    #[test]
    fn a_moved_formula_keeps_reading_what_it_read() {
        let wb = book();
        let src = MoveCellsRange {
            start_row: 0,
            start_col: 1,
            end_row: 0,
            end_col: 2,
        };
        let plan = wb.plan_move_cells(0, src, 0, 3, 3).unwrap();
        assert_eq!(plan.moved.len(), 1);
        assert_eq!(plan.moved[0].content, "=A1 * 10");
        assert_eq!((plan.moved[0].row, plan.moved[0].col), (3, 4));
        let plan = wb.plan_move_cells(0, src, 1, 0, 0).unwrap();
        assert_eq!(plan.moved[0].content, "=Sheet1!A1 * 10");
    }

    /// A block at A3:B4 whose second column is computed from the first.
    fn book_with_block() -> Workbook {
        let mut wb = book();
        let id = wb.get_available_block_id(0).unwrap();
        apply(
            &mut wb,
            vec![
                EditPayload::CreateBlock(CreateBlock {
                    sheet_idx: 0,
                    id,
                    master_row: 2,
                    master_col: 0,
                    row_cnt: 2,
                    col_cnt: 2,
                    owner: None,
                    modify_policy: None,
                    permissions: None,
                    description: None,
                    analyzes: None,
                    pivot: None,
                }),
                EditPayload::BindFormSchema(BindFormSchema {
                    ref_name: "rec".into(),
                    sheet_idx: 0,
                    block_id: id,
                    field_from: 0,
                    key_idx: 0,
                    fields: vec![
                        SchemaFieldSpec::new("qty", "r0"),
                        SchemaFieldSpec::new("total", "r1")
                            .with_value_formula(Some("=#FIELD(\"qty\")*2".into())),
                    ],
                    row: true,
                    header_idx: None,
                    unique_together: None,
                }),
                input(0, 2, 0, "10"),
            ],
        );
        wb
    }

    #[test]
    fn every_pasted_cell_reaches_its_readers_not_only_the_last() {
        let mut wb = book();
        apply(
            &mut wb,
            vec![
                input(0, 4, 4, "=E1+1"),
                input(0, 4, 5, "=F1+1"),
                input(0, 4, 6, "=SUM(E1:F1)"),
            ],
        );
        let ws = wb.get_sheet_by_idx(0).unwrap();
        let cells = (0..2)
            .map(|c| ws.get_reproducible_cell(0, c).unwrap())
            .collect();
        apply(
            &mut wb,
            vec![EditPayload::ReproduceCells(ReproduceCells {
                sheet_idx: 0,
                start_row: 0,
                start_col: 4,
                cells,
            })],
        );
        assert_eq!(number(&wb, 0, 4, 4), 3.);
        assert_eq!(number(&wb, 0, 4, 5), 6.);
        assert_eq!(number(&wb, 0, 4, 6), 7.);
    }

    #[test]
    fn a_paste_skips_a_computed_column_and_fills_the_rest() {
        let mut wb = book_with_block();
        let ws = wb.get_sheet_by_idx(0).unwrap();
        let cells = (0..2)
            .map(|c| ws.get_reproducible_cell(0, c).unwrap())
            .collect();
        apply(
            &mut wb,
            vec![EditPayload::ReproduceCells(ReproduceCells {
                sheet_idx: 0,
                start_row: 2,
                start_col: 0,
                cells,
            })],
        );
        assert_eq!(number(&wb, 0, 2, 0), 2.);
        assert_eq!(number(&wb, 0, 2, 1), 4.);
    }

    #[test]
    fn a_computed_column_that_read_the_moved_cell_is_reported() {
        let wb = book_with_block();
        let src = MoveCellsRange {
            start_row: 2,
            start_col: 0,
            end_row: 2,
            end_col: 0,
        };
        let plan = wb.plan_move_cells(0, src, 0, 9, 9).unwrap();
        assert!(plan.followers.is_empty());
        assert_eq!(plan.left_behind, 1);
    }
}
