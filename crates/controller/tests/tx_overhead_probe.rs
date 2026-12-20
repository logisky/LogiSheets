//! What a one-cell transaction costs in a workbook full of formulas. Ignored:
//! `cargo test -p logisheets_controller --release --test tx_overhead_probe -- --ignored --nocapture`

use logisheets_controller::Workbook;
use logisheets_controller::edit_action::{
    CellInput, CreateSheet, EditAction, EditPayload, PayloadsAction,
};

fn col(mut c: usize) -> String {
    let mut s = String::new();
    c += 1;
    while c > 0 {
        s.insert(0, (b'A' + ((c - 1) % 26) as u8) as char);
        c = (c - 1) / 26;
    }
    s
}

const S: usize = 300;
const D: usize = 200;

fn run(wb: &mut Workbook, ps: Vec<EditPayload>) {
    wb.handle_action(EditAction::Payloads(PayloadsAction {
        payloads: ps,
        undoable: false,
        init: false,
    }));
}

fn one_cell(wb: &mut Workbook, label: &str) {
    let t = std::time::Instant::now();
    let n = std::env::var("TX_PROBE_N")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(5);
    for i in 0..n {
        run(
            wb,
            vec![EditPayload::CellInput(CellInput {
                sheet_idx: 1,
                row: D + 5,
                col: 1,
                content: i.to_string(),
            })],
        );
    }
    println!(
        "{label}: one-cell tx {:.0} ms",
        t.elapsed().as_secs_f64() * 1000. / n as f64
    );
}

#[test]
#[ignore]
fn one_cell_transaction_cost() {
    let mut wb = Workbook::default();
    let mut ps = vec![EditPayload::CreateSheet(CreateSheet {
        idx: 1,
        new_name: "d".into(),
    })];
    for d in 0..D {
        for s in 0..S {
            ps.push(EditPayload::CellInput(CellInput {
                sheet_idx: 1,
                row: d + 1,
                col: s + 1,
                content: format!("{}", 1. + ((d * 7919 + s * 104729) % 1000) as f64 / 100.),
            }));
        }
    }
    run(&mut wb, ps);
    one_cell(&mut wb, "values only");
    for g in 0..3 {
        let idx = 2 + g;
        let mut ps = vec![EditPayload::CreateSheet(CreateSheet {
            idx,
            new_name: format!("g{g}"),
        })];
        for d in 0..D {
            for s in 0..S {
                let c = col(s + 1);
                ps.push(EditPayload::CellInput(CellInput {
                    sheet_idx: idx,
                    row: d + 1,
                    col: s + 1,
                    content: format!("=IFERROR(d!{c}{}/d!{c}{}-1,\"\")", d + 3, d + 2),
                }));
            }
        }
        run(&mut wb, ps);
        one_cell(&mut wb, &format!("{} formula grids", g + 1));
    }
    if std::env::var("TX_PROBE_HOLD").is_ok() {
        // Edits only, for a profiler: `sample <pid>` once this prints.
        println!("holding {}", std::process::id());
        use std::io::Write;
        std::io::stdout().flush().ok();
        for _ in 0..40 {
            one_cell(&mut wb, "hold");
        }
    }
}
