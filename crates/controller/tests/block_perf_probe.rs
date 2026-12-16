//! Ignored probe: time and retained memory of formulas in and over a block,
//! against the same formulas in plain cells. Run with
//! `cargo test -p logisheets_controller --release --test block_perf_probe -- --ignored --nocapture`.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

use logisheets_controller::Workbook;
use logisheets_controller::edit_action::{
    BlockInput, CellInput, CreateBlock, CreateSheet, EditAction, EditPayload, PayloadsAction,
};

struct Counting;
static NOW: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        NOW.fetch_add(l.size(), Relaxed);
        unsafe { System.alloc(l) }
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        NOW.fetch_sub(l.size(), Relaxed);
        unsafe { System.dealloc(p, l) }
    }
    unsafe fn realloc(&self, p: *mut u8, l: Layout, new: usize) -> *mut u8 {
        if new > l.size() {
            NOW.fetch_add(new - l.size(), Relaxed);
        } else {
            NOW.fetch_sub(l.size() - new, Relaxed);
        }
        unsafe { System.realloc(p, l, new) }
    }
}

#[global_allocator]
static A: Counting = Counting;

fn col(mut c: usize) -> String {
    let mut s = String::new();
    c += 1;
    while c > 0 {
        s.insert(0, (b'A' + ((c - 1) % 26) as u8) as char);
        c = (c - 1) / 26;
    }
    s
}

fn run(wb: &mut Workbook, ps: Vec<EditPayload>, what: &str) {
    let t = std::time::Instant::now();
    let m0 = NOW.load(Relaxed);
    wb.handle_action(EditAction::Payloads(PayloadsAction {
        payloads: ps,
        undoable: false,
        init: false,
    }));
    let mb = (NOW.load(Relaxed) as f64 - m0 as f64) / 1e6;
    println!(
        "  {what:<12} {:>8.0} ms  {mb:>8.1} MB retained",
        t.elapsed().as_secs_f64() * 1e3
    );
}

fn probe(s_cnt: usize, d_cnt: usize, as_block: bool) {
    println!(
        "{} S={s_cnt} D={d_cnt}",
        if as_block { "block " } else { "normal" }
    );
    let mut wb = Workbook::default();
    let input = |sheet_idx, row, col, content: String| {
        EditPayload::CellInput(CellInput {
            sheet_idx,
            row,
            col,
            content,
        })
    };
    let mut ps = vec![EditPayload::CreateSheet(CreateSheet {
        idx: 1,
        new_name: "x".into(),
    })];
    for d in 0..d_cnt {
        for s in 0..s_cnt {
            ps.push(input(
                1,
                d + 1,
                s + 1,
                format!("{}", ((d * 7 + s * 13) as f64).sin()),
            ));
        }
    }
    run(&mut wb, ps, "data");

    let last = col(s_cnt);
    let mut ps = vec![EditPayload::CreateSheet(CreateSheet {
        idx: 2,
        new_name: "r".into(),
    })];
    if as_block {
        ps.push(EditPayload::CreateBlock(CreateBlock {
            sheet_idx: 2,
            id: 1,
            master_row: 0,
            master_col: 0,
            row_cnt: d_cnt + 1,
            col_cnt: s_cnt + 1,
            owner: None,
            modify_policy: None,
            permissions: None,
            description: None,
            analyzes: None,
            pivot: None,
        }));
    }
    for d in 0..d_cnt {
        for s in 0..s_cnt {
            let f = format!(
                "=RANK.EQ(x!{}{},x!$B{}:${last}{})",
                col(s + 1),
                d + 2,
                d + 2,
                d + 2
            );
            ps.push(if as_block {
                EditPayload::BlockInput(BlockInput {
                    sheet_idx: 2,
                    block_id: 1,
                    row: d + 1,
                    col: s + 1,
                    input: f,
                })
            } else {
                input(2, d + 1, s + 1, f)
            });
        }
    }
    run(&mut wb, ps, "rank grid");
    // PROBE_HOLD=<secs>: pause here, on the block run, so a heap tool can
    // look (MallocStackLogging=1, then `malloc_history <pid> -allBySize`).
    if as_block {
        if let Some(secs) = std::env::var("PROBE_HOLD")
            .ok()
            .and_then(|s| s.parse().ok())
        {
            println!("  holding {secs} s, pid {}", std::process::id());
            std::thread::sleep(std::time::Duration::from_secs(secs));
        }
    }

    let mut ps = vec![EditPayload::CreateSheet(CreateSheet {
        idx: 3,
        new_name: "ic".into(),
    })];
    for d in 0..d_cnt {
        ps.push(input(
            3,
            d + 1,
            1,
            format!("=AVERAGE(r!B{}:{last}{})", d + 2, d + 2),
        ));
    }
    run(&mut wb, ps, "reader");
}

#[test]
#[ignore]
fn formulas_in_and_over_a_block() {
    let s: usize = std::env::var("PROBE_S")
        .map(|v| v.parse().unwrap())
        .unwrap_or(100);
    let d: usize = std::env::var("PROBE_D")
        .map(|v| v.parse().unwrap())
        .unwrap_or(200);
    probe(s, d, false);
    probe(s, d, true);
}
