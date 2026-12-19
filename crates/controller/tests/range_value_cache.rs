//! Ranges read by many formulas in one pass are fetched once
//! (`RangeValueCache` in the calc connector). Whatever is cached, every
//! formula must read what a fresh fetch would: checked here against values
//! computed directly, across edits and with data cells that are formulas
//! computed in the same pass as their readers.

use logisheets_controller::edit_action::{
    CellInput, CreateSheet, EditAction, EditPayload, PayloadsAction,
};
use logisheets_controller::{Value, Workbook};

const S: usize = 12; // symbols, across
const D: usize = 15; // days, down

fn col(mut c: usize) -> String {
    let mut s = String::new();
    c += 1;
    while c > 0 {
        s.insert(0, (b'A' + ((c - 1) % 26) as u8) as char);
        c = (c - 1) / 26;
    }
    s
}

fn put(sheet_idx: usize, row: usize, c: usize, content: String) -> EditPayload {
    EditPayload::CellInput(CellInput {
        sheet_idx,
        row,
        col: c,
        content,
    })
}

fn run(wb: &mut Workbook, payloads: Vec<EditPayload>) {
    wb.handle_action(EditAction::Payloads(PayloadsAction {
        payloads,
        undoable: true,
        init: false,
    }));
}

fn num(wb: &Workbook, sheet: usize, row: usize, c: usize) -> Option<f64> {
    match wb
        .get_sheet_by_idx(sheet)
        .unwrap()
        .get_value(row, c)
        .unwrap()
    {
        Value::Number(n) => Some(n),
        _ => None,
    }
}

/// Sheet 0 `x`: the data, some of it formulas over sheet 1 `y`. Sheet 2
/// `r`: per cell a rank, count, mean over its row, and a 3-day window.
fn build(data: &[Vec<f64>]) -> Workbook {
    let mut wb = Workbook::default();
    run(
        &mut wb,
        vec![
            EditPayload::CreateSheet(CreateSheet {
                idx: 1,
                new_name: "y".into(),
            }),
            EditPayload::CreateSheet(CreateSheet {
                idx: 2,
                new_name: "r".into(),
            }),
        ],
    );
    let mut ps = vec![];
    for d in 0..D {
        for s in 0..S {
            let v = data[d][s];
            // Every third cell is a formula on y, computed in the same pass
            // as the rows that read it.
            if (d + s) % 3 == 0 {
                ps.push(put(1, d, s, format!("{v}")));
                ps.push(put(0, d, s, format!("=y!{}{}*1", col(s), d + 1)));
            } else {
                ps.push(put(0, d, s, format!("{v}")));
            }
        }
    }
    for d in 0..D {
        let row = format!("Sheet1!$A${r}:${e}${r}", r = d + 1, e = col(S - 1));
        for s in 0..S {
            let x = format!("Sheet1!{}{}", col(s), d + 1);
            ps.push(put(2, d, 4 * s, format!("=RANK.EQ({x},{row},1)")));
            ps.push(put(2, d, 4 * s + 1, format!("=COUNT({row})")));
            ps.push(put(2, d, 4 * s + 2, format!("=AVERAGE({row})")));
            if d >= 2 {
                let w = format!("Sheet1!{c}{}:{c}{}", d - 1, d + 1, c = col(s));
                ps.push(put(
                    2,
                    d,
                    4 * s + 3,
                    format!("=IF(COUNT({w})<3,NA(),AVERAGE({w}))"),
                ));
            }
        }
    }
    run(&mut wb, ps);
    wb
}

fn check(wb: &Workbook, data: &[Vec<f64>]) {
    for d in 0..D {
        let row = &data[d];
        let mean = row.iter().sum::<f64>() / S as f64;
        for s in 0..S {
            let x = row[s];
            let rank = 1 + row.iter().filter(|&&v| v < x).count();
            assert_eq!(
                num(wb, 2, d, 4 * s),
                Some(rank as f64),
                "rank at day {d}, symbol {s}"
            );
            assert_eq!(num(wb, 2, d, 4 * s + 1), Some(S as f64), "count at day {d}");
            let got = num(wb, 2, d, 4 * s + 2).unwrap();
            assert!(
                (got - mean).abs() < 1e-9,
                "mean at day {d}: {got} vs {mean}"
            );
            if d >= 2 {
                let w = (data[d - 2][s] + data[d - 1][s] + data[d][s]) / 3.;
                let got = num(wb, 2, d, 4 * s + 3).unwrap();
                assert!((got - w).abs() < 1e-9, "window at day {d}, symbol {s}");
            }
        }
    }
}

fn data(seed: u64) -> Vec<Vec<f64>> {
    let mut x = seed;
    (0..D)
        .map(|_| {
            (0..S)
                .map(|_| {
                    x = x
                        .wrapping_mul(6364136223846793005)
                        .wrapping_add(1442695040888963407);
                    // Few distinct values, so ranks tie.
                    ((x >> 33) % 9) as f64
                })
                .collect()
        })
        .collect()
}

#[test]
fn shared_rows_and_windows_read_what_a_fresh_fetch_would() {
    let mut d = data(7);
    let mut wb = build(&d);
    check(&wb, &d);

    // Edit plain data cells, and data cells reached through sheet y: the
    // next pass must not see the old row.
    let mut ps = vec![];
    for (k, (day, s)) in [(0, 1), (4, 0), (7, 5), (14, 11), (9, 3)]
        .iter()
        .enumerate()
    {
        let v = 20. + k as f64;
        d[*day][*s] = v;
        let sheet = if (day + s) % 3 == 0 { 1 } else { 0 };
        ps.push(put(sheet, *day, *s, format!("{v}")));
    }
    run(&mut wb, ps);
    check(&wb, &d);

    // Then a whole row at once, in one transaction.
    let mut ps = vec![];
    for s in 0..S {
        d[6][s] = (S - s) as f64;
        let sheet = if (6 + s) % 3 == 0 { 1 } else { 0 };
        ps.push(put(sheet, 6, s, format!("{}", d[6][s])));
    }
    run(&mut wb, ps);
    check(&wb, &d);

    // Undo and redo recompute from the history, not from the cache.
    wb.handle_action(EditAction::Undo);
    let before = data(7);
    let mut mid = before.clone();
    for (k, (day, s)) in [(0, 1), (4, 0), (7, 5), (14, 11), (9, 3)]
        .iter()
        .enumerate()
    {
        mid[*day][*s] = 20. + k as f64;
    }
    check(&wb, &mid);
    wb.handle_action(EditAction::Redo);
    check(&wb, &d);
}

/// A cycle writes its cells while formulas in it read ranges over them:
/// a range two of them read must not hand the second one what the cycle
/// has since overwritten.
#[test]
fn a_cycle_over_a_shared_range_reads_what_it_wrote() {
    let mut wb = Workbook::default();
    run(
        &mut wb,
        vec![
            put(0, 1, 1, "5".into()),             // B2
            put(0, 0, 1, "=A1".into()),           // B1, in the cycle
            put(0, 0, 0, "=SUM(B1:B2)".into()),   // A1, in the cycle
            put(0, 1, 0, "=COUNT(B1:B2)".into()), // A2 reads the same range
            put(0, 2, 0, "=SUM(B1:B2)".into()),   // A3, a second reader outside
        ],
    );
    // What the engine computes with no cache at all (iterative calculation
    // runs the cycle to its limit).
    assert_eq!(num(&wb, 0, 0, 0), Some(5000.0));
    assert_eq!(num(&wb, 0, 0, 1), Some(4995.0));
    assert_eq!(num(&wb, 0, 1, 0), Some(2.0));
    assert_eq!(num(&wb, 0, 2, 0), Some(5000.0));
}
