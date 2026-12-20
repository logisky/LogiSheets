//! Memory per cell, by formula kind: what a transaction leaves allocated
//! (retained) and the most it had allocated at once (peak). Ignored: run with
//! `cargo test -p logisheets_controller --release --test mem_probe -- --ignored --nocapture`.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

use logisheets_controller::Workbook;
use logisheets_controller::edit_action::{
    CellInput, CreateSheet, EditAction, EditPayload, PayloadsAction,
};

struct Counting;
static NOW: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        let n = NOW.fetch_add(l.size(), Relaxed) + l.size();
        PEAK.fetch_max(n, Relaxed);
        unsafe { System.alloc(l) }
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        NOW.fetch_sub(l.size(), Relaxed);
        unsafe { System.dealloc(p, l) }
    }
    unsafe fn realloc(&self, p: *mut u8, l: Layout, new: usize) -> *mut u8 {
        if new > l.size() {
            let n = NOW.fetch_add(new - l.size(), Relaxed) + new - l.size();
            PEAK.fetch_max(n, Relaxed);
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

const S: usize = 300;
const D: usize = 200;

fn at(sh: &str, d: usize, s: usize) -> String {
    format!("{}!{}{}", sh, col(s + 1), d + 2)
}
fn row(sh: &str, d: usize) -> String {
    format!("{}!$B${}:${}${}", sh, d + 2, col(S), d + 2)
}

fn grid(wb: &mut Workbook, idx: usize, name: &str, cell: &dyn Fn(usize, usize) -> String) {
    let mut ps = vec![EditPayload::CreateSheet(CreateSheet {
        idx,
        new_name: name.into(),
    })];
    for d in 0..D {
        for s in 0..S {
            ps.push(EditPayload::CellInput(CellInput {
                sheet_idx: idx,
                row: d + 1,
                col: s + 1,
                content: cell(d, s),
            }));
        }
    }
    let payload_bytes = NOW.load(Relaxed);
    let before = NOW.load(Relaxed);
    PEAK.store(before, Relaxed);
    let t0 = std::time::Instant::now();
    wb.handle_action(EditAction::Payloads(PayloadsAction {
        payloads: ps,
        undoable: false,
        init: false,
    }));
    let after = NOW.load(Relaxed);
    let peak = PEAK.load(Relaxed);
    let cells = (S * D) as f64;
    let _ = payload_bytes;
    println!(
        "{:<8} retained {:>6.0} B/cell  peak {:>6.0} B/cell  total {:>5} MB  {:.1} s",
        name,
        (after as f64 - before as f64) / cells,
        (peak - before) as f64 / cells,
        after >> 20,
        t0.elapsed().as_secs_f64()
    );
}

#[test]
#[ignore]
fn memory_per_cell() {
    let mut wb = Workbook::default();
    println!("{} x {}; start {} MB", S, D, NOW.load(Relaxed) >> 20);
    let mut i = 1;
    let mut g = |wb: &mut Workbook, name: &str, f: &dyn Fn(usize, usize) -> String| {
        grid(wb, i, name, f);
        i += 1;
    };
    g(&mut wb, "num", &|d, s| {
        format!("{}", 10.0 + ((d * 7 + s * 13) % 97) as f64 / 7.0)
    });
    g(&mut wb, "text", &|_, _| "=\"\"".into());
    g(&mut wb, "const", &|_, _| "=1+1".into());
    g(&mut wb, "ref", &|d, s| format!("={}*1", at("num", d, s)));
    g(&mut wb, "ret", &|d, s| {
        if d < 1 {
            "=\"\"".into()
        } else {
            format!(
                "=IFERROR({}/{}-1,\"\")",
                at("num", d, s),
                at("num", d - 1, s)
            )
        }
    });
    if let Ok(secs) = std::env::var("MEM_PROBE_HOLD") {
        // Hold the workbook so `malloc_history <pid> -allBySize` can see it.
        println!("pid {} holding", std::process::id());
        std::thread::sleep(std::time::Duration::from_secs(secs.parse().unwrap()));
        drop(wb);
        return;
    }
    g(&mut wb, "rank", &|d, s| {
        format!(
            "=IFERROR((RANK.EQ({},{},1)-1)/(COUNT({})-1),\"\")",
            at("ret", d, s),
            row("ret", d),
            row("ret", d)
        )
    });
    g(&mut wb, "win20", &|d, s| {
        if d < 19 {
            return "=\"\"".into();
        }
        let r = format!("num!{c}{}:{c}{}", d - 17, d + 2, c = col(s + 1));
        format!("=IFERROR(IF(COUNT({r})<20,NA(),AVERAGE({r})),\"\")")
    });
}

#[test]
#[ignore]
fn entry_sizes_and_map_overhead() {
    use logisheets_base::{CellId, CellValue};
    use std::mem::size_of;
    // Cell is CellValue + a u32 style id.
    println!(
        "CellId {}  CellValue {}  (CellId, CellValue, u32) {}",
        size_of::<CellId>(),
        size_of::<CellValue>(),
        size_of::<(CellId, CellValue, u32)>()
    );
    fn per_entry<const N: usize>() {
        let n = 60_000u64;
        let b = NOW.load(Relaxed);
        let mut m: imbl::HashMap<u64, [u8; N]> = imbl::HashMap::new();
        for i in 0..n {
            m.insert(i * 2654435761, [0; N]);
        }
        let hamt = (NOW.load(Relaxed) - b) as f64 / n as f64;
        let b = NOW.load(Relaxed);
        let mut o: imbl::OrdMap<u64, [u8; N]> = imbl::OrdMap::new();
        for i in 0..n {
            o.insert(i * 2654435761, [0; N]);
        }
        let ord = (NOW.load(Relaxed) - b) as f64 / n as f64;
        let b = NOW.load(Relaxed);
        let mut s: std::collections::HashMap<u64, [u8; N]> = Default::default();
        for i in 0..n {
            s.insert(i * 2654435761, [0; N]);
        }
        let std = (NOW.load(Relaxed) - b) as f64 / n as f64;
        println!(
            "entry {:>4} B: imbl HashMap {hamt:>6.0}  imbl OrdMap {ord:>6.0}  std HashMap {std:>6.0}  B/entry",
            8 + N
        );
        drop((m, o, s));
    }
    per_entry::<8>();
    per_entry::<32>();
    per_entry::<64>();
    per_entry::<128>();
}

/// factor-lab's loop: a base stays, each trial adds sheets and deletes them.
/// Live bytes after each delete should come back to the base's.
#[test]
#[ignore]
fn trial_sheets_give_their_memory_back() {
    use logisheets_controller::edit_action::DeleteSheet;
    let mut wb = Workbook::default();
    let live = || NOW.load(Relaxed) >> 20;
    grid(&mut wb, 1, "num", &|d, s| {
        format!("{}", 10.0 + ((d * 7 + s * 13) % 97) as f64 / 7.0)
    });
    grid(&mut wb, 2, "ret", &|d, s| {
        if d < 1 {
            "=\"\"".into()
        } else {
            format!(
                "=IFERROR({}/{}-1,\"\")",
                at("num", d, s),
                at("num", d - 1, s)
            )
        }
    });
    println!("base live {} MB", live());
    for round in 0..3 {
        grid(&mut wb, 3, "f", &|d, s| {
            if d < 4 {
                return "=\"\"".into();
            }
            format!(
                "=IFERROR(-({}/{}-1),\"\")",
                at("num", d, s),
                at("num", d - 4, s)
            )
        });
        grid(&mut wb, 4, "fr", &|d, s| {
            format!(
                "=IFERROR((RANK.EQ({},{},1)-1)/(COUNT({})-1),\"\")",
                at("f", d, s),
                row("f", d),
                row("f", d)
            )
        });
        let with = live();
        for idx in [4, 3] {
            wb.handle_action(EditAction::Payloads(PayloadsAction {
                payloads: vec![EditPayload::DeleteSheet(DeleteSheet { idx })],
                undoable: false,
                init: false,
            }));
        }
        println!(
            "round {round}: with trial {with} MB, after delete {} MB",
            live()
        );
    }
    if let Ok(secs) = std::env::var("MEM_PROBE_HOLD") {
        println!("pid {} holding", std::process::id());
        std::thread::sleep(std::time::Duration::from_secs(secs.parse().unwrap()));
    }
}

/// The same grids as plain cells and as blocks (key `date`, a field per
/// symbol, header row), and a 20-day window as a range and as BLOCKWINDOW.
#[test]
#[ignore]
fn blocks_against_plain_cells() {
    use logisheets_controller::edit_action::{
        BindFormSchema, BlockInput, CreateBlock, SchemaFieldSpec,
    };
    let mut wb = Workbook::default();
    let mut i = 1;
    let mut g =
        |wb: &mut Workbook, name: &str, block: bool, f: &dyn Fn(usize, usize) -> String| {
            let idx = i;
            i += 1;
            if std::env::var("MEM_PROBE_HOLD_BEFORE").ok().as_deref() == Some(name) {
                println!("pid {} holding", std::process::id());
                std::thread::sleep(std::time::Duration::from_secs(60));
                std::process::exit(0);
            }
            if !block {
                return grid(wb, idx, name, f);
            }
            let put = |row, c, input: String| {
                EditPayload::BlockInput(BlockInput {
                    sheet_idx: idx,
                    block_id: 1,
                    row,
                    col: c,
                    input,
                })
            };
            let mut ps = vec![
                EditPayload::CreateSheet(CreateSheet {
                    idx,
                    new_name: name.into(),
                }),
                EditPayload::CreateBlock(CreateBlock {
                    sheet_idx: idx,
                    id: 1,
                    master_row: 0,
                    master_col: 0,
                    row_cnt: D + 1,
                    col_cnt: S + 1,
                    owner: None,
                    modify_policy: None,
                    permissions: None,
                    description: None,
                    analyzes: None,
                    pivot: None,
                }),
            ];
            ps.push(put(0, 0, "date".into()));
            for s in 0..S {
                ps.push(put(0, s + 1, format!("=\"{}\"", 600000 + s)));
            }
            for d in 0..D {
                ps.push(put(d + 1, 0, format!("k{d:04}")));
                for s in 0..S {
                    ps.push(put(d + 1, s + 1, f(d, s)));
                }
            }
            let mut fields = vec![SchemaFieldSpec::new("date", format!("{name}0"))];
            fields.extend((0..S).map(|s| {
                SchemaFieldSpec::new(format!("{}", 600000 + s), format!("{name}{}", s + 1))
            }));
            ps.push(EditPayload::BindFormSchema(BindFormSchema {
                ref_name: name.into(),
                sheet_idx: idx,
                block_id: 1,
                field_from: 0,
                key_idx: 0,
                fields,
                row: true,
                header_idx: Some(0),
                unique_together: None,
            }));
            let before = NOW.load(Relaxed);
            PEAK.store(before, Relaxed);
            let t0 = std::time::Instant::now();
            wb.handle_action(EditAction::Payloads(PayloadsAction {
                payloads: ps,
                undoable: false,
                init: false,
            }));
            let after = NOW.load(Relaxed);
            let cells = (S * D) as f64;
            println!(
                "{:<8} retained {:>6.0} B/cell  peak {:>6.0} B/cell  total {:>5} MB  {:.1} s",
                name,
                (after as f64 - before as f64) / cells,
                (PEAK.load(Relaxed) - before) as f64 / cells,
                after >> 20,
                t0.elapsed().as_secs_f64()
            );
        };
    let num = |d: usize, s: usize| format!("{}", 10.0 + ((d * 7 + s * 13) % 97) as f64 / 7.0);
    g(&mut wb, "num", false, &num);
    g(&mut wb, "bnum", true, &num);
    g(&mut wb, "ref", false, &|d, s| {
        format!("=IFERROR({}*1,\"\")", at("num", d, s))
    });
    g(&mut wb, "bref", true, &|d, s| {
        format!("=IFERROR({}*1,\"\")", at("num", d, s))
    });
    g(&mut wb, "win20", false, &|d, s| {
        if d < 19 {
            return "=\"\"".into();
        }
        let r = format!("num!{c}{}:{c}{}", d - 17, d + 2, c = col(s + 1));
        format!("=IFERROR(IF(COUNT({r})<20,NA(),AVERAGE({r})),\"\")")
    });
    g(&mut wb, "bwin20", false, &|d, s| {
        if d < 19 {
            return "=\"\"".into();
        }
        let r = format!("BLOCKWINDOW(\"bnum\",\"k{d:04}\",\"{}\",20)", 600000 + s);
        format!("=IFERROR(IF(COUNT({r})<20,NA(),AVERAGE({r})),\"\")")
    });
}
