use super::test_script;

#[test]
fn test_insert_row() {
    test_script("tests/shift/insert_row.script");
}

#[test]
fn test_delete_row() {
    test_script("tests/shift/delete_row.script");
}

#[test]
fn test_insert_col() {
    test_script("tests/shift/insert_col.script");
}

#[test]
fn test_delete_col() {
    test_script("tests/shift/delete_col.script");
}

/// OFFSET builds its range at calc time. Wiping the rows and columns that
/// hold the formula must not leave that range's dependency behind: a second
/// wipe used to resolve the gone cell and reject the whole transaction.
#[test]
fn test_wipe_twice_after_offset() {
    use logisheets::{EditAction, Workbook};
    use logisheets_controller::edit_action::{
        CellInput, DeleteCols, DeleteRows, EditPayload, PayloadsAction, StatusCode,
    };

    let mut wb = Workbook::default();
    let mut run = |payloads: Vec<EditPayload>| {
        let r = wb.handle_action(EditAction::Payloads(PayloadsAction {
            payloads,
            undoable: false,
            init: false,
        }));
        assert!(matches!(r.status, StatusCode::Ok(_)), "{:?}", r.status);
    };
    let input = |row, col, content: &str| {
        EditPayload::CellInput(CellInput {
            sheet_idx: 0,
            row,
            col,
            content: content.to_string(),
        })
    };
    let wipe = || {
        vec![
            EditPayload::DeleteRows(DeleteRows {
                sheet_idx: 0,
                start: 0,
                count: 1000,
            }),
            EditPayload::DeleteCols(DeleteCols {
                sheet_idx: 0,
                start: 0,
                count: 60,
            }),
        ]
    };
    run(vec![
        input(1, 1, "1"),
        input(2, 1, "2"),
        input(3, 1, "3"),
        input(0, 4, "2"),
    ]);
    run(vec![input(1, 4, "=SUM(OFFSET(B1,1,0,E1,1))")]);
    run(wipe());
    run(wipe());
}
