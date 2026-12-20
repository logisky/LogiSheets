use crate::logisheets::LogiSheetsData;
use crate::ooxml::complex_types::CtDrawing;
use crate::ooxml::content_types::{ContentTypes, CtDefault, CtOverride};
use crate::ooxml::doc_props::{DocPropApp, DocPropCore, DocPropCustom};
use crate::ooxml::drawing_part::CtWsDr;
use crate::ooxml::relationships::{CtRelationship, Relationships};
use crate::prelude::StTargetMode;
use crate::prelude::{
    Comments, Persons, SstPart, StylesheetPart, ThemePart, ThreadedComments, WorkbookPart,
    WorksheetPart,
};
use crate::rtypes::{
    CHART, CHART_COLOR_STYLE, CHART_EX, CHART_STYLE, COMMENTS, DOC_PROP_APP, DOC_PROP_CORE,
    DOC_PROP_CUSTOM, DRAWING, EXT_LINK, HYPERLINK, LOGISHEETS_APP_DATA, PERSON,
    PIVOT_CACHE_DEFINITION, PIVOT_CACHE_RECORDS, PIVOT_TABLE, RType, SST, STYLE, TABLE, THEME,
    THREADED_COMMENT, WORKBOOK, WORKSHEET,
};
use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Write};
use xmlserde::xml_serialize_with_decl;
use zip::CompressionMethod;
use zip::write::{SimpleFileOptions, ZipWriter};

use crate::workbook::{DocProps, Wb, Worksheet, Xl};
use zip::result::ZipResult;

macro_rules! define_se_func {
    ($func:ident, $t:ty, $rtype: expr) => {
        fn $func(obj: $t, writer: &mut Writer, path: FileLocation) -> ZipResult<WriteProof> {
            writer.start_file(path.clone(), options())?;
            let s = xml_serialize_with_decl(obj);
            writer.write_all(s.as_bytes())?;
            Ok(WriteProof {
                path,
                rtype: $rtype,
            })
        }
    };
}

#[derive(Debug, Clone)]
pub enum FileLocation {
    Ptr(&'static str),
    Owned(String),
}

impl From<String> for FileLocation {
    fn from(s: String) -> Self {
        FileLocation::Owned(s)
    }
}

impl From<&'static str> for FileLocation {
    fn from(s: &'static str) -> Self {
        FileLocation::Ptr(s)
    }
}

impl std::fmt::Display for FileLocation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            FileLocation::Ptr(s) => f.write_str(s),
            FileLocation::Owned(s) => f.write_str(s),
        }
    }
}

impl From<FileLocation> for String {
    fn from(s: FileLocation) -> Self {
        match s {
            FileLocation::Ptr(s) => s.to_string(),
            FileLocation::Owned(s) => s,
        }
    }
}

/// WriteProof contains the information of a written part.
pub struct WriteProof {
    pub path: FileLocation,
    pub rtype: RType<'static>,
}

/// A [`ZipWriter`] that remembers which entries it has written.
///
/// A preserved [`UnknownPart`](crate::workbook::UnknownPart) keeps its original
/// path, so it can land on a path the modeled parts also use: WPS's
/// `cellimages.xml` reaches the same `xl/media/` images a drawing does, and
/// brings `xl/_rels/` and `xl/media/` along as directories. zip refuses a
/// duplicate entry (older versions silently wrote two, which strict readers
/// reject), so directories are added at most once and callers ask
/// [`Writer::contains`] before writing a file someone else may own.
struct Writer<'a> {
    zip: ZipWriter<Cursor<&'a mut Vec<u8>>>,
    names: HashSet<String>,
}

impl<'a> Writer<'a> {
    fn new(buf: &'a mut Vec<u8>) -> Self {
        Writer {
            zip: ZipWriter::new(Cursor::new(buf)),
            names: HashSet::new(),
        }
    }

    fn contains(&self, name: &str) -> bool {
        self.names.contains(name)
    }

    fn add_directory(&mut self, dir: &str, options: SimpleFileOptions) -> ZipResult<()> {
        let dir = dir.trim_end_matches('/');
        if !self.names.insert(format!("{}/", dir)) {
            return Ok(());
        }
        self.zip.add_directory(dir, options)
    }

    fn start_file<S: ToString>(&mut self, name: S, options: SimpleFileOptions) -> ZipResult<()> {
        let name = name.to_string();
        self.names.insert(name.clone());
        self.zip.start_file(name, options)
    }

    fn finish(self) -> ZipResult<()> {
        self.zip.finish().map(|_| ())
    }
}

impl Write for Writer<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.zip.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.zip.flush()
    }
}

/// Serialize a [`Wb`] into the bytes of an .xlsx (zip) package.
///
/// Relationship ids and part paths for the parts this crate models are minted
/// fresh here, so they need not match the file the `Wb` was read from;
/// preserved [`UnknownPart`](crate::workbook::UnknownPart)s keep theirs. The
/// LogiSheets-only data, when present, goes to `logisheets/data.xml`.
pub fn write(wb: Wb) -> ZipResult<Vec<u8>> {
    let mut buf = Vec::<u8>::with_capacity(65535);
    let mut writer = Writer::new(&mut buf);
    let mut proofs = Vec::<WriteProof>::with_capacity(30);

    writer.add_directory("_rels", options())?;
    writer.add_directory("xl", options())?;

    let mut i = 1_usize;
    let mut relationships = Vec::<CtRelationship>::new();

    relationships.push(CtRelationship {
        id: next_rid(&mut i, &relationships),
        ty: WORKBOOK.0.to_string(),
        target: String::from("xl/workbook.xml"),
        target_mode: StTargetMode::Internal,
    });

    let ps = write_doc_props(wb.doc_props, &mut writer)?;
    ps.iter().for_each(|wp| match &wp.rtype {
        &DOC_PROP_APP => {
            let relationship = CtRelationship {
                id: next_rid(&mut i, &relationships),
                ty: wp.rtype.0.to_string(),
                target: String::from("docProps/app.xml"),
                target_mode: StTargetMode::Internal,
            };
            relationships.push(relationship);
        }
        &DOC_PROP_CUSTOM => {
            let relationship = CtRelationship {
                id: next_rid(&mut i, &relationships),
                ty: wp.rtype.0.to_string(),
                target: String::from("docProps/custom.xml"),
                target_mode: StTargetMode::Internal,
            };
            relationships.push(relationship);
        }
        &DOC_PROP_CORE => {
            let relationship = CtRelationship {
                id: next_rid(&mut i, &relationships),
                ty: wp.rtype.0.to_string(),
                target: String::from("docProps/core.xml"),
                target_mode: StTargetMode::Internal,
            };
            relationships.push(relationship);
        }
        _ => unreachable!(),
    });
    proofs.extend(ps);

    if let Some(logisheets) = wb.logisheets {
        let p = write_logisheets_data(logisheets, &mut writer)?;
        let relationship = CtRelationship {
            id: next_rid(&mut i, &relationships),
            target_mode: StTargetMode::Internal,
            target: String::from("logisheets/data.xml"),
            ty: p.rtype.0.to_string(),
        };
        proofs.push(p);
        relationships.push(relationship);
        // i += 1;
    }

    let mut extra_overrides = Vec::<CtOverride>::new();
    let mut extra_defaults = Vec::<CtDefault>::new();
    write_unknown_parts(
        &wb.unknown_parts,
        &mut writer,
        &mut relationships,
        &mut extra_overrides,
        &mut extra_defaults,
    )?;

    let ps = write_xl(
        wb.xl,
        &mut writer,
        &mut extra_overrides,
        &mut extra_defaults,
    )?;
    proofs.extend(ps);

    write_content_types(proofs, extra_overrides, extra_defaults, &mut writer)?;

    write_relationships(Relationships { relationships }, &mut writer, "_rels/.rels")?;

    writer.finish()?;
    Ok(buf)
}

/// The next `rIdN` not already claimed.
///
/// Preserved parts keep the relationship ids they arrived with, because the XML
/// that references them says `r:id="…"` and renaming would break that. Our own
/// ids therefore have to step around them: two relationships sharing an Id makes
/// the package invalid, and the collision would only show up on a file whose
/// vendor part happened to be numbered the same way ours are.
fn next_rid(counter: &mut usize, taken: &[CtRelationship]) -> String {
    loop {
        let candidate = format!("rId{}", *counter);
        *counter += 1;
        if !taken.iter().any(|r| r.id == candidate) {
            return candidate;
        }
    }
}

/// Write out parts reached by relationships this crate does not model: the bytes
/// at their original paths, their own `.rels`, the relationship that pointed at
/// them, and the `[Content_Types].xml` entries they need.
///
/// Original paths and relationship ids are kept deliberately. A vendor manifest
/// names the parts it owns by path, and renumbering either would leave a file
/// whose pieces no longer find each other — worse than the deletion this
/// replaces.
fn write_unknown_parts(
    unknown: &[crate::workbook::UnknownPart],
    writer: &mut Writer,
    relationships: &mut Vec<CtRelationship>,
    overrides: &mut Vec<CtOverride>,
    defaults: &mut Vec<CtDefault>,
) -> ZipResult<()> {
    for u in unknown {
        for part in u.parts.iter() {
            // A modeled part already wrote these bytes from the same source path.
            if writer.contains(&part.path) {
                continue;
            }
            if let Some((dir, _)) = part.path.rsplit_once('/') {
                writer.add_directory(dir, options())?;
            }
            writer.start_file(&part.path, options())?;
            writer.write_all(&part.data)?;
            if !part.rels.is_empty() {
                let rp = crate::reader::get_rels(&part.path)
                    .ok()
                    .and_then(|p| p.to_str().map(|s| s.to_string()));
                if let Some(rp) = rp {
                    if let Some((dir, _)) = rp.rsplit_once('/') {
                        writer.add_directory(dir, options())?;
                    }
                    write_relationships(
                        Relationships {
                            relationships: part.rels.clone(),
                        },
                        writer,
                        &rp,
                    )?;
                }
            }
        }
        relationships.push(u.rel.clone());
        overrides.extend(u.overrides.iter().cloned());
        defaults.extend(u.defaults.iter().cloned());
    }
    Ok(())
}

fn write_xl(
    xl: Xl,
    writer: &mut Writer,
    extra_overrides: &mut Vec<CtOverride>,
    extra_defaults: &mut Vec<CtDefault>,
) -> ZipResult<Vec<WriteProof>> {
    let mut result = Vec::<WriteProof>::with_capacity(10);
    let mut relationships = Vec::<CtRelationship>::new();

    // Workbook-level parts nothing here models, kept whole.
    write_unknown_parts(
        &xl.unknown_parts,
        writer,
        &mut relationships,
        extra_overrides,
        extra_defaults,
    )?;

    let mut worksheets = xl.worksheets;
    let mut sheet_ids = xl
        .workbook_part
        .sheets
        .sheets
        .iter()
        .rev()
        .map(|s| s.id.clone())
        .collect::<Vec<_>>();

    let mut idx = 1;

    writer.add_directory("xl/worksheets", options())?;
    writer.add_directory("xl/worksheets/_rels", options())?;
    if worksheets.values().any(|w| w.threaded_comments.is_some()) {
        writer.add_directory("xl/threadedComments", options())?;
    }
    if worksheets.values().any(|w| w.drawing.is_some()) {
        writer.add_directory("xl/drawings", options())?;
        writer.add_directory("xl/drawings/_rels", options())?;
    }
    if worksheets.values().any(|w| {
        w.drawing
            .as_ref()
            .is_some_and(|d| !d.chart_parts.is_empty())
    }) {
        writer.add_directory("xl/charts", options())?;
        writer.add_directory("xl/charts/_rels", options())?;
    }

    // Binary media parts (images) live under xl/media/ and are shared across
    // the workbook. Written once here; drawings reference them via rels.
    if !xl.medias.is_empty() {
        writer.add_directory("xl/media", options())?;
        for media in xl.medias.iter() {
            let path = format!("xl/media/{}", media.name);
            // Already written as part of a preserved unknown part.
            if writer.contains(&path) {
                continue;
            }
            writer.start_file(path, options())?;
            writer.write_all(&media.data)?;
        }
    }

    // Pivot cache definition parts are written at deterministic paths
    // (`pivotCacheDefinition{n}.xml`, in workbook order). Map each cache's
    // `cacheId` (from the workbook part's `<pivotCaches>`) to the relationship
    // target a pivot table uses to reach it, so tables can be wired below.
    let mut cache_target_by_id: HashMap<u32, String> = HashMap::new();
    if let Some(pcs) = &xl.workbook_part.pivot_caches {
        for (i, cache) in xl.pivot_caches.iter().enumerate() {
            if let Some(pc) = pcs.pivot_caches.iter().find(|pc| pc.id == cache.rel_id) {
                cache_target_by_id.insert(
                    pc.cache_id,
                    format!("../pivotCache/pivotCacheDefinition{}.xml", i + 1),
                );
            }
        }
    }
    if worksheets.values().any(|w| !w.pivot_tables.is_empty()) {
        writer.add_directory("xl/pivotTables", options())?;
        writer.add_directory("xl/pivotTables/_rels", options())?;
    }
    if worksheets.values().any(|w| !w.tables.is_empty()) {
        writer.add_directory("xl/tables", options())?;
    }
    // Pivot tables and tables are each numbered globally across the workbook.
    let mut pivot_table_ctr = 1_usize;
    let mut table_ctr = 1_usize;

    while let Some(sheet_id) = sheet_ids.pop() {
        if let Some(ws) = worksheets.remove(&sheet_id) {
            let prooves = write_worksheet(
                ws,
                writer,
                idx,
                &mut pivot_table_ctr,
                &cache_target_by_id,
                &mut table_ctr,
                extra_overrides,
                extra_defaults,
            )?;
            result.extend(prooves);
            relationships.push(CtRelationship {
                id: sheet_id,
                ty: WORKSHEET.0.to_string(),
                target: format!("worksheets/sheet{}.xml", idx),
                target_mode: StTargetMode::Internal,
            });
            idx += 1;
        }
    }

    if let Some(sst) = xl.sst {
        let sst_proof = write_sst(sst.1, writer, FileLocation::from("xl/sharedStrings.xml"))?;
        result.push(sst_proof);
        relationships.push(CtRelationship {
            id: sst.0,
            ty: SST.0.to_string(),
            target: String::from("sharedStrings.xml"),
            target_mode: StTargetMode::Internal,
        });
    }

    let style_proof = write_stylesheet(xl.styles.1, writer, FileLocation::from("xl/styles.xml"))?;
    result.push(style_proof);
    relationships.push(CtRelationship {
        id: xl.styles.0,
        ty: STYLE.0.to_string(),
        target: String::from("styles.xml"),
        target_mode: StTargetMode::Internal,
    });

    if let Some(theme) = xl.theme {
        writer.add_directory("xl/theme", options())?;
        let theme_proof = write_theme(theme.1, writer, FileLocation::from("xl/theme/theme1.xml"))?;
        result.push(theme_proof);
        relationships.push(CtRelationship {
            id: theme.0,
            ty: THEME.0.to_string(),
            target: String::from("theme/theme1.xml"),
            target_mode: StTargetMode::Internal,
        });
    }

    if let Some(persons) = xl.persons {
        writer.add_directory("xl/persons", options())?;
        let persons_proof =
            write_persons(persons, writer, FileLocation::from("xl/persons/person.xml"))?;
        result.push(persons_proof);
        relationships.push(CtRelationship {
            id: String::from("rIdPersons"),
            ty: PERSON.0.to_string(),
            target: String::from("persons/person.xml"),
            target_mode: StTargetMode::Internal,
        });
    }

    // Pivot caches (workbook-scoped). Each definition is linked from
    // workbook.xml.rels; each records part is linked from the definition's rels.
    if !xl.pivot_caches.is_empty() {
        writer.add_directory("xl/pivotCache", options())?;
        writer.add_directory("xl/pivotCache/_rels", options())?;
        for (i, cache) in xl.pivot_caches.into_iter().enumerate() {
            let n = i + 1;
            let def_proof = write_pivot_cache_definition(
                cache.definition,
                writer,
                FileLocation::from(format!("xl/pivotCache/pivotCacheDefinition{}.xml", n)),
            )?;
            result.push(def_proof);
            if let Some((rec_rel_id, records)) = cache.records {
                let rec_proof = write_pivot_cache_records(
                    records,
                    writer,
                    FileLocation::from(format!("xl/pivotCache/pivotCacheRecords{}.xml", n)),
                )?;
                result.push(rec_proof);
                write_relationships(
                    Relationships {
                        relationships: vec![CtRelationship {
                            id: rec_rel_id,
                            ty: PIVOT_CACHE_RECORDS.0.to_string(),
                            target: format!("pivotCacheRecords{}.xml", n),
                            target_mode: StTargetMode::Internal,
                        }],
                    },
                    writer,
                    &format!("xl/pivotCache/_rels/pivotCacheDefinition{}.xml.rels", n),
                )?;
            }
            relationships.push(CtRelationship {
                id: cache.rel_id,
                ty: PIVOT_CACHE_DEFINITION.0.to_string(),
                target: format!("pivotCache/pivotCacheDefinition{}.xml", n),
                target_mode: StTargetMode::Internal,
            });
        }
    }

    let p = write_workbook_part(
        xl.workbook_part,
        writer,
        FileLocation::from("xl/workbook.xml"),
    )?;
    result.push(p);

    writer.add_directory("xl/_rels", options())?;

    write_relationships(
        Relationships { relationships },
        writer,
        "xl/_rels/workbook.xml.rels",
    )?;

    Ok(result)
}

fn write_logisheets_data(data: LogiSheetsData, writer: &mut Writer) -> ZipResult<WriteProof> {
    writer.add_directory("logisheets", options())?;
    writer.start_file("logisheets/data.xml", options()).unwrap();
    let s = xml_serialize_with_decl(data);
    writer.write_all(s.as_bytes())?;
    Ok(WriteProof {
        path: FileLocation::from("logisheets/data.xml"),
        rtype: LOGISHEETS_APP_DATA,
    })
}

fn write_worksheet<'a>(
    mut wb: Worksheet,
    writer: &mut Writer,
    idx: usize,
    pivot_ctr: &mut usize,
    cache_target_by_id: &HashMap<u32, String>,
    table_ctr: &mut usize,
    extra_overrides: &mut Vec<CtOverride>,
    extra_defaults: &mut Vec<CtDefault>,
) -> ZipResult<Vec<WriteProof>> {
    let mut result = Vec::<WriteProof>::new();
    let mut relationships = Vec::<CtRelationship>::new();
    let mut rid = 1_usize;

    // External hyperlink targets keep their ids: the worksheet's
    // `<hyperlink r:id>` already names them. Pushed first so the ids
    // `next_rid` hands out below step around them.
    for (id, url) in std::mem::take(&mut wb.hyperlink_targets) {
        relationships.push(CtRelationship {
            id,
            ty: HYPERLINK.0.to_string(),
            target: url,
            target_mode: StTargetMode::External,
        });
    }

    // Sheet-level parts nothing here models, kept whole.
    write_unknown_parts(
        &std::mem::take(&mut wb.unknown_parts),
        writer,
        &mut relationships,
        extra_overrides,
        extra_defaults,
    )?;

    // Structured tables on this sheet. Numbered globally via `table_ctr`; the
    // relationship id is preserved so the worksheet's `<tableParts>` still
    // resolves.
    for tp in std::mem::take(&mut wb.tables) {
        let n = *table_ctr;
        *table_ctr += 1;
        let p = write_table(
            tp.table,
            writer,
            FileLocation::from(format!("xl/tables/table{}.xml", n)),
        )?;
        result.push(p);
        relationships.push(CtRelationship {
            id: tp.rel_id,
            ty: TABLE.0.to_string(),
            target: format!("../tables/table{}.xml", n),
            target_mode: StTargetMode::Internal,
        });
    }

    // Pivot tables anchored on this sheet. Numbered globally via `pivot_ctr`;
    // each links back to its cache definition through its own `.rels`.
    for pt in std::mem::take(&mut wb.pivot_tables) {
        let n = *pivot_ctr;
        *pivot_ctr += 1;
        let cache_id = pt.definition.cache_id;
        let p = write_pivot_table_definition(
            pt.definition,
            writer,
            FileLocation::from(format!("xl/pivotTables/pivotTable{}.xml", n)),
        )?;
        result.push(p);
        relationships.push(CtRelationship {
            id: pt.rel_id,
            ty: PIVOT_TABLE.0.to_string(),
            target: format!("../pivotTables/pivotTable{}.xml", n),
            target_mode: StTargetMode::Internal,
        });
        if let Some(target) = cache_target_by_id.get(&cache_id) {
            write_relationships(
                Relationships {
                    relationships: vec![CtRelationship {
                        id: pt.cache_rel_id,
                        ty: PIVOT_CACHE_DEFINITION.0.to_string(),
                        target: target.clone(),
                        target_mode: StTargetMode::Internal,
                    }],
                },
                writer,
                &format!("xl/pivotTables/_rels/pivotTable{}.xml.rels", n),
            )?;
        }
    }

    // A drawing part holds the sheet's cell images. Emit it (plus its own rels
    // to media) and point the worksheet's <drawing r:id> at it.
    if let Some(drawing) = wb.drawing.take() {
        let drawing_rid = next_rid(&mut rid, &relationships);
        let p = write_drawing_part(
            drawing.content,
            writer,
            FileLocation::from(format!("xl/drawings/drawing{}.xml", idx)),
        )?;
        result.push(p);
        write_relationships(
            Relationships {
                relationships: drawing.rels,
            },
            writer,
            &format!("xl/drawings/_rels/drawing{}.xml.rels", idx),
        )?;
        relationships.push(CtRelationship {
            id: drawing_rid.clone(),
            target: format!("../drawings/drawing{}.xml", idx),
            ty: DRAWING.0.to_string(),
            target_mode: StTargetMode::Internal,
        });
        wb.worksheet_part.drawing = Some(CtDrawing { id: drawing_rid });

        // Chart parts (and their style/color satellites) are written verbatim
        // at their preserved paths so the drawing's `graphicFrame` rels keep
        // resolving. Their content-type overrides come from the pushed proofs.
        for part in drawing.chart_parts {
            writer.start_file(part.path.clone(), options())?;
            writer.write_all(&part.data)?;
            if !part.rels.is_empty() {
                write_relationships(
                    Relationships {
                        relationships: part.rels,
                    },
                    writer,
                    &rels_path_for(&part.path),
                )?;
            }
            result.push(WriteProof {
                path: FileLocation::Owned(part.path),
                rtype: part.rtype,
            });
        }
    }

    if let Some(comments) = wb.comments {
        let p = write_comment(
            comments,
            writer,
            FileLocation::from(format!("xl/comments{}.xml", idx)),
        )?;
        relationships.push(CtRelationship {
            id: next_rid(&mut rid, &relationships),
            target: format!("../comments{}.xml", idx),
            ty: COMMENTS.0.to_string(),
            target_mode: StTargetMode::Internal,
        });
        result.push(p);
    }

    if let Some(threaded) = wb.threaded_comments {
        let p = write_threaded_comments(
            threaded,
            writer,
            FileLocation::from(format!("xl/threadedComments/threadedComment{}.xml", idx)),
        )?;
        relationships.push(CtRelationship {
            id: next_rid(&mut rid, &relationships),
            target: format!("../threadedComments/threadedComment{}.xml", idx),
            ty: THREADED_COMMENT.0.to_string(),
            target_mode: StTargetMode::Internal,
        });
        result.push(p);
    }

    let proof = write_sheet_part(
        wb.worksheet_part,
        writer,
        FileLocation::from(format!("xl/worksheets/sheet{}.xml", idx)),
    )?;
    result.push(proof);

    write_relationships(
        Relationships { relationships },
        writer,
        &format!("xl/worksheets/_rels/sheet{}.xml.rels", idx),
    )?;

    Ok(result)
}

define_se_func!(write_sst, SstPart, SST);
define_se_func!(write_stylesheet, StylesheetPart, STYLE);
define_se_func!(write_theme, ThemePart, THEME);

define_se_func!(write_comment, Comments, COMMENTS);
define_se_func!(write_persons, Persons, PERSON);
define_se_func!(write_threaded_comments, ThreadedComments, THREADED_COMMENT);
define_se_func!(write_sheet_part, WorksheetPart, WORKSHEET);
define_se_func!(write_workbook_part, WorkbookPart, WORKBOOK);
define_se_func!(write_drawing_part, CtWsDr, DRAWING);

define_se_func!(write_doc_app, DocPropApp, DOC_PROP_APP);
define_se_func!(write_doc_core, DocPropCore, DOC_PROP_CORE);
define_se_func!(write_doc_custom, DocPropCustom, DOC_PROP_CUSTOM);

define_se_func!(
    write_pivot_cache_definition,
    crate::ooxml::pivot_cache_definition::PivotCacheDefinition,
    PIVOT_CACHE_DEFINITION
);
define_se_func!(
    write_pivot_cache_records,
    crate::ooxml::pivot_cache_records::PivotCacheRecords,
    PIVOT_CACHE_RECORDS
);
define_se_func!(
    write_pivot_table_definition,
    crate::ooxml::pivot_table::PivotTableDefinition,
    PIVOT_TABLE
);
define_se_func!(write_table, crate::ooxml::table::Table, TABLE);

/// Map a part path to its relationships path, e.g.
/// `xl/charts/chart1.xml` -> `xl/charts/_rels/chart1.xml.rels`.
fn rels_path_for(path: &str) -> String {
    match path.rfind('/') {
        Some(i) => format!("{}/_rels/{}.rels", &path[..i], &path[i + 1..]),
        None => format!("_rels/{}.rels", path),
    }
}

fn write_relationships(obj: Relationships, writer: &mut Writer, path: &str) -> ZipResult<()> {
    if obj.relationships.len() == 0 {
        return Ok(());
    }
    writer.start_file(path, options())?;
    let s = xml_serialize_with_decl(obj);
    writer.write_all(s.as_bytes())?;
    Ok(())
}

fn write_doc_props(doc_props: DocProps, writer: &mut Writer) -> ZipResult<Vec<WriteProof>> {
    if doc_props.is_empty() {
        return Ok(vec![]);
    }

    let mut result = Vec::<WriteProof>::with_capacity(3);
    let mut doc_props = doc_props;

    writer.add_directory("docProps", options())?;

    if let Some(app) = doc_props.app.take() {
        let p = write_doc_app(app, writer, FileLocation::from("docProps/app.xml"))?;
        result.push(p);
    }

    if let Some(core) = doc_props.core.take() {
        let p = write_doc_core(core, writer, FileLocation::from("docProps/core.xml"))?;
        result.push(p);
    }

    if let Some(custom) = doc_props.custom.take() {
        let p = write_doc_custom(custom, writer, FileLocation::from("docProps/custom.xml"))?;
        result.push(p);
    }
    Ok(result)
}

fn write_content_types(
    proofs: Vec<WriteProof>,
    extra_overrides: Vec<CtOverride>,
    extra_defaults: Vec<CtDefault>,
    writer: &mut Writer,
) -> ZipResult<()> {
    let defaults = vec![
        CtDefault {
            extension: String::from("bin"),
            content_type: String::from("application/vnd.ms-office.activeX"),
        },
        CtDefault {
            extension: String::from("emf"),
            content_type: String::from("image/x-emf"),
        },
        CtDefault {
            extension: String::from("jpeg"),
            content_type: String::from("image/jpeg"),
        },
        CtDefault {
            extension: String::from("png"),
            content_type: String::from("image/png"),
        },
        CtDefault {
            extension: String::from("jpg"),
            content_type: String::from("image/jpeg"),
        },
        CtDefault {
            extension: String::from("gif"),
            content_type: String::from("image/gif"),
        },
        CtDefault {
            extension: String::from("bmp"),
            content_type: String::from("image/bmp"),
        },
        CtDefault {
            extension: String::from("rels"),
            content_type: String::from("application/vnd.openxmlformats-package.relationships+xml"),
        },
        CtDefault {
            extension: String::from("vml"),
            content_type: String::from("application/vnd.openxmlformats-officedocument.vmlDrawing"),
        },
        CtDefault {
            extension: String::from("wmf"),
            content_type: String::from("image/x-wmf"),
        },
        CtDefault {
            extension: String::from("xml"),
            content_type: String::from("application/xml"),
        },
    ];
    let overides = proofs
        .into_iter()
        .fold(Vec::<CtOverride>::new(), |mut prev, p| {
            let content_type = get_content_type(p.rtype);
            // An `Override` with an empty ContentType is not a lax package, it
            // is an invalid one — OPC requires a media type here, and Excel
            // rejects the whole file rather than repairing a part. A part whose
            // type we cannot name is better left to the `xml` Default above,
            // which is what it would have resolved to anyway.
            if !content_type.is_empty() {
                prev.push(CtOverride {
                    part_name: format!("/{}", String::from(p.path)),
                    content_type: content_type.into(),
                });
            }
            prev
        });
    // Entries carried by preserved parts, deduped against what we emit anyway:
    // a repeated Default or Override makes the package invalid.
    let mut defaults = defaults;
    let mut overides = overides;
    for d in extra_defaults {
        if !defaults.iter().any(|x| x.extension == d.extension) {
            defaults.push(d);
        }
    }
    for o in extra_overrides {
        if !overides.iter().any(|x| x.part_name == o.part_name) {
            overides.push(o);
        }
    }
    let content_types = ContentTypes { defaults, overides };
    let s = xml_serialize_with_decl(content_types);
    writer.start_file("[Content_Types].xml", options())?;
    writer.write_all(s.as_bytes())?;
    Ok(())
}

fn get_content_type(rtype: RType) -> &'static str {
    match rtype {
        SST => "application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml",
        COMMENTS => "application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml",
        PERSON => "application/vnd.ms-excel.person+xml",
        THREADED_COMMENT => "application/vnd.ms-excel.threadedcomments+xml",
        WORKSHEET => "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml",
        WORKBOOK => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
        DOC_PROP_APP => "application/vnd.openxmlformats-officedocument.extended-properties+xml",
        DOC_PROP_CORE => "application/vnd.openxmlformats-package.core-properties+xml",
        DOC_PROP_CUSTOM => "application/vnd.openxmlformats-officedocument.custom-properties+xml",
        STYLE => "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml",
        EXT_LINK => "application/vnd.openxmlformats-officedocument.spreadsheetml.externalLink+xml",
        THEME => "application/vnd.openxmlformats-officedocument.theme+xml",
        DRAWING => "application/vnd.openxmlformats-officedocument.drawing+xml",
        CHART => "application/vnd.openxmlformats-officedocument.drawingml.chart+xml",
        CHART_STYLE => "application/vnd.ms-office.chartstyle+xml",
        CHART_COLOR_STYLE => "application/vnd.ms-office.chartcolorstyle+xml",
        CHART_EX => "application/vnd.ms-office.chartex+xml",
        PIVOT_CACHE_DEFINITION => {
            "application/vnd.openxmlformats-officedocument.spreadsheetml.pivotCacheDefinition+xml"
        }
        PIVOT_CACHE_RECORDS => {
            "application/vnd.openxmlformats-officedocument.spreadsheetml.pivotCacheRecords+xml"
        }
        PIVOT_TABLE => "application/vnd.openxmlformats-officedocument.spreadsheetml.pivotTable+xml",
        TABLE => "application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml",
        // Our own part. Not an OOXML type, but a part still needs a real
        // content type: an `Override` with an empty one makes the whole package
        // invalid, and Excel then refuses the file with a generic "we found a
        // problem" rather than a per-part repair record.
        LOGISHEETS_APP_DATA => "application/xml",
        // Nothing else should reach here. Returning "" would emit an invalid
        // Override, so name the generic XML type — which is what the `xml`
        // Default resolves to anyway, and which `write_content_types` is free
        // to drop as redundant.
        _ => "application/xml",
    }
}

fn options() -> SimpleFileOptions {
    SimpleFileOptions::default().compression_method(CompressionMethod::Deflated)
}

#[cfg(test)]
mod tests {
    use super::write;
    use crate::zipdiff::zipdiff;
    use std::{fs, io::Write};
    #[ignore]
    #[test]
    fn write_test_1() {
        let mut buf = fs::read("../../tests/builtin_style.xlsx").unwrap();
        let wb = crate::workbook::Wb::from_file(&mut buf).unwrap();
        assert!(wb.doc_props.app.is_some());
        assert!(wb.doc_props.core.is_some());
        assert!(wb.doc_props.custom.is_some());
        let res = write(wb).unwrap();
        let mut f = fs::File::create("tests_output/builtin_style.zip").unwrap();
        f.write_all(&res).unwrap();
        let mut f = fs::File::create("tests_output/builtin_style.xlsx").unwrap();
        f.write_all(&res).unwrap();
        zipdiff(&buf, &res);
    }

    fn read_zip_entry(bytes: &[u8], name: &str) -> String {
        use std::io::Read;
        let mut a = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let mut f = a.by_name(name).unwrap();
        let mut s = String::new();
        f.read_to_string(&mut s).unwrap();
        s
    }

    #[test]
    fn chart_round_trips() {
        use crate::workbook::Wb;
        let buf = fs::read("../../tests/graph.xlsx").unwrap();
        let wb = Wb::from_file(&buf).unwrap();

        // The chart tree is read off the drawing as opaque passthrough parts.
        let d = wb
            .xl
            .worksheets
            .values()
            .filter_map(|w| w.drawing.as_ref())
            .find(|d| !d.chart_parts.is_empty())
            .expect("chart parts should be read from the drawing");
        assert!(d.chart_parts.iter().any(|p| p.path.ends_with("chart1.xml")));
        assert!(d.chart_parts.iter().any(|p| p.path.ends_with("style1.xml")));
        assert!(
            d.chart_parts
                .iter()
                .any(|p| p.path.ends_with("colors1.xml"))
        );
        // Both anchor object-kinds present in this fixture are preserved: the
        // chart's graphicFrame and the text-box shape.
        assert!(
            d.content
                .two_cell_anchors
                .iter()
                .any(|a| a.graphic_frame.is_some())
        );
        assert!(d.content.two_cell_anchors.iter().any(|a| a.sp.is_some()));

        let orig_chart = d
            .chart_parts
            .iter()
            .find(|p| p.path.ends_with("chart1.xml"))
            .map(|p| p.data.clone())
            .unwrap();

        // Round-trip: write, then re-read the output.
        let out = write(wb).unwrap();
        let wb2 = Wb::from_file(&out).unwrap();
        let d2 = wb2
            .xl
            .worksheets
            .values()
            .filter_map(|w| w.drawing.as_ref())
            .find(|d| !d.chart_parts.is_empty())
            .expect("chart parts should survive the round-trip");

        assert!(
            d2.content
                .two_cell_anchors
                .iter()
                .any(|a| a.graphic_frame.is_some()),
            "graphicFrame anchor lost on round-trip"
        );
        assert!(d2.content.two_cell_anchors.iter().any(|a| a.sp.is_some()));

        // Opaque parts must be byte-identical after the round-trip.
        let rt_chart = d2
            .chart_parts
            .iter()
            .find(|p| p.path.ends_with("chart1.xml"))
            .map(|p| p.data.clone())
            .unwrap();
        assert_eq!(orig_chart, rt_chart, "chart1.xml bytes changed");

        // The content-type override for the chart part is emitted.
        let ct = read_zip_entry(&out, "[Content_Types].xml");
        assert!(
            ct.contains("/xl/charts/chart1.xml"),
            "chart override missing"
        );
        assert!(
            ct.contains("drawingml.chart+xml"),
            "chart content-type missing"
        );
        assert!(ct.contains("/xl/charts/style1.xml"));
        assert!(ct.contains("/xl/charts/colors1.xml"));
    }

    /// Every `Override` must name a real media type.
    ///
    /// An empty `ContentType` is not a lax package but an invalid one: Excel
    /// rejects the whole file with a generic "we found a problem" and no
    /// per-part repair record, because the failure is at the OPC layer rather
    /// than inside any one part. `logisheets/data.xml` shipped like that — its
    /// relationship type was missing from `get_content_type`, whose catch-all
    /// arm returned "".
    #[test]
    fn every_content_type_override_names_a_media_type() {
        use crate::logisheets::LogiSheetsData;
        use crate::workbook::Wb;
        let buf = fs::read("../../tests/graph.xlsx").unwrap();
        let mut wb = Wb::from_file(&buf).unwrap();
        // The regression was in `logisheets/data.xml`, which is only written
        // for a workbook that carries LogiSheets data — every workbook this
        // engine authors, and none of the plain-Excel fixtures. Attach some, or
        // the part under test is never emitted.
        wb.logisheets = Some(LogiSheetsData {
            sheets: vec![],
            apps: vec![],
            field_renders: vec![],
            enum_sets: vec![],
            review_steps: vec![],
        });
        let out = write(wb).unwrap();
        let ct = read_zip_entry(&out, "[Content_Types].xml");
        assert!(
            ct.contains("/logisheets/data.xml"),
            "the part under test was not written: {ct}"
        );

        // Every declared type is `type/subtype`, per the media-type grammar OPC
        // requires. This catches the empty string too.
        let mut checked = 0;
        for chunk in ct.split("ContentType=\"").skip(1) {
            let value = chunk.split('"').next().unwrap_or("");
            let parts = value.split('/').collect::<Vec<_>>();
            assert!(
                parts.len() == 2 && !parts[0].is_empty() && !parts[1].is_empty(),
                "not a media type: {value:?} in {ct}"
            );
            checked += 1;
        }
        assert!(checked > 0, "no content types declared at all");
    }

    /// A generated chart's `graphicFrame` must carry `xdr:xfrm`.
    ///
    /// The schema requires it, and Excel repairs the drawing part without it.
    /// Excel recomputes the geometry from the anchor, so an empty element is
    /// enough — which is what real producers write (see
    /// `tests/one_cell_anchor.xlsx`) — but it has to be there.
    #[test]
    fn a_generated_chart_anchor_carries_an_xfrm() {
        use crate::ooxml::drawing_part::{
            CtMarker, CtOneCellAnchor, CtPositiveSize2D, CtTwoCellAnchor,
        };

        let two = CtTwoCellAnchor::new_chart_anchor(
            CtMarker::new(5, 4),
            CtMarker::new(13, 16),
            2,
            String::from("Chart 1"),
            String::from("rId1"),
        );
        assert!(
            two.graphic_frame
                .as_ref()
                .expect("graphic frame")
                .xfrm
                .is_some(),
            "twoCellAnchor: a generated graphicFrame needs an xfrm or Excel repairs the drawing"
        );

        let one = CtOneCellAnchor::new_chart_anchor(
            CtMarker::new(5, 4),
            CtPositiveSize2D {
                cx: 4572000,
                cy: 2743200,
            },
            2,
            String::from("Chart 1"),
            String::from("rId1"),
        );
        assert!(
            one.graphic_frame
                .as_ref()
                .expect("graphic frame")
                .xfrm
                .is_some(),
            "oneCellAnchor: a generated graphicFrame needs an xfrm"
        );
    }

    /// The typed `xfrm` must not lose geometry a real file already had.
    ///
    /// `tests/graph.xlsx` was written by Excel and carries a populated
    /// `<xdr:xfrm><a:off/><a:ext/></xdr:xfrm>`. Modelling the element — it used
    /// to be opaque passthrough — is only safe if those values survive a save.
    #[test]
    fn a_populated_xfrm_survives_the_round_trip() {
        use crate::workbook::Wb;
        let buf = fs::read("../../tests/graph.xlsx").unwrap();

        let read_xfrm = |bytes: &[u8]| {
            let wb = Wb::from_file(bytes).unwrap();
            let d = wb
                .xl
                .worksheets
                .values()
                .filter_map(|w| w.drawing.as_ref())
                .find(|d| !d.chart_parts.is_empty())
                .expect("drawing with a chart");
            let frame = d
                .content
                .two_cell_anchors
                .iter()
                .find_map(|a| a.graphic_frame.as_ref())
                .expect("graphicFrame");
            let xfrm = frame.xfrm.as_ref().expect("xfrm read from a real file");
            (
                xfrm.off.as_ref().map(|o| (o.x, o.y)),
                xfrm.ext.as_ref().map(|e| (e.cx, e.cy)),
            )
        };

        let before = read_xfrm(&buf);
        assert!(
            before.0.is_some() && before.1.is_some(),
            "fixture should have a populated xfrm, got {before:?}"
        );
        let out = write(Wb::from_file(&buf).unwrap()).unwrap();
        assert_eq!(before, read_xfrm(&out), "xfrm geometry changed on save");
    }

    #[test]
    fn pivot_round_trips() {
        use crate::ooxml::simple_types::StSourceType;
        use crate::workbook::Wb;
        let buf = fs::read("../../tests/calc_test.xlsx").unwrap();
        let wb = Wb::from_file(&buf).unwrap();

        // The pivot cache (definition + records) is read off the workbook.
        assert_eq!(wb.xl.pivot_caches.len(), 1, "pivot cache should be read");
        let cache = &wb.xl.pivot_caches[0];
        assert!(cache.records.is_some(), "cache records should be read");
        assert_eq!(cache.definition.cache_fields.count, 9);
        assert!(matches!(
            cache.definition.cache_source.ty,
            StSourceType::Worksheet
        ));

        // The pivot table is read off its worksheet.
        let pt = wb
            .xl
            .worksheets
            .values()
            .flat_map(|w| &w.pivot_tables)
            .next()
            .expect("pivot table should be read");
        let name = pt.definition.name.clone();
        let cache_id = pt.definition.cache_id;
        assert!(!name.is_empty());

        // Round-trip: write, then re-read.
        let out = write(wb).unwrap();
        let wb2 = Wb::from_file(&out).unwrap();
        assert_eq!(wb2.xl.pivot_caches.len(), 1, "cache lost on round-trip");
        assert!(wb2.xl.pivot_caches[0].records.is_some());
        assert_eq!(wb2.xl.pivot_caches[0].definition.cache_fields.count, 9);
        let pt2 = wb2
            .xl
            .worksheets
            .values()
            .flat_map(|w| &w.pivot_tables)
            .next()
            .expect("pivot table lost on round-trip");
        assert_eq!(pt2.definition.name, name);
        assert_eq!(pt2.definition.cache_id, cache_id);

        // Content-type overrides + relationship wiring are emitted.
        let ct = read_zip_entry(&out, "[Content_Types].xml");
        assert!(ct.contains("/xl/pivotCache/pivotCacheDefinition1.xml"));
        assert!(ct.contains("pivotCacheDefinition+xml"));
        assert!(ct.contains("/xl/pivotCache/pivotCacheRecords1.xml"));
        assert!(ct.contains("/xl/pivotTables/pivotTable1.xml"));
        let wbrels = read_zip_entry(&out, "xl/_rels/workbook.xml.rels");
        assert!(
            wbrels.contains("pivotCache/pivotCacheDefinition1.xml"),
            "workbook->cache rel missing"
        );
    }

    #[test]
    fn table_round_trips() {
        use crate::ooxml::table::Table;
        use crate::workbook::{TablePart, Wb};
        // No fixture ships an Excel table, so inject one into a real workbook,
        // then round-trip it through write -> read.
        let buf = fs::read("../../tests/6.xlsx").unwrap();
        let mut wb = Wb::from_file(&buf).unwrap();
        let table: Table =
            crate::xml_deserialize_from_str(include_str!("../examples/table.xml")).unwrap();
        let ws = wb
            .xl
            .worksheets
            .values_mut()
            .next()
            .expect("a worksheet to attach the table to");
        ws.tables.push(TablePart {
            rel_id: "rIdTbl1".to_string(),
            table,
        });

        let out = write(wb).unwrap();
        let wb2 = Wb::from_file(&out).unwrap();
        let t = wb2
            .xl
            .worksheets
            .values()
            .flat_map(|w| &w.tables)
            .next()
            .expect("table lost on round-trip");
        assert_eq!(t.table.display_name, "Table1");
        assert_eq!(t.table.reference, "A1:C4");
        assert_eq!(t.table.table_columns.table_column.len(), 3);
        assert_eq!(t.table.totals_row_count, 1);

        let ct = read_zip_entry(&out, "[Content_Types].xml");
        assert!(
            ct.contains("/xl/tables/table1.xml"),
            "table override missing"
        );
        assert!(
            ct.contains("spreadsheetml.table+xml"),
            "table content-type missing"
        );
    }

    #[ignore]
    #[test]
    fn write_test_2() {
        let mut buf = fs::read("../../tests/6.xlsx").unwrap();
        let wb = crate::workbook::Wb::from_file(&mut buf).unwrap();
        let res = write(wb).unwrap();
        let mut f = fs::File::create("tests_output/6.zip").unwrap();
        f.write_all(&res).unwrap();
        let mut f = fs::File::create("tests_output/6.xlsx").unwrap();
        f.write_all(&res).unwrap();
        zipdiff(&buf, &res);
    }
}
