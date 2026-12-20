//! BLOCKWINDOW("ref", key, "field", n): a field over the n records that end
//! at `key`, in the block's record order. Checked against the same windows
//! computed directly, through every way the records can change.

use logisheets_controller::edit_action::{
    BindFormSchema, BlockInput, CellInput, CreateBlock, EditAction, EditPayload, PayloadsAction,
    ReorderBlockLines, SchemaFieldSpec,
};
use logisheets_controller::{FormulaFormat, Value, Workbook};

const N: usize = 8; // records

fn run(wb: &mut Workbook, payloads: Vec<EditPayload>) {
    wb.handle_action(EditAction::Payloads(PayloadsAction {
        payloads,
        undoable: true,
        init: false,
    }));
}

fn cell(row: usize, col: usize, content: &str) -> EditPayload {
    EditPayload::CellInput(CellInput {
        sheet_idx: 0,
        row,
        col,
        content: content.into(),
    })
}

fn put(block: usize, row: usize, col: usize, input: &str) -> EditPayload {
    EditPayload::BlockInput(BlockInput {
        sheet_idx: 0,
        block_id: block,
        row,
        col,
        input: input.into(),
    })
}

/// A block at (row 0, `col`) of key + fields, records down the rows.
fn block(id: usize, col: usize, name: &str, fields: &[&str]) -> Vec<EditPayload> {
    let mut all = vec!["key"];
    all.extend_from_slice(fields);
    vec![
        EditPayload::CreateBlock(CreateBlock {
            sheet_idx: 0,
            id,
            master_row: 0,
            master_col: col,
            row_cnt: N,
            col_cnt: all.len(),
            owner: None,
            modify_policy: None,
            permissions: None,
            description: None,
            analyzes: None,
            pivot: None,
        }),
        EditPayload::BindFormSchema(BindFormSchema {
            ref_name: name.into(),
            sheet_idx: 0,
            block_id: id,
            field_from: 0,
            key_idx: 0,
            fields: all
                .iter()
                .enumerate()
                .map(|(i, f)| SchemaFieldSpec::new(*f, format!("{name}{i}")))
                .collect(),
            row: true,
            header_idx: None,
            unique_together: None,
        }),
    ]
}

fn key(r: usize) -> String {
    format!("d{r:02}")
}

fn v(wb: &Workbook, row: usize, col: usize) -> Value {
    wb.get_sheet_by_idx(0).unwrap().get_value(row, col).unwrap()
}

fn num(wb: &Workbook, row: usize, col: usize) -> f64 {
    match v(wb, row, col) {
        Value::Number(n) => n,
        other => panic!("({row}, {col}) is {other:?}"),
    }
}

/// Data block `d` (cols A–C: key, a, b) and, from column F on, per record r:
/// F = AVERAGE of a's 3-record window, G = its COUNT, H = SUM of b's 5.
fn setup(a: &[f64]) -> Workbook {
    let mut wb = Workbook::default();
    let mut ps = block(1, 0, "d", &["a", "b"]);
    for r in 0..N {
        ps.push(put(1, r, 0, &key(r)));
        ps.push(put(1, r, 1, &a[r].to_string()));
        ps.push(put(1, r, 2, &(r * 10).to_string()));
    }
    for r in 0..N {
        let k = key(r);
        ps.push(cell(
            r,
            5,
            &format!("=AVERAGE(BLOCKWINDOW(\"d\",\"{k}\",\"a\",3))"),
        ));
        ps.push(cell(
            r,
            6,
            &format!("=COUNT(BLOCKWINDOW(\"d\",\"{k}\",\"a\",3))"),
        ));
        ps.push(cell(
            r,
            7,
            &format!("=SUM(BLOCKWINDOW(\"d\",\"{k}\",\"b\",5))"),
        ));
    }
    run(&mut wb, ps);
    wb
}

/// What F, G at record r should read, given the a values in record order.
fn check(wb: &Workbook, a: &[f64]) {
    for r in 0..N {
        let w = &a[(r + 1).saturating_sub(3)..=r];
        let mean = w.iter().sum::<f64>() / w.len() as f64;
        assert!((num(wb, r, 5) - mean).abs() < 1e-9, "mean at {r}");
        assert_eq!(num(wb, r, 6), w.len() as f64, "count at {r}");
    }
}

#[test]
fn a_window_reads_the_records_up_to_its_key() {
    let a = [3., 1., 4., 1., 5., 9., 2., 6.];
    let mut wb = setup(&a);
    check(&wb, &a);
    // b: 0, 10, 20, ... — the 5 records ending at d06 are 20..60.
    assert_eq!(num(&wb, 6, 7), 200.);
    // Fewer records than asked at the top of the block.
    assert_eq!(num(&wb, 1, 7), 10.);

    // A field value changes: every window over it follows.
    let mut a2 = a;
    a2[3] = 100.;
    run(&mut wb, vec![put(1, 3, 1, "100")]);
    check(&wb, &a2);

    // Undo and redo.
    wb.handle_action(EditAction::Undo);
    check(&wb, &a);
    wb.handle_action(EditAction::Redo);
    check(&wb, &a2);
}

#[test]
fn a_window_follows_the_record_order_not_positions() {
    let a = [3., 1., 4., 1., 5., 9., 2., 6.];
    let mut wb = setup(&a);
    // Reverse the records: d07 is now first, and d00's window is the three
    // records before it in the NEW order (d02, d01, d00).
    let order: Vec<usize> = (0..N).rev().collect();
    run(
        &mut wb,
        vec![EditPayload::ReorderBlockLines(ReorderBlockLines {
            sheet_idx: 0,
            block_id: 1,
            is_row: true,
            new_order: order,
        })],
    );
    // F0 still asks for d00, which now sits last.
    let expect = (a[2] + a[1] + a[0]) / 3.;
    assert!((num(&wb, 0, 5) - expect).abs() < 1e-9);
    // d07 is first: a window of one.
    assert_eq!(num(&wb, 7, 6), 1.);
    assert_eq!(num(&wb, 7, 5), a[7]);
}

#[test]
fn renaming_a_key_moves_the_window_and_a_missing_key_is_an_error() {
    let a = [3., 1., 4., 1., 5., 9., 2., 6.];
    let mut wb = setup(&a);
    // Record 4 renamed: the formula asking for d04 finds nothing.
    run(&mut wb, vec![put(1, 4, 0, "x04")]);
    assert!(
        matches!(v(&wb, 4, 5), Value::Error(_)),
        "{:?}",
        v(&wb, 4, 5)
    );
    // A formula asking for the new key reads record 4's window.
    run(
        &mut wb,
        vec![cell(4, 9, "=AVERAGE(BLOCKWINDOW(\"d\",\"x04\",\"a\",3))")],
    );
    assert!((num(&wb, 4, 9) - (a[2] + a[3] + a[4]) / 3.).abs() < 1e-9);
    // The key can come from a cell.
    run(
        &mut wb,
        vec![
            cell(0, 10, "d06"),
            cell(1, 10, "=SUM(BLOCKWINDOW(\"d\",K1,\"b\",2))"),
        ],
    );
    assert_eq!(num(&wb, 1, 10), 110.);
}

#[test]
fn a_window_over_formulas_reads_them_computed_in_the_same_pass() {
    // Block `n` (cols M–N) holds formulas over block `d`; its windows are
    // computed in the same pass as the cells they read.
    let a = [3., 1., 4., 1., 5., 9., 2., 6.];
    let mut wb = setup(&a);
    let mut ps = block(2, 12, "n", &["x"]);
    for r in 0..N {
        ps.push(put(2, r, 0, &key(r)));
        ps.push(put(
            2,
            r,
            1,
            &format!("=BLOCKREF(\"d\",\"{}\",\"a\")*2", key(r)),
        ));
        ps.push(cell(
            r,
            16,
            &format!("=SUM(BLOCKWINDOW(\"n\",\"{}\",\"x\",2))", key(r)),
        ));
    }
    run(&mut wb, ps);
    let x = |r: usize| a[r] * 2.;
    for r in 1..N {
        assert_eq!(num(&wb, r, 16), x(r - 1) + x(r), "at {r}");
    }
    // Change a source value: the formula block and the windows over it move.
    run(&mut wb, vec![put(1, 5, 1, "0")]);
    assert_eq!(num(&wb, 5, 16), x(4));
    assert_eq!(num(&wb, 6, 16), a[6] * 2.);
}

#[test]
fn the_formula_keeps_its_name_and_exports_as_a_range() {
    let a = [3., 1., 4., 1., 5., 9., 2., 6.];
    let wb = setup(&a);
    let f = wb.get_sheet_by_idx(0).unwrap().get_formula(5, 5).unwrap();
    assert_eq!(f, "AVERAGE(BLOCKWINDOW(\"d\", \"d05\", \"a\", 3))");

    // Reopened, it is still a window and still computes.
    let back = Workbook::from_file(&wb.save().unwrap(), "w".into()).unwrap();
    let f = back.get_sheet_by_idx(0).unwrap().get_formula(5, 5).unwrap();
    assert!(f.contains("BLOCKWINDOW"), "{f}");
    check(&back, &a);

    // For Excel: the field's cells over those records, B4:B6.
    let out = Workbook::from_file(
        &wb.save_with_format(FormulaFormat::Coordinates).unwrap(),
        "x".into(),
    )
    .unwrap();
    let f = out.get_sheet_by_idx(0).unwrap().get_formula(5, 5).unwrap();
    assert_eq!(f, "AVERAGE(B4:B6)");
    assert!((num(&out, 5, 5) - (a[3] + a[4] + a[5]) / 3.).abs() < 1e-9);
}
