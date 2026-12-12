//! A `<col min max>` range must save as a range, and parts must be deflated.
//!
//! The loader expands every `<col>` range into one ColInfo per column, so a
//! sheet declaring `<col min="5" max="16384">` held 16k entries — and the saver
//! used to write each back as its own `<col>` element, all of it `Stored`. A
//! 32 KB workbook came back at 1.8 MB. This pins both halves of the fix.

use logisheets::Workbook;
use std::io::{Cursor, Read, Write};
use zip::CompressionMethod;
use zip::write::SimpleFileOptions;

const SHEET: &str = "xl/worksheets/sheet1.xml";

/// `tests/table.xlsx` with a `<cols>` that ends in a whole-sheet-wide range.
fn fixture() -> Vec<u8> {
    let src = std::fs::read("tests/table.xlsx").unwrap();
    let mut zip = zip::ZipArchive::new(Cursor::new(src)).unwrap();
    let mut out = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for i in 0..zip.len() {
        let mut f = zip.by_index(i).unwrap();
        let name = f.name().unwrap().to_string();
        let mut buf = Vec::new();
        f.read_to_end(&mut buf).unwrap();
        if name == SHEET {
            let xml = String::from_utf8(buf).unwrap();
            let cols = r#"<cols><col min="1" max="1" width="20" customWidth="1"/><col min="2" max="4" width="12" customWidth="1"/><col min="5" max="16384" width="9" hidden="1"/></cols><sheetData>"#;
            buf = xml.replacen("<sheetData>", cols, 1).into_bytes();
        }
        out.start_file(name, SimpleFileOptions::default()).unwrap();
        out.write_all(&buf).unwrap();
    }
    out.finish().unwrap().into_inner()
}

fn sheet_xml(bytes: &[u8]) -> String {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes.to_vec())).unwrap();
    let mut f = zip.by_name(SHEET).unwrap();
    let mut s = String::new();
    f.read_to_string(&mut s).unwrap();
    s
}

fn col_elements(xml: &str) -> usize {
    xml.matches("<col ").count()
}

#[test]
fn whole_sheet_col_range_saves_as_a_few_col_elements() {
    let input = fixture();
    let input_len = input.len();
    let wb = Workbook::from_file(&input, "cols.xlsx".to_string()).unwrap();
    let saved = wb.save().unwrap();

    let xml = sheet_xml(&saved);
    assert_eq!(col_elements(&xml), 3, "cols not merged: {} bytes", xml.len());
    assert!(xml.contains(r#"min="5""#) && xml.contains(r#"max="16384""#));

    // Every file part is deflated, and the whole file stays the same order of
    // size as what went in.
    let mut zip = zip::ZipArchive::new(Cursor::new(saved.clone())).unwrap();
    for i in 0..zip.len() {
        let f = zip.by_index(i).unwrap();
        if !f.is_dir() {
            assert_eq!(
                f.compression(),
                CompressionMethod::Deflated,
                "{:?} not deflated",
                f.name()
            );
        }
    }
    assert!(
        saved.len() < input_len * 3,
        "saved {} bytes from a {input_len}-byte input",
        saved.len()
    );

    // Reopens with the same column layout, and is a fixed point.
    let again = saved.clone();
    let reopened = Workbook::from_file(&again, "cols.xlsx".to_string()).unwrap();
    let ws = reopened.get_sheet_by_idx(0).unwrap();
    assert_eq!(ws.get_col_info(0).unwrap().width, 20.0);
    assert_eq!(ws.get_col_info(3).unwrap().width, 12.0);
    assert!(ws.get_col_info(4).unwrap().hidden);
    assert!(ws.get_col_info(16383).unwrap().hidden);
    assert_eq!(sheet_xml(&reopened.save().unwrap()), xml);
}
