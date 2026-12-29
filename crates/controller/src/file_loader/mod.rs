mod external_links;
mod sheet;
mod sst;
mod styles;
pub(crate) mod utils;
mod vertex;

use logisheets_base::id_fetcher::SheetIdFetcherTrait;
use logisheets_workbook::prelude::*;
use sheet::{load_comments, load_persons, load_threaded_comments};

use crate::{
    block_manager::filter,
    chart_manager::{Chart, ChartExtent, ChartManager, ChartMarker, PreservedChart},
    connectors::FormulaConnector,
    controller::{Controller, status::Status},
    file_loader::{
        external_links::load_external_link,
        sheet::{load_cols, load_merge_cells, load_sheet_data, load_sheet_format_pr},
        styles::StyleLoader,
    },
    id_manager::SheetIdManager,
    image_manager::{CellImage, ImageManager},
    navigator::{BlockPlace, Navigator},
    settings::Settings,
    sid_assigner::ShadowIdAssigner,
    theme_manager::ThemeManager,
    utils::turn_indexed_color_to_rgb,
};
use logisheets_base::SheetId;
use std::sync::Arc;

use self::sheet::{load_hyperlinks, load_preserved_parts, load_sheet_views};
use crate::workbook::freeze::load_freeze;
pub struct SheetIdFetcher<'a> {
    pub sheet_id_manager: &'a mut SheetIdManager,
}

impl<'a> SheetIdFetcherTrait for SheetIdFetcher<'a> {
    fn fetch_sheet_id(&mut self, sheet_name: &str) -> logisheets_base::SheetId {
        self.sheet_id_manager.get_or_register_id(sheet_name)
    }
}

pub fn load_file(wb: Wb, book_name: String) -> Controller {
    let Status {
        conditional_formatting_manager,
        mut navigator,
        mut container,
        mut sheet_id_manager,
        mut func_id_manager,
        mut text_id_manager,
        mut name_id_manager,
        mut external_links_manager,
        mut sheet_info_manager,
        mut style_manager,
        mut cell_attachment_manager,
        mut formula_manager,
        mut range_manager,
        mut cube_manager,
        mut ext_ref_manager,
        mut exclusive_manager,
        dirty_cells_next_round: mut dirty_cells,
        mut block_schema_manager,
        mut field_render_manager,
        mut enum_set_manager,
        mut image_manager,
        mut chart_manager,
        mut data_validation_manager,
    } = Status::default();
    let mut sheet_id_fetcher = SheetIdFetcher {
        sheet_id_manager: &mut sheet_id_manager,
    };
    if let Some(ers) = &wb.xl.workbook_part.external_references {
        ers.external_references.iter().for_each(|er| {
            let id = &er.id;
            if let Some(link) = wb.xl.external_links.get(id) {
                load_external_link(&mut external_links_manager, link, &mut sheet_id_fetcher);
            }
        })
    }
    let mut settings = Settings::default();
    if let Some(calc_pr) = &wb.xl.workbook_part.calc_pr {
        settings.calc_config.iter_limit = calc_pr.iterate_count as u16;
        settings.calc_config.error = calc_pr.iterate_delta as f32;
    }

    // The pivot caches are workbook-scoped; the tables that read them are kept
    // per sheet. Both have to survive or the pivot is broken either way round.
    settings.pivot_caches = wb.xl.pivot_caches.clone();
    // Parts nothing here models, at both levels above the sheets.
    settings.unknown_workbook_parts = wb.xl.unknown_parts.clone();

    // Everything in `workbook.xml` the controller has no opinion about, kept so
    // a save does not silently delete it. A defined name matters most of these:
    // a formula can reference one, so dropping it turns a working workbook into
    // one full of `#NAME?`.
    {
        let p = &wb.xl.workbook_part;
        settings.preserved_workbook = crate::settings::PreservedWorkbookParts {
            file_version: p.file_version.clone(),
            file_sharing: p.file_sharing.clone(),
            workbook_pr: p.workbook_pr.clone(),
            workbook_protection: p.workbook_protection.clone(),
            book_views: p.book_views.clone(),
            function_groups: p.function_groups.clone(),
            defined_names: p.defined_names.clone(),
            ole_size: p.ole_size.clone(),
            custom_workbook_views: p.custom_workbook_views.clone(),
            pivot_caches: p.pivot_caches.clone(),
            smart_tag_pr: p.smart_tag_pr.clone(),
            smart_tag_types: p.smart_tag_types.clone(),
            web_publishing: p.web_publishing.clone(),
            file_recovery_pr: p.file_recovery_pr.clone(),
        };
    }

    let Wb {
        xl,
        doc_props,
        logisheets,
        unknown_parts: package_unknown_parts,
    } = wb;
    settings.unknown_package_parts = package_unknown_parts;
    // Authorship and timestamps arrived with the file; the saver used to write
    // `default()` over them.
    settings.doc_props = doc_props;

    // Register sheet names and their positions first
    xl.workbook_part.sheets.sheets.iter().for_each(|ct_sheet| {
        let sheet_name = &ct_sheet.name;
        let sheet_id = sheet_id_manager.get_or_register_id(sheet_name);
        navigator.add_sheet_id(&sheet_id);
        sheet_info_manager.pos.push_back(sheet_id);
        settings.sheet_ooxml_ids.insert(sheet_id, ct_sheet.sheet_id);
        if ct_sheet.state != StSheetState::Visible {
            sheet_info_manager.hiddens.insert(sheet_id);
        }
    });
    // Rows the file hides only because a filter does: not the user's own
    // hidden rows, so the flag comes off once the rows are read.
    let mut filter_hidden: Vec<(SheetId, usize)> = vec![];
    let mut app_data = vec![];
    let mut review = vec![];
    // Chart-to-block bindings are restored after the sheet walk: the charts
    // themselves are loaded from each sheet's drawing further down, so there is
    // nothing to bind to yet.
    let mut pending_chart_sources: Vec<(SheetId, logisheets_workbook::logisheets::ChartSourceXml)> =
        vec![];

    if let Some(logisheets) = logisheets {
        app_data = logisheets.apps;
        review = logisheets.review_steps;
        // Restore the workbook-wide FieldRenderManager (per-renderId
        // style + diy_render flags) before walking sheets, so cell load
        // and any downstream display calls see the populated formatters.
        // `numFmt` strings are replayed through `style_manager` to mint
        // fresh, valid style ids — the xlsx-side style table renumbers
        // entries on load, so the originally-saved StyleId wouldn't be
        // safe to reuse.
        crate::block_manager::field_manager::persistence::load_field_renders(
            &mut field_render_manager,
            &mut style_manager,
            logisheets.field_renders,
        );
        // The workbook's enum sets, before any schema loads: a field declaring
        // `enum{setId}` needs its options present for the membership rule to
        // mean anything.
        crate::block_manager::enum_manager::persistence::load_enum_sets(
            &mut enum_set_manager,
            logisheets.enum_sets,
        );
        // Links are restored AFTER all sheets' blocks load — a cross-sheet link's
        // target block may live on a sheet loaded later. Collect (source sheet,
        // link) here, resolve below.
        let mut pending_links: Vec<(SheetId, logisheets_workbook::logisheets::LinkRangeXml)> =
            vec![];
        logisheets
            .sheets
            .into_iter()
            .enumerate()
            .for_each(|(idx, sheet_data)| {
                let logisheets_workbook::logisheets::Sheet {
                    block_ranges,
                    cell_appendices,
                    row_schemas,
                    col_schemas,
                    random_schemas,
                    link_ranges,
                    chart_sources,
                } = sheet_data;
                let sheet_id = sheet_info_manager.get_sheet_id(idx).unwrap();
                navigator.add_sheet_id(&sheet_id);
                // Restore schemas first so any downstream cell load that
                // queries `block_schema_manager` (e.g. for resolving block
                // ref names) sees the populated state.
                crate::block_manager::schema_manager::persistence::load_schemas_for_sheet(
                    &mut block_schema_manager,
                    sheet_id,
                    row_schemas,
                    col_schemas,
                    random_schemas,
                );
                block_ranges.into_iter().for_each(|block_range| {
                    let block_id = block_range.block_id;
                    let master_row = block_range.start_row;
                    let master_col = block_range.start_col;
                    let master_cell_id = navigator
                        .fetch_norm_cell_id(&sheet_id, master_row, master_col)
                        .unwrap();
                    let owner = block_range.owner.clone().unwrap_or_default();
                    let modify_policy = block_range
                        .modify_policy
                        .as_deref()
                        .map(crate::edit_action::ModifyPolicy::from_wire_str)
                        .unwrap_or_default();
                    let parse_perm = |s: &Option<String>| {
                        s.as_deref()
                            .map(crate::edit_action::ModifyPolicy::from_wire_str)
                    };
                    let permissions = crate::edit_action::BlockPermissions {
                        insert_delete_lines: parse_perm(&block_range.perm_insert_delete_lines),
                        remove_block: parse_perm(&block_range.perm_remove_block),
                        modify_schema: parse_perm(&block_range.perm_modify_schema),
                        cell_input: parse_perm(&block_range.perm_cell_input),
                        sort_by_field: parse_perm(&block_range.perm_sort_by_field),
                        modify_description: parse_perm(&block_range.perm_modify_description),
                        override_validation: parse_perm(&block_range.perm_override_validation),
                    };
                    let block_place = BlockPlace::new(
                        master_cell_id,
                        block_range.row_cnt as u32,
                        block_range.col_cnt as u32,
                        owner,
                        modify_policy,
                    )
                    .with_description(block_range.description.clone().unwrap_or_default())
                    .with_permissions(permissions)
                    .with_analyzes(block_range.analyzes)
                    .with_origin(
                        block_range
                            .origin
                            .as_ref()
                            .map(crate::file_saver::block_origin::from_xml),
                    )
                    .with_pivot(
                        crate::block_manager::schema_manager::field_type::PivotSpec::from_parts(
                            &crate::block_manager::schema_manager::field_type::PivotSpecParts {
                                row_dim: block_range.pivot_row_dim.clone().unwrap_or_default(),
                                col_dim: block_range.pivot_col_dim.clone(),
                                measure: block_range.pivot_measure.clone().unwrap_or_default(),
                                func: block_range.pivot_func.clone().unwrap_or_default(),
                                order: block_range.pivot_order.clone(),
                                order_values: Some(
                                    block_range
                                        .pivot_order_values
                                        .iter()
                                        .map(|v| v.value.clone())
                                        .collect(),
                                ),
                                filters: Some(
                                    block_range
                                        .pivot_filters
                                        .iter()
                                        .map(|f| {
                                            crate::block_manager::schema_manager::field_type::PivotFilter {
                                                field: f.field.clone(),
                                                criteria: f.criteria.clone(),
                                            }
                                        })
                                        .collect(),
                                ),
                            },
                        )
                        // A pivot marker on a block that analyses nothing is
                        // not a pivot, the same refusal the payload path makes.
                        .filter(|_| block_range.analyzes.is_some()),
                    );
                    let filter = block_range
                        .filter
                        .as_ref()
                        .and_then(|x| filter::from_xml(x, &block_place));
                    // Also when the filter itself is not understood, so that
                    // its records come back into view.
                    if let Some(x) = &block_range.filter {
                        filter_hidden.extend(
                            filter::hidden_by_filter_only(x)
                                .into_iter()
                                .map(|line| (sheet_id, master_row + line)),
                        );
                    }
                    let block_place = block_place.with_filter(filter);
                    let sheet_container = container.get_sheet_container_mut(sheet_id);
                    restore_line_infos(block_range.row_infos, &block_place.rows, |id, info| {
                        sheet_container
                            .block_line_info_manager
                            .row_manager
                            .set_info(block_id, id, info);
                    });
                    restore_line_infos(block_range.col_infos, &block_place.cols, |id, info| {
                        sheet_container
                            .block_line_info_manager
                            .col_manager
                            .set_info(block_id, id, info);
                    });
                    let sheet_nav = navigator.sheet_navs.get_mut(&sheet_id).unwrap();
                    sheet_nav.data.blocks.insert(block_id, block_place);
                });
                // After the blocks, because an appendix is addressed by a
                // block-relative offset that only a live `BlockPlace` can turn
                // back into the row/col ids the manager is keyed by. An entry
                // naming a block or an offset the file no longer has is
                // dropped: the cell it annotated is gone.
                cell_appendices.into_iter().for_each(|a| {
                    let Some(sheet_nav) = navigator.sheet_navs.get(&sheet_id) else {
                        return;
                    };
                    let Some(bp) = sheet_nav.data.blocks.get(&a.block_id) else {
                        return;
                    };
                    let Some((row, col)) = bp.get_inner_id(a.row_idx as usize, a.col_idx as usize)
                    else {
                        return;
                    };
                    exclusive_manager.appendix_manager.push(
                        sheet_id,
                        logisheets_base::BlockCellId {
                            block_id: a.block_id,
                            row,
                            col,
                        },
                        crate::exclusive::Appendix {
                            craft_id: a.craft_id,
                            tag: a.craft_tag as u8,
                            content: a.content,
                        },
                    );
                });
                // Defer link restoration until every sheet's blocks exist.
                link_ranges
                    .into_iter()
                    .for_each(|lr| pending_links.push((sheet_id, lr)));
                chart_sources
                    .into_iter()
                    .for_each(|cs| pending_chart_sources.push((sheet_id, cs)));
            });
        // All blocks on all sheets now exist — restore each link. The source range
        // is on its own sheet; the target block may be on another (`block_sheet_idx`).
        for (src_sheet, lr) in pending_links {
            let tgt_sheet = match sheet_info_manager.get_sheet_id(lr.block_sheet_idx) {
                Some(id) => id,
                None => continue,
            };
            let (rows, cols) = match navigator.get_block_size(&tgt_sheet, &lr.block_id) {
                Ok(v) => v,
                Err(_) => continue,
            };
            if rows == 0 || cols == 0 {
                continue;
            }
            if let (Ok(s0), Ok(s1), Ok(b0), Ok(b1)) = (
                navigator.fetch_norm_cell_id(&src_sheet, lr.start_row, lr.start_col),
                navigator.fetch_norm_cell_id(&src_sheet, lr.end_row, lr.end_col),
                navigator.fetch_block_cell_id(&tgt_sheet, &lr.block_id, 0, 0),
                navigator.fetch_block_cell_id(&tgt_sheet, &lr.block_id, rows - 1, cols - 1),
            ) {
                range_manager.add_link(
                    &src_sheet,
                    logisheets_base::NormalRange::AddrRange(s0, s1),
                    tgt_sheet,
                    logisheets_base::BlockRange::AddrRange(b0, b1),
                );
            }
        }
    }
    // `<dxfs>` is captured before the per-cell style walk: it is a flat,
    // position-indexed list (dxfId) that conditional formatting and table
    // styles reference, not something the xf walk can reach.
    style_manager.dxf_manager =
        crate::style_manager::dxf_manager::DxfManager::from_ct_dxfs(xl.styles.1.dxfs.as_ref());
    let mut style_loader = StyleLoader::new(&mut style_manager, &xl.styles.1);
    // Persons are workbook-scoped and referenced by threaded comments, so they
    // must be registered before any sheet's comments are loaded.
    if let Some(persons) = &xl.persons {
        load_persons(persons, &mut cell_attachment_manager);
    }
    // Structured tables (`<table>` parts) aren't modeled by the engine; we turn
    // each into a form block after the load finishes (see `convert_tables_to_blocks`).
    // Collect the conversion specs during the sheet walk, where the OOXML table
    // metadata is in scope.
    let mut pending_tables: Vec<TableConvertSpec> = Vec::new();
    // TODO: Here we should we `.into_iter()` to take the ownership logically
    // rather than call `.clone()` below.
    xl.workbook_part
        .sheets
        .sheets
        .iter()
        .enumerate()
        .for_each(|(sheet_idx, ct_sheet)| {
            let sheet_name = &ct_sheet.name;
            let sheet_id = sheet_id_manager.get_or_register_id(sheet_name);
            let id = &ct_sheet.id;
            if let Some(ws) = xl.worksheets.get(id) {
                // Threaded comments are the source of truth; fall back to the
                // legacy `commentsN.xml` only when no threaded part exists.
                if let Some(threaded) = &ws.threaded_comments {
                    load_threaded_comments(
                        sheet_id,
                        threaded,
                        &mut navigator,
                        &mut cell_attachment_manager,
                    );
                } else if let Some(comments) = &ws.comments {
                    load_comments(
                        sheet_id,
                        comments,
                        &mut navigator,
                        &mut cell_attachment_manager,
                    );
                }
                if let Some(cols) = &ws.worksheet_part.cols {
                    load_cols(
                        sheet_id,
                        &cols.cols,
                        &mut container,
                        &mut style_loader,
                        &mut navigator,
                    )
                }
                if let Some(merge_cells) = &ws.worksheet_part.merge_cells {
                    load_merge_cells(
                        sheet_id,
                        merge_cells,
                        &mut navigator,
                        &mut cell_attachment_manager,
                    )
                }
                if let Some(hyperlinks) = &ws.worksheet_part.hyperlinks {
                    load_hyperlinks(
                        sheet_id,
                        hyperlinks,
                        &ws.hyperlink_targets,
                        &mut navigator,
                        &mut cell_attachment_manager,
                    )
                }
                if let Some(sheet_format_pr) = &ws.worksheet_part.sheet_format_pr {
                    load_sheet_format_pr(&mut settings, sheet_id, sheet_format_pr)
                }
                if let Some(sheet_views) = &ws.worksheet_part.sheet_views {
                    load_sheet_views(&mut settings, sheet_id, sheet_views);
                    sheet_info_manager.set_freeze(sheet_id, load_freeze(sheet_views));
                }
                if let Some(sheet_pr) = &ws.worksheet_part.sheet_pr {
                    load_sheet_pr(&mut sheet_info_manager, sheet_id, sheet_pr);
                }
                load_sheet_data(
                    sheet_id,
                    &book_name,
                    &ws.worksheet_part.sheet_data,
                    &mut navigator,
                    &mut sheet_id_manager,
                    &mut sheet_info_manager,
                    &mut text_id_manager,
                    &mut func_id_manager,
                    &mut name_id_manager,
                    &mut external_links_manager,
                    &mut container,
                    &mut formula_manager,
                    &mut range_manager,
                    &mut cube_manager,
                    &mut ext_ref_manager,
                    &block_schema_manager,
                    &enum_set_manager,
                    &mut style_loader,
                    &xl,
                    &mut dirty_cells,
                );
                if let Some(drawing) = &ws.drawing {
                    load_cell_images(
                        sheet_id,
                        drawing,
                        &xl.medias,
                        &navigator,
                        &mut image_manager,
                    );
                    load_charts(
                        sheet_id,
                        drawing,
                        &navigator,
                        &sheet_id_manager,
                        &mut chart_manager,
                    );
                }
                // Data validation is anchored on cell ids once load settles
                // (see `model_loaded` below).
                if let Some(dv) = &ws.worksheet_part.data_validations {
                    data_validation_manager.set_loaded(sheet_id, dv.clone());
                }
                // Unmodeled worksheet parts (conditional formatting, hyperlinks,
                // filters, page setup, protection, ...) are preserved verbatim so
                // open→save doesn't drop them. `<tableParts>` is intentionally NOT
                // preserved: we convert every `<table>` into a block below and never
                // author a `tableN.xml`, so a retained reference would dangle.
                load_preserved_parts(
                    &mut settings,
                    sheet_id,
                    &ws.worksheet_part,
                    &ws.tables,
                    &ws.pivot_tables,
                    &ws.unknown_parts,
                );
                // Queue each structured table for table→block conversion (done
                // after the load completes, once the container holds every cell).
                for tp in ws.tables.iter() {
                    if let Some(spec) = table_part_to_spec(sheet_idx, &tp.table) {
                        pending_tables.push(spec);
                    }
                }
            }
        });

    for (sheet_id, row) in filter_hidden {
        if let Ok(id) = navigator.fetch_row_id(&sheet_id, row) {
            container.get_row_info_mut(sheet_id, id).hidden = false;
        }
    }

    // Range→member-cell dependency edges aren't laid down during the
    // incremental load (`add_ast_node` records only the formula→range edge, and
    // a formula can reference cells that load later). Now that every cell and
    // range is registered, rebuild them so range formulas (e.g. `=SUM(A1:B2)`)
    // recompute when a member cell changes — mirroring the live input path.
    {
        let mut sid = ShadowIdAssigner::new();
        let mut connector = FormulaConnector {
            book_name: book_name.as_str(),
            sheet_pos_manager: &mut sheet_info_manager,
            sheet_id_manager: &mut sheet_id_manager,
            text_id_manager: &mut text_id_manager,
            func_id_manager: &mut func_id_manager,
            range_manager: &mut range_manager,
            cube_manager: &mut cube_manager,
            ext_ref_manager: &mut ext_ref_manager,
            name_id_manager: &mut name_id_manager,
            id_navigator: &navigator,
            idx_navigator: &navigator,
            external_links_manager: &mut external_links_manager,
            block_schema_manager: &block_schema_manager,
            enum_set_manager: &enum_set_manager,
            container: &container,
            sid_assigner: &mut sid,
        };
        // Workbook-scoped defined names, now that every sheet a definition can
        // name is registered. The rest — sheet-scoped names and Excel's
        // built-ins (`_xlnm.Print_Area`, …) — stay in the verbatim passthrough.
        if let Some(dns) = settings.preserved_workbook.defined_names.take() {
            let context_sheet = connector.sheet_pos_manager.get_sheet_id(0);
            let mut kept = vec![];
            for dn in dns.names {
                let loaded = context_sheet.is_some_and(|sheet| {
                    load_defined_name(&dn, sheet, &mut connector, &mut formula_manager)
                });
                if !loaded {
                    kept.push(dn);
                }
            }
            if !kept.is_empty() {
                settings.preserved_workbook.defined_names = Some(CtDefinedNames { names: kept });
            }
        }
        formula_manager.rebuild_range_deps(&connector);
    }

    let status = Status {
        navigator,
        formula_manager,
        container,
        sheet_id_manager,
        func_id_manager,
        text_id_manager,
        name_id_manager,
        external_links_manager,
        sheet_info_manager,
        style_manager,
        cell_attachment_manager,
        dirty_cells_next_round: dirty_cells,
        range_manager,
        cube_manager,
        ext_ref_manager,
        exclusive_manager,
        block_schema_manager,
        field_render_manager,
        enum_set_manager,
        image_manager,
        chart_manager: {
            // Every chart is loaded by now, so a saved binding has something
            // to attach to. A binding whose chart is gone is dropped.
            let mut cm = chart_manager;
            for (sheet_id, cs) in pending_chart_sources {
                cm.set_source(
                    sheet_id,
                    &cs.chart_id,
                    Some(crate::chart_manager::ChartBlockSource {
                        block_id: cs.block_id,
                        category_field: cs.category_field,
                        value_fields: cs.value_fields.into_iter().map(|f| f.name).collect(),
                    }),
                );
            }
            cm
        },
        data_validation_manager,
        conditional_formatting_manager,
    };
    if let Some(theme) = xl.theme {
        settings.theme = ThemeManager::from(theme.1);
    }
    let mut controller = Controller::from(status, book_name, settings, app_data);
    controller.loaded_review = review;
    convert_tables_to_blocks(&mut controller, pending_tables);
    materialize_loaded_schema_rules(&mut controller);
    // Must run last: `sqref` is resolved against the navigator, and blocks only
    // exist once the table conversion above has run — a rule covering a
    // converted table has to anchor on block cell ids, not the normal cell ids
    // those coordinates had mid-load.
    model_conditional_formatting(&mut controller);
    // Same reason: a rule over a converted table anchors on its block cells.
    let status = &mut controller.status;
    status
        .data_validation_manager
        .model_loaded(&status.navigator);
    controller
}

/// Re-install the shadow cells that a block's loaded rules describe.
///
/// A field's `validation_formula` / `editability_formula` is a TEMPLATE. It is
/// stored on the schema, but what the host actually reads is the shadow cell the
/// template is instantiated into on every row, and installing those shadows is a
/// side effect of the `BindFormSchema` executor. Loading a file restores the
/// schema map directly, so the rules came back as data and did nothing: a
/// workbook whose cells were flagged invalid before it was saved reopened with
/// every flag gone, and the templates were still sitting right there in
/// `get_all_blocks` to say they should not have been.
///
/// `UpsertFieldFormulas` with three empty vecs is exactly this pass: empty means
/// "keep the rules you have" to the schema executor, and the formula executor
/// then re-walks every (row × field) and re-materializes value, validation and
/// editability. So the rules are replayed through the same code path that
/// installed them the first time, rather than through a second implementation
/// that could drift from it.
fn materialize_loaded_schema_rules(controller: &mut Controller) {
    use crate::edit_action::{EditAction, EditPayload, PayloadsAction, UpsertFieldFormulas};

    let mut targets: Vec<(usize, usize)> = controller
        .status
        .block_schema_manager
        .schemas
        .keys()
        .filter_map(|(sheet_id, block_id)| {
            let idx = controller
                .status
                .sheet_info_manager
                .get_sheet_idx(sheet_id)?;
            Some((idx, *block_id))
        })
        .collect();
    // The map is unordered and this issues edits, so fix an order: a load must
    // produce the same workbook every time.
    targets.sort_unstable();
    if targets.is_empty() {
        return;
    }

    let payloads = targets
        .into_iter()
        .map(|(sheet_idx, block_id)| {
            EditPayload::UpsertFieldFormulas(UpsertFieldFormulas {
                sheet_idx,
                block_id,
                field_formulas: vec![],
                validation_formulas: vec![],
                editability_formulas: vec![],
            })
        })
        .collect();
    controller.handle_action(EditAction::Payloads(PayloadsAction {
        payloads,
        undoable: false,
        init: false,
    }));
}

/// Move each sheet's `<conditionalFormatting>` out of the verbatim passthrough
/// and into the manager, resolving every `sqref` rectangle to the stable ids
/// that let it track row/column edits.
///
/// An element whose `sqref` resolves to nothing (malformed, or referring to a
/// sheet region that no longer exists) is left in `preserved_parts` so it still
/// round-trips as raw XML — modeling what we can must never lose what we can't.
fn model_conditional_formatting(controller: &mut Controller) {
    use crate::conditional_formatting_manager::{CfBlock, CfRule, resolve::resolve_sqref};

    let sheet_ids: Vec<_> = controller
        .settings
        .preserved_parts
        .keys()
        .cloned()
        .collect();
    for sheet_id in sheet_ids {
        let raw = match controller.settings.preserved_parts.get_mut(&sheet_id) {
            Some(p) if !p.conditional_formatting.is_empty() => {
                std::mem::take(&mut p.conditional_formatting)
            }
            _ => continue,
        };
        // Resolve first (immutable borrow of the navigator), then mint ids
        // (mutable borrow of the manager) — the two can't overlap.
        let mut resolved = Vec::new();
        let mut unmodeled = Vec::new();
        for cf in raw {
            let ranges = resolve_sqref(&controller.status.navigator, sheet_id, &cf.sqref);
            if ranges.is_empty() || cf.cf_rules.is_empty() {
                unmodeled.push(cf);
                continue;
            }
            resolved.push((ranges, cf.cf_rules, cf.pviot));
        }
        let manager = &mut controller.status.conditional_formatting_manager;
        let mut blocks = imbl::Vector::new();
        for (ranges, rules, pivot) in resolved {
            blocks.push_back(CfBlock {
                ranges,
                rules: rules
                    .into_iter()
                    .map(|rule| CfRule {
                        id: manager.mint_rule_id(),
                        rule,
                    })
                    .collect(),
                pivot,
            });
        }
        manager.set_sheet(sheet_id, blocks);
        if let Some(p) = controller.settings.preserved_parts.get_mut(&sheet_id) {
            p.conditional_formatting = unmodeled;
        }
    }
}

/// A structured OOXML table queued for conversion into a form block. Positions
/// are 0-based; the region already EXCLUDES the header row(s) (which supply the
/// field names) and any totals row(s).
struct TableConvertSpec {
    sheet_idx: usize,
    /// The table's `displayName`. Excel keeps these unique per workbook and
    /// identifier-shaped, so it makes a far better ref name than a serial
    /// number — `BLOCKREF("Sales","north","q1")` works on a file nobody
    /// prepared, which is the whole point of adopting the table at all.
    name: String,
    master_row: usize,
    master_col: usize,
    row_cnt: usize,
    col_cnt: usize,
    /// Field names, one per column, taken from the table's column headers
    /// (blank/missing names fall back to `Field N`).
    field_names: Vec<String>,
}

/// Turn one OOXML `<table>` into a conversion spec: parse its `ref` range, drop
/// the header and totals rows, and pull the column names. Returns `None` when
/// the table has no data rows or an unparseable reference.
fn table_part_to_spec(
    sheet_idx: usize,
    table: &logisheets_workbook::prelude::Table,
) -> Option<TableConvertSpec> {
    let rect = crate::data_validation_manager::parse_sqref(&table.reference)
        .into_iter()
        .next()?;
    // A whole-row/col ref (open bound) isn't a real table region.
    if rect.r1 == usize::MAX || rect.c1 == usize::MAX {
        return None;
    }
    let header = table.header_row_count as usize;
    let totals = table.totals_row_count as usize;
    let master_row = rect.r0 + header;
    if rect.r1 < master_row {
        return None;
    }
    let rows_incl_totals = rect.r1 - master_row + 1;
    if rows_incl_totals <= totals {
        return None; // header/totals only — nothing to record.
    }
    let row_cnt = rows_incl_totals - totals;
    let col_cnt = rect.c1 - rect.c0 + 1;
    if row_cnt == 0 || col_cnt == 0 {
        return None;
    }
    let mut field_names: Vec<String> = table
        .table_columns
        .table_column
        .iter()
        .map(|c| c.name.clone())
        .collect();
    field_names.resize(col_cnt, String::new());
    for (i, name) in field_names.iter_mut().enumerate() {
        if name.trim().is_empty() {
            *name = format!("Field {}", i + 1);
        }
    }
    Some(TableConvertSpec {
        sheet_idx,
        name: table.display_name.clone(),
        master_row,
        master_col: rect.c0,
        row_cnt,
        col_cnt,
        field_names,
    })
}

/// Realize each queued table as a form block: `ConvertBlock` keeps the region's
/// existing cell values while re-homing them into the block, then
/// `BindFormSchema` attaches a schema whose ref name is the table's own
/// `displayName` (or `unspecified-<blockId>` when that is missing or already
/// taken) and whose fields are the table's column headers (all "unspecified" type —
/// the host renders them as plain cells). A failure on one table is skipped so
/// the rest of the workbook still loads.
fn convert_tables_to_blocks(controller: &mut Controller, specs: Vec<TableConvertSpec>) {
    use crate::edit_action::{
        BindFormSchema, ConvertBlock, EditAction, EditPayload, PayloadsAction, SchemaFieldSpec,
    };
    for spec in specs {
        let sheet_id = match controller
            .status
            .sheet_info_manager
            .get_sheet_id(spec.sheet_idx)
        {
            Some(id) => id,
            None => continue,
        };
        let block_id = match controller
            .status
            .navigator
            .get_available_block_id(&sheet_id)
        {
            Ok(id) => id,
            Err(_) => continue,
        };
        // Prefer the table's own name; fall back to the serial form when it is
        // empty or already taken (ref names address blocks, so they must be
        // unique).
        let taken = controller
            .status
            .block_schema_manager
            .refs
            .contains_key(&spec.name);
        let ref_name = if spec.name.trim().is_empty() || taken {
            format!("unspecified-{}", block_id)
        } else {
            spec.name.clone()
        };
        // A table adopted from an .xlsx declares nothing about its fields: the
        // header row gives names, and nothing in the file says what the values
        // mean. They come in unspecified, which is the honest reading.
        let fields: Vec<SchemaFieldSpec> = spec
            .field_names
            .iter()
            .enumerate()
            .map(|(c, name)| SchemaFieldSpec::new(name.clone(), format!("{}-{}", ref_name, c)))
            .collect();
        let payloads = vec![
            EditPayload::ConvertBlock(ConvertBlock {
                sheet_idx: spec.sheet_idx,
                id: block_id,
                master_row: spec.master_row,
                master_col: spec.master_col,
                row_cnt: spec.row_cnt,
                col_cnt: spec.col_cnt,
            }),
            EditPayload::BindFormSchema(BindFormSchema {
                ref_name,
                sheet_idx: spec.sheet_idx,
                block_id,
                field_from: 0,
                key_idx: 0,
                fields,
                row: true,
                // A structured table adopted from a file keeps its own header
                // handling: the loader reads `headerRowCount` into the block's
                // geometry, so what arrives here is records only.
                header_idx: None,
                unique_together: None,
            }),
        ];
        controller.handle_action(EditAction::Payloads(PayloadsAction {
            payloads,
            undoable: false,
            init: false,
        }));
    }
}

/// Pull cell images out of a worksheet drawing part into the `ImageManager`.
/// Each `twoCellAnchor` picture is resolved through the drawing's rels to a
/// media file, and anchored to the `CellId` of its `from` marker so it moves
/// with the cell.
fn load_cell_images(
    sheet_id: SheetId,
    drawing: &WorksheetDrawing,
    medias: &[Media],
    navigator: &Navigator,
    image_manager: &mut ImageManager,
) {
    for anchor in drawing.content.two_cell_anchors.iter() {
        let (col, row) = anchor.anchor_cell();
        if col < 0 || row < 0 {
            continue;
        }
        let embed = match anchor.embed_rid() {
            Some(e) => e,
            None => continue,
        };
        let media_name = match drawing.media_name_of(embed) {
            Some(n) => n,
            None => continue,
        };
        let media = match medias.iter().find(|m| m.name == media_name) {
            Some(m) => m,
            None => continue,
        };
        let (id, format) = match media_name.rsplit_once('.') {
            Some((base, ext)) => (base.to_string(), ext.to_ascii_lowercase()),
            None => (media_name.clone(), String::from("png")),
        };
        if let Ok(cell_id) = navigator.fetch_cell_id(&sheet_id, row as usize, col as usize) {
            image_manager.insert(
                sheet_id,
                cell_id,
                CellImage {
                    id,
                    format,
                    data: Arc::new(media.data.clone()),
                },
            );
        }
    }
}

/// Pull charts out of a worksheet drawing into the `ChartManager`. Each
/// `graphicFrame` anchor is paired with its part through the drawing's
/// relationships, and anchored by the CellIds of its from/to markers so it
/// shifts with row/column edits.
///
/// A chart is never skipped for being unreadable. A chartEx chart, or a
/// classic one whose part does not parse, is loaded as a [`PreservedChart`]:
/// placed and saved like the rest, drawn as a placeholder. Skipping it is
/// what a save used to turn into a deletion.
fn load_charts(
    sheet_id: SheetId,
    drawing: &WorksheetDrawing,
    navigator: &Navigator,
    sheets: &crate::id_manager::SheetIdManager,
    chart_manager: &mut ChartManager,
) {
    use logisheets_workbook::rtypes::{CHART, CHART_EX};

    let chart_parts: Vec<&PassthroughPart> = drawing
        .chart_parts
        .iter()
        .filter(|p| p.rtype == CHART || p.rtype == CHART_EX)
        .collect();
    if chart_parts.is_empty() {
        return;
    }

    // An anchor names its chart through the drawing's relationships, so pair
    // them that way rather than by position. Position happened to work while
    // there was one anchor list; with `oneCellAnchor` there are two, and their
    // interleaving in the file is not recoverable from the parsed lists.
    let part_by_rid = |rid: &str| -> Option<&&PassthroughPart> {
        let target = drawing.rels.iter().find(|r| r.id == rid)?.target.as_str();
        let file = target.rsplit('/').next()?;
        chart_parts
            .iter()
            .find(|p| p.path.rsplit('/').next() == Some(file))
    };
    // The part an anchor holds, and — for a chartEx, which Excel wraps in
    // `mc:AlternateContent` — how that wrapper goes back out.
    let anchored = |frame: &Option<CtGraphicFrame>,
                    alt: &Option<CtAlternateContent>|
     -> Option<(&PassthroughPart, Option<ChartExFrame>)> {
        if let Some(rid) = frame.as_ref().and_then(|f| f.chart_rid()) {
            return part_by_rid(rid).map(|p| (*p, None));
        }
        let alt = alt.as_ref()?;
        let part = part_by_rid(alt.chart_ex_rid()?)?;
        let ex = ChartExFrame {
            requires: alt.requires().unwrap_or("cx1").to_string(),
            fallback: alt.fallback.clone(),
        };
        Some((*part, Some(ex)))
    };

    // Both anchor kinds, each contributing its own extent. Access marker fields
    // directly rather than naming the marker type: `CtMarker` is ambiguous
    // through the workbook prelude glob (both `complex_types` and `drawing_part`
    // export one), but the concrete field access off the anchor is unambiguous.
    let mut found: Vec<(
        &PassthroughPart,
        Option<ChartExFrame>,
        ChartMarker,
        ChartExtent,
    )> = vec![];
    for a in drawing.content.two_cell_anchors.iter() {
        let Some((part, ex)) = anchored(&a.graphic_frame, &a.alternate_content) else {
            continue;
        };
        let Some(from) = chart_marker(
            sheet_id,
            a.from.col.v,
            a.from.row.v,
            a.from.col_off.v,
            a.from.row_off.v,
            navigator,
        ) else {
            continue;
        };
        let Some(to) = chart_marker(
            sheet_id,
            a.to.col.v,
            a.to.row.v,
            a.to.col_off.v,
            a.to.row_off.v,
            navigator,
        ) else {
            continue;
        };
        found.push((part, ex, from, ChartExtent::ToCell(to)));
    }
    for a in drawing.content.one_cell_anchors.iter() {
        let Some((part, ex)) = anchored(&a.graphic_frame, &a.alternate_content) else {
            continue;
        };
        let Some(from) = chart_marker(
            sheet_id,
            a.from.col.v,
            a.from.row.v,
            a.from.col_off.v,
            a.from.row_off.v,
            navigator,
        ) else {
            continue;
        };
        found.push((
            part,
            ex,
            from,
            ChartExtent::Size {
                cx: a.ext.cx,
                cy: a.ext.cy,
            },
        ));
    }

    for (part, ex, from, extent) in found {
        let parsed = if ex.is_some() {
            None
        } else {
            parse_chart(&part.data)
        };
        let preserved = match (&parsed, ex) {
            (Some(_), _) => None,
            (None, Some(ex)) => {
                let data = parse_chart_ex(&part.data);
                let ranges = data
                    .as_ref()
                    .map(|d| crate::chart_manager::chart_ex_ranges(d, navigator, sheets, sheet_id))
                    .unwrap_or_default();
                Some(Box::new(PreservedChart {
                    kind: chart_ex_layout_id(&part.data).unwrap_or_else(|| "chartEx".to_string()),
                    ex: Some(ex),
                    data,
                    ranges,
                    edited: false,
                }))
            }
            (None, None) => Some(Box::new(PreservedChart {
                kind: "chart".to_string(),
                ex: None,
                data: None,
                ranges: Vec::new(),
                edited: false,
            })),
        };
        let data = parsed.unwrap_or_else(ChartData::empty);
        let id = part
            .path
            .rsplit('/')
            .next()
            .and_then(|f| f.strip_suffix(".xml"))
            .unwrap_or("chart")
            .to_string();
        let refs = crate::chart_manager::ChartRefs::from_data(navigator, sheets, sheet_id, &data);
        chart_manager.add(
            sheet_id,
            Chart {
                id,
                from,
                extent,
                part_path: part.path.clone(),
                data,
                // Its own part and satellites only, so deleting it deletes
                // them and no other chart re-emits them.
                raw: Arc::new(drawing.chart_tree(&part.path)),
                // Restored from logisheets.xml further down; an xlsx written by
                // Excel has no block bindings at all.
                source: None,
                // The file states its ranges in A1; from here on the cells
                // themselves are what the chart follows.
                refs,
                preserved,
            },
        );
    }
}

fn chart_marker(
    sheet_id: SheetId,
    col: i32,
    row: i32,
    col_off: i64,
    row_off: i64,
    navigator: &Navigator,
) -> Option<ChartMarker> {
    if col < 0 || row < 0 {
        return None;
    }
    let cell = navigator
        .fetch_cell_id(&sheet_id, row as usize, col as usize)
        .ok()?;
    Some(ChartMarker {
        cell,
        col_off,
        row_off,
    })
}

fn load_sheet_pr(
    sheet_info_manager: &mut crate::workbook::sheet_info_manager::SheetInfoManager,
    sheet_id: u16,
    sheet_pr: &CtSheetPr,
) {
    let color = &sheet_pr.tab_color;
    if let Some(color) = color {
        if let Some(rgb) = &color.rgb {
            sheet_info_manager.colors.insert(sheet_id, rgb.clone());
        }
        if let Some(index) = color.indexed {
            let rgb = turn_indexed_color_to_rgb(index);
            sheet_info_manager.colors.insert(sheet_id, rgb);
        }
    }
}

/// Put each persisted `<rowInfos>` / `<colInfos>` entry back on the line it
/// came from.
///
/// The writer emits only the ANNOTATED lines, so their position in the list
/// says nothing about their position in the block. `line` carries the real one.
/// Files written before that attribute existed have `None`, and the best that
/// can be done for them is the original positional zip — right when every line
/// was annotated, which is the only case that ever worked anyway.
fn restore_line_infos<T: Copy>(
    infos: Vec<logisheets_workbook::logisheets::BlockLineInfo>,
    ids: &imbl::Vector<T>,
    mut set: impl FnMut(T, crate::container::block_line_info_manager::BlockLineInfo),
) where
    T: Clone,
{
    for (positional, info) in infos.into_iter().enumerate() {
        let at = info.line.map_or(positional, |l| l as usize);
        let Some(id) = ids.get(at) else { continue };
        set(*id, info.into());
    }
}

#[cfg(test)]
mod tests {
    use super::restore_line_infos;
    use logisheets_workbook::logisheets::BlockLineInfo as Xml;

    fn xml(line: Option<u32>, field_id: &str) -> Xml {
        Xml {
            line,
            style: None,
            name: None,
            field_id: field_id.to_string(),
            diy_render: None,
        }
    }

    fn restored(infos: Vec<Xml>) -> Vec<(u32, String)> {
        let ids: imbl::Vector<u32> = (0..4u32).collect();
        let mut out = Vec::new();
        restore_line_infos(infos, &ids, |id, info| out.push((id, info.field_id)));
        out.sort();
        out
    }

    #[test]
    fn an_entry_lands_on_the_line_it_names() {
        assert_eq!(
            restored(vec![xml(Some(2), "c"), xml(Some(0), "a")]),
            vec![(0, "a".to_string()), (2, "c".to_string())],
            "order in the list says nothing; `line` does"
        );
    }

    #[test]
    fn a_legacy_entry_without_a_line_falls_back_to_its_position() {
        // Files written before `line` existed carry only the annotated lines,
        // in axis order. Zipping them onto the block's axis is what the loader
        // always did, and it is right for the only case that ever worked: a
        // block annotated end to end.
        assert_eq!(
            restored(vec![xml(None, "a"), xml(None, "b"), xml(None, "c")]),
            vec![
                (0, "a".to_string()),
                (1, "b".to_string()),
                (2, "c".to_string())
            ]
        );
    }

    #[test]
    fn a_line_the_block_no_longer_has_is_dropped_not_panicked_on() {
        // The block can have shrunk since the file was written; indexing past
        // its axis used to be a panic waiting to happen.
        assert_eq!(restored(vec![xml(Some(99), "gone")]), vec![]);
    }
}

/// Parse one `<definedName>` into the formula manager. False when it is not a
/// plain workbook-scoped name this engine evaluates, so the caller keeps it
/// verbatim instead.
fn load_defined_name(
    dn: &CtDefinedName,
    context_sheet: SheetId,
    connector: &mut FormulaConnector,
    formula_manager: &mut crate::formula_manager::FormulaManager,
) -> bool {
    use logisheets_base::id_fetcher::IdFetcherTrait;

    if dn.local_sheet_id.is_some()
        || dn.hidden
        || dn.name.starts_with("_xlnm.")
        || dn.function
        || dn.vb_procedure
        || dn.xlm
        || !crate::controller::is_valid_defined_name(&dn.name)
    {
        return false;
    }
    let formula = dn.value.trim();
    let formula = formula.strip_prefix('=').unwrap_or(formula);
    let Some(ast) = logisheets_parser::Parser {}.parse(formula, context_sheet, connector) else {
        return false;
    };
    let id = connector.fetch_name_id(&None, &dn.name);
    if formula_manager.name_reaches(&ast, id) {
        return false;
    }
    connector.name_id_manager.set_display(id, &dn.name);
    formula_manager.set_name(id, ast, connector);
    true
}
