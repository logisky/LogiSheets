//! Integration tests for engine-managed validation / editability
//! formula templates. These exercise the Phase 1 + Phase 2 plumbing:
//!
//!   * BindFormSchema accepts validation_formulas / editability_formulas
//!     and the engine auto-installs the corresponding shadow cells on
//!     every existing row.
//!   * InsertRowsInBlock auto-installs shadows on the freshly-grown
//!     rows.
//!   * UpsertFieldFormulas treats empty incoming vecs as "preserve
//!     existing", non-empty as "replace all", and a vec of all-None as
//!     "explicit clear".
//!   * #PLACEHOLDER / #FIELD / #KEY substitutions work inside the rule
//!     templates.
//!
//! Shadow values are read via `Workbook::get_shadow_cell_id` +
//! `get_shadow_info_by_id` — the same path the host UI uses.

use logisheets::Value;
use logisheets::Workbook;
use logisheets_base::CellId;
use logisheets_controller::edit_action::{
    BindFormSchema, BlockInput, CellInput, ConvertBlock, CreateBlock, EditPayload,
    InsertRowsInBlock, PayloadsAction, SchemaFieldSpec, StatusCode, UpsertFieldFormulas,
};
use logisheets_controller::sid_assigner::ShadowKind;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn ok(wb: &mut Workbook, payloads: Vec<EditPayload>) {
    let result = wb.handle_action(logisheets::EditAction::Payloads(PayloadsAction {
        payloads,
        undoable: true,
        init: false,
    }));
    assert!(
        matches!(result.status, StatusCode::Ok(_)),
        "transaction should succeed; got status: {:?}",
        result.status
    );
}

/// Read a shadow's computed value at sheet-absolute (row, col).
fn shadow_value(
    wb: &mut Workbook,
    sheet_idx: usize,
    row: usize,
    col: usize,
    kind: ShadowKind,
) -> Value {
    let scid = wb
        .get_shadow_cell_id(sheet_idx, row, col, kind)
        .unwrap_or_else(|e| panic!("get_shadow_cell_id failed: {:?}", e));
    let eid = match scid.cell_id {
        CellId::EphemeralCell(e) => e,
        other => panic!("expected EphemeralCell, got {:?}", other),
    };
    wb.get_shadow_info_by_id(eid)
        .unwrap_or_else(|e| panic!("get_shadow_info_by_id failed: {:?}", e))
        .value
}

/// Build a single 3-row × 2-col block with a fresh schema. The block's
/// first column is the key; the second column is the value field whose
/// rules we exercise.
///
/// Returns the workbook with: block id 1 at (0,0)–(2,1), key cells at
/// rows 0..3 col 0 already filled with "k0"/"k1"/"k2", value cells at
/// rows 0..3 col 1 filled with the literal numbers 5 / 10 / 15.
fn fresh_block_with_data(
    validation_formulas: Vec<Option<String>>,
    editability_formulas: Vec<Option<String>>,
) -> Workbook {
    let mut wb = Workbook::default();
    ok(
        &mut wb,
        vec![
            EditPayload::CreateBlock(CreateBlock {
                sheet_idx: 0,
                id: 1,
                master_row: 0,
                master_col: 0,
                row_cnt: 3,
                col_cnt: 2,
                owner: None,
                modify_policy: None,
                permissions: None,
                description: None,
                analyzes: None,
                pivot: None,
            }),
            // Keys first (matches the factory-simulator pattern — see
            // `BindFormSchema` arm's comment in
            // formula_manager/executors/mod.rs).
            EditPayload::BlockInput(BlockInput {
                sheet_idx: 0,
                block_id: 1,
                row: 0,
                col: 0,
                input: "k0".into(),
            }),
            EditPayload::BlockInput(BlockInput {
                sheet_idx: 0,
                block_id: 1,
                row: 1,
                col: 0,
                input: "k1".into(),
            }),
            EditPayload::BlockInput(BlockInput {
                sheet_idx: 0,
                block_id: 1,
                row: 2,
                col: 0,
                input: "k2".into(),
            }),
            EditPayload::BindFormSchema(BindFormSchema {
                sheet_idx: 0,
                block_id: 1,
                ref_name: "T".into(),
                field_from: 0,
                key_idx: 0,
                fields: vec![
                    SchemaFieldSpec::new("key", "r0")
                        .with_validation_formula(validation_formulas.first().cloned().flatten())
                        .with_editability_formula(editability_formulas.first().cloned().flatten()),
                    SchemaFieldSpec::new("value", "r1")
                        .with_validation_formula(validation_formulas.get(1).cloned().flatten())
                        .with_editability_formula(editability_formulas.get(1).cloned().flatten()),
                ],
                row: true,
                header_idx: None,
                unique_together: None,
            }),
            // Value cells last — so #PLACEHOLDER references the cell
            // that already exists with these literals.
            EditPayload::BlockInput(BlockInput {
                sheet_idx: 0,
                block_id: 1,
                row: 0,
                col: 1,
                input: "5".into(),
            }),
            EditPayload::BlockInput(BlockInput {
                sheet_idx: 0,
                block_id: 1,
                row: 1,
                col: 1,
                input: "10".into(),
            }),
            EditPayload::BlockInput(BlockInput {
                sheet_idx: 0,
                block_id: 1,
                row: 2,
                col: 1,
                input: "15".into(),
            }),
        ],
    );
    wb
}

// ---------------------------------------------------------------------------
// Phase 1 — schema accepts the rule vecs
// ---------------------------------------------------------------------------

/// BindFormSchema with `#PLACEHOLDER`-based validation:
/// "value >= 10". The engine should install a Validation shadow on
/// every (row, value-col) and the post-calc shadow value should be
/// false / true / true for rows 0..3.
#[test]
fn test_validation_shadow_installed_at_bind_time() {
    let mut wb = fresh_block_with_data(
        vec![None, Some("#PLACEHOLDER>=10".into())],
        vec![None, None],
    );

    // Row 0 (value=5) → FALSE
    let v0 = shadow_value(&mut wb, 0, 0, 1, ShadowKind::Validation);
    assert!(
        matches!(v0, Value::Bool(false)),
        "row 0 should fail validation, got {:?}",
        v0
    );
    // Row 1 (value=10) → TRUE
    let v1 = shadow_value(&mut wb, 0, 1, 1, ShadowKind::Validation);
    assert!(
        matches!(v1, Value::Bool(true)),
        "row 1 should pass, got {:?}",
        v1
    );
    // Row 2 (value=15) → TRUE
    let v2 = shadow_value(&mut wb, 0, 2, 1, ShadowKind::Validation);
    assert!(
        matches!(v2, Value::Bool(true)),
        "row 2 should pass, got {:?}",
        v2
    );
}

/// Editability mirror: same plumbing, different ShadowKind. The
/// permission patch on the host reads UserEditable shadows to gate
/// writes; we just verify the value computes here.
#[test]
fn test_editability_shadow_installed_at_bind_time() {
    let mut wb = fresh_block_with_data(
        vec![None, None],
        vec![None, Some("#PLACEHOLDER<>15".into())],
    );

    let v0 = shadow_value(&mut wb, 0, 0, 1, ShadowKind::UserEditable);
    assert!(
        matches!(v0, Value::Bool(true)),
        "row 0 editable, got {:?}",
        v0
    );
    let v2 = shadow_value(&mut wb, 0, 2, 1, ShadowKind::UserEditable);
    assert!(
        matches!(v2, Value::Bool(false)),
        "row 2 not editable, got {:?}",
        v2
    );
}

/// `#FIELD("key")` should resolve to the row's key column. We build a
/// validation rule that checks the key equals "k1" — row 1 passes,
/// others fail.
#[test]
fn test_field_substitution_in_validation() {
    let mut wb = fresh_block_with_data(
        vec![None, Some(r#"#FIELD("key")="k1""#.into())],
        vec![None, None],
    );

    let v0 = shadow_value(&mut wb, 0, 0, 1, ShadowKind::Validation);
    assert!(
        matches!(v0, Value::Bool(false)),
        "row 0 (k0) should fail, got {:?}",
        v0
    );
    let v1 = shadow_value(&mut wb, 0, 1, 1, ShadowKind::Validation);
    assert!(
        matches!(v1, Value::Bool(true)),
        "row 1 (k1) should pass, got {:?}",
        v1
    );
}

/// `#KEY` resolves to the row's key value (the cell at col 0). Verifies
/// the bare-keyword path, distinct from `#FIELD("key")`.
#[test]
fn test_key_substitution_in_validation() {
    let mut wb = fresh_block_with_data(vec![None, Some(r#"#KEY="k2""#.into())], vec![None, None]);

    let v0 = shadow_value(&mut wb, 0, 0, 1, ShadowKind::Validation);
    assert!(matches!(v0, Value::Bool(false)));
    let v2 = shadow_value(&mut wb, 0, 2, 1, ShadowKind::Validation);
    assert!(matches!(v2, Value::Bool(true)));
}

// ---------------------------------------------------------------------------
// Phase 2 — engine auto-installs on InsertRowsInBlock
// ---------------------------------------------------------------------------

/// After InsertRowsInBlock, the freshly-grown row should have its
/// validation shadow auto-installed by the engine. The shadow's value
/// should reflect the post-insert cell value once the player writes
/// something into the new row.
/// Regression test for a pre-existing sequencer-mode bug:
/// `BlockInput` on a row freshly created by `InsertRowsInBlock`
/// silently wrote to `BlockCell(3, 1)` while the next `get_value(3,1)`
/// read `NormalCell(3, 1)` — a different cell in the container's
/// `imbl::HashMap`. Root cause:
///   * `Locked<Cache>` becomes `Arc<RwLock<Cache>>` under the
///     `sequencer` feature, so cloning `SheetNav` shares the same
///     cache across the live nav and `old_navigator` (the formula
///     executor's idx-nav).
///   * `add_block_place` (InsertRowsInBlock's nav-side handler) used
///     to clean the cache *in place* (`cache.clean_cell()`). A
///     Fetcher operating against the OLD `SheetNav` (whose
///     `data.blocks` was still pre-insert) could then write
///     `(3, 1) → NormalCell` into that same shared cache. Subsequent
///     reads via the NEW SheetNav saw the stale mapping.
/// Fix: `sn.cache = Default::default()` — give the new SheetNav an
/// independent `Locked<Cache>`, so old-Fetcher writes don't leak.
#[test]
fn probe_insert_rows_then_blockinput_writes_value() {
    let mut wb = fresh_block_with_data(vec![None, None], vec![None, None]);
    ok(
        &mut wb,
        vec![EditPayload::InsertRowsInBlock(InsertRowsInBlock {
            sheet_idx: 0,
            block_id: 1,
            start: 3,
            cnt: 1,
        })],
    );
    ok(
        &mut wb,
        vec![EditPayload::BlockInput(BlockInput {
            sheet_idx: 0,
            block_id: 1,
            row: 3,
            col: 1,
            input: "42".into(),
        })],
    );
    let ws = wb.get_sheet_by_idx(0).unwrap();
    let val = ws.get_value(3, 1).unwrap();
    assert!(
        matches!(val, Value::Number(n) if (n - 42.0).abs() < 1e-9),
        "BlockInput should write to fresh row, got {:?}",
        val
    );
}

/// After InsertRowsInBlock, the freshly-grown row should have its
/// validation shadow auto-installed by the engine. The shadow's value
/// should reflect the post-insert cell value once the player writes
/// something into the new row.
#[test]
fn test_insert_rows_auto_installs_validation_shadow() {
    let mut wb = fresh_block_with_data(
        vec![None, Some("#PLACEHOLDER>=10".into())],
        vec![None, None],
    );

    // Two-step: grow first, then write. Bundling them in one tx
    // matches the factory-simulator pattern but exposes the issue
    // we're testing differently — split them so each step's effect on
    // the calc engine is observable in isolation.
    ok(
        &mut wb,
        vec![EditPayload::InsertRowsInBlock(InsertRowsInBlock {
            sheet_idx: 0,
            block_id: 1,
            start: 3,
            cnt: 1,
        })],
    );

    ok(
        &mut wb,
        vec![
            EditPayload::BlockInput(BlockInput {
                sheet_idx: 0,
                block_id: 1,
                row: 3,
                col: 0,
                input: "k3".into(),
            }),
            EditPayload::BlockInput(BlockInput {
                sheet_idx: 0,
                block_id: 1,
                row: 3,
                col: 1,
                input: "3".into(),
            }),
        ],
    );

    // value=3 < 10 → Bool(false)
    let v3 = shadow_value(&mut wb, 0, 3, 1, ShadowKind::Validation);
    assert!(
        matches!(v3, Value::Bool(false)),
        "new row should fail validation, got {:?}",
        v3
    );
}

// ---------------------------------------------------------------------------
// Phase 2 — UpsertFieldFormulas semantics
// ---------------------------------------------------------------------------

/// `validation_formulas: vec![]` means "preserve existing". Sending an
/// upsert that only changes value_formulas must not clobber the
/// already-installed validation shadows.
#[test]
fn test_upsert_empty_vec_preserves_existing_rules() {
    let mut wb = fresh_block_with_data(
        vec![None, Some("#PLACEHOLDER>=10".into())],
        vec![None, None],
    );

    // Sanity: row 0 currently fails.
    let before = shadow_value(&mut wb, 0, 0, 1, ShadowKind::Validation);
    assert!(matches!(before, Value::Bool(false)));

    // Upsert with empty vecs → don't touch any rule kind.
    ok(
        &mut wb,
        vec![EditPayload::UpsertFieldFormulas(UpsertFieldFormulas {
            sheet_idx: 0,
            block_id: 1,
            field_formulas: vec![],
            validation_formulas: vec![],
            editability_formulas: vec![],
        })],
    );

    let after = shadow_value(&mut wb, 0, 0, 1, ShadowKind::Validation);
    assert!(
        matches!(after, Value::Bool(false)),
        "validation should be preserved, got {:?}",
        after
    );
}

/// `validation_formulas: vec![Some(new_rule), ...]` replaces the
/// per-field templates, and the engine re-installs shadows on every
/// existing row with the new rule.
#[test]
fn test_upsert_replaces_rule_and_recomputes() {
    let mut wb = fresh_block_with_data(
        vec![None, Some("#PLACEHOLDER>=10".into())],
        vec![None, None],
    );

    // Before: row 0 (value=5) fails the >=10 rule.
    assert!(matches!(
        shadow_value(&mut wb, 0, 0, 1, ShadowKind::Validation),
        Value::Bool(false)
    ));

    // Loosen the rule to >=1, all rows should now pass.
    ok(
        &mut wb,
        vec![EditPayload::UpsertFieldFormulas(UpsertFieldFormulas {
            sheet_idx: 0,
            block_id: 1,
            field_formulas: vec![],
            validation_formulas: vec![None, Some("#PLACEHOLDER>=1".into())],
            editability_formulas: vec![],
        })],
    );

    for r in 0..3 {
        let v = shadow_value(&mut wb, 0, r, 1, ShadowKind::Validation);
        assert!(
            matches!(v, Value::Bool(true)),
            "row {} after loosen should pass, got {:?}",
            r,
            v
        );
    }
}

/// `validation_formulas: vec![None; field_count]` is the explicit clear
/// — every per-field rule is removed and the engine strips the formulas
/// off existing validation shadows AND purges the shadow's stale value.
/// Clearing a rule fully cancels the previous validation: the shadow reads
/// back `Empty` (no warning), not the last-computed boolean. We also confirm
/// the formula is truly gone by dirtying the underlying value and checking
/// the shadow does NOT recompute (a removed formula can't re-evaluate).
#[test]
fn test_upsert_all_none_clears_shadows() {
    let mut wb = fresh_block_with_data(
        vec![None, Some("#PLACEHOLDER>=10".into())],
        vec![None, None],
    );

    // Row 0 (value=5) currently fails validation → Bool(false).
    let before = shadow_value(&mut wb, 0, 0, 1, ShadowKind::Validation);
    assert!(matches!(before, Value::Bool(false)));

    // Clear all validation rules.
    ok(
        &mut wb,
        vec![EditPayload::UpsertFieldFormulas(UpsertFieldFormulas {
            sheet_idx: 0,
            block_id: 1,
            field_formulas: vec![],
            validation_formulas: vec![None, None],
            editability_formulas: vec![],
        })],
    );

    // The stale Bool(false) must be gone — clearing the rule cancels the
    // previous validation, so the shadow reads Empty (no warning), not the
    // last-computed value.
    let cleared = shadow_value(&mut wb, 0, 0, 1, ShadowKind::Validation);
    assert!(
        matches!(cleared, Value::Empty),
        "clearing the rule should purge the stale shadow value, got {:?}",
        cleared
    );

    // Bump row 0's value to 50 (which WOULD pass the old rule). If the
    // formula were still wired up, the shadow would re-evaluate to Bool(true).
    // Since it's removed, the shadow stays Empty — no active formula.
    ok(
        &mut wb,
        vec![EditPayload::BlockInput(BlockInput {
            sheet_idx: 0,
            block_id: 1,
            row: 0,
            col: 1,
            input: "50".into(),
        })],
    );

    let after = shadow_value(&mut wb, 0, 0, 1, ShadowKind::Validation);
    assert!(
        matches!(after, Value::Empty),
        "after clear the shadow must not recompute on data change, \
         got {:?} (would be Bool(true) if the formula were still active)",
        after
    );
}

// ---------------------------------------------------------------------------
// Phase 1 — validation refs unknown field → error
// ---------------------------------------------------------------------------

/// A validation_formula that references a `#FIELD("nonexistent")` must
/// be rejected at bind time with InvalidFormula — same rule as
/// field_formulas.
#[test]
fn test_validation_field_ref_unknown_field_errors() {
    let mut wb = Workbook::default();
    let result = wb.handle_action(logisheets::EditAction::Payloads(PayloadsAction {
        payloads: vec![
            EditPayload::CreateBlock(CreateBlock {
                sheet_idx: 0,
                id: 1,
                master_row: 0,
                master_col: 0,
                row_cnt: 1,
                col_cnt: 2,
                owner: None,
                modify_policy: None,
                permissions: None,
                description: None,
                analyzes: None,
                pivot: None,
            }),
            EditPayload::BindFormSchema(BindFormSchema {
                ref_name: "T".into(),
                sheet_idx: 0,
                block_id: 1,
                field_from: 0,
                key_idx: 0,
                fields: vec![
                    SchemaFieldSpec::new("key", "r0"),
                    SchemaFieldSpec::new("value", "r1")
                        .with_validation_formula(Some(r#"#FIELD("nope")>0"#.into())),
                ],
                row: true,
                header_idx: None,
                unique_together: None,
            }),
        ],
        undoable: true,
        init: false,
    }));
    assert!(
        !matches!(result.status, StatusCode::Ok(_)),
        "BindFormSchema referencing unknown field should fail, got status: {:?}",
        result.status
    );
}

/// A field rule is a template applied verbatim to every row, so a
/// coordinate inside it never shifts per row. When that coordinate lands
/// inside the block itself it is always a mistake — and used to be a
/// silent one: on the first row the coordinate IS the cell being defined,
/// so `=C1+#FIELD("amt")` became a self-loop that the cycle iterator
/// ground out to `amt * iter_limit` with no error anywhere.
#[test]
fn test_field_rule_coordinate_into_own_block_errors() {
    let mut wb = Workbook::default();
    let result = wb.handle_action(logisheets::EditAction::Payloads(PayloadsAction {
        payloads: vec![
            EditPayload::CreateBlock(CreateBlock {
                sheet_idx: 0,
                id: 1,
                master_row: 0,
                master_col: 0,
                row_cnt: 3,
                col_cnt: 3,
                owner: None,
                modify_policy: None,
                permissions: None,
                description: None,
                analyzes: None,
                pivot: None,
            }),
            EditPayload::BindFormSchema(BindFormSchema {
                ref_name: "T".into(),
                sheet_idx: 0,
                block_id: 1,
                field_from: 0,
                key_idx: 0,
                fields: vec![
                    SchemaFieldSpec::new("key", "r0"),
                    SchemaFieldSpec::new("amt", "r1"),
                    SchemaFieldSpec::new("cum", "r2")
                        .with_value_formula(Some(r#"=C1+#FIELD("amt")"#.into())),
                ],
                row: true,
                header_idx: None,
                unique_together: None,
            }),
        ],
        undoable: true,
        init: false,
    }));
    assert!(
        !matches!(result.status, StatusCode::Ok(_)),
        "a field rule with a coordinate into its own block should fail, got: {:?}",
        result.status
    );
}

/// The flip side: a coordinate pointing OUTSIDE the block is legitimate
/// and must keep working. A global assumption cell really is the same
/// cell for every row, which is exactly what a template wants.
#[test]
fn test_field_rule_coordinate_outside_block_is_fine() {
    let mut wb = Workbook::default();
    let result = wb.handle_action(logisheets::EditAction::Payloads(PayloadsAction {
        payloads: vec![
            // A tax rate parked well clear of the block.
            EditPayload::CellInput(CellInput {
                sheet_idx: 0,
                row: 20,
                col: 0,
                content: "0.25".into(),
            }),
            EditPayload::CreateBlock(CreateBlock {
                sheet_idx: 0,
                id: 1,
                master_row: 0,
                master_col: 0,
                row_cnt: 2,
                col_cnt: 3,
                owner: None,
                modify_policy: None,
                permissions: None,
                description: None,
                analyzes: None,
                pivot: None,
            }),
            EditPayload::BindFormSchema(BindFormSchema {
                ref_name: "T".into(),
                sheet_idx: 0,
                block_id: 1,
                field_from: 0,
                key_idx: 0,
                fields: vec![
                    SchemaFieldSpec::new("key", "r0"),
                    SchemaFieldSpec::new("amt", "r1"),
                    SchemaFieldSpec::new("net", "r2")
                        .with_value_formula(Some(r#"=#FIELD("amt")*(1-$A$21)"#.into())),
                ],
                row: true,
                header_idx: None,
                unique_together: None,
            }),
            EditPayload::BlockInput(BlockInput {
                sheet_idx: 0,
                block_id: 1,
                row: 0,
                col: 1,
                input: "100".into(),
            }),
        ],
        undoable: true,
        init: false,
    }));
    assert!(
        matches!(result.status, StatusCode::Ok(_)),
        "a field rule referencing a cell outside the block must be accepted, got: {:?}",
        result.status
    );
    let net = wb.get_sheet_by_idx(0).unwrap().get_value(0, 2).unwrap();
    assert!(
        matches!(net, Value::Number(n) if (n - 75.0).abs() < 1e-9),
        "outside-block coordinate should evaluate to 100*(1-0.25)=75, got {:?}",
        net
    );
}

/// Adopting a table that already holds formulas must leave it computing.
///
/// `ConvertBlock` re-homes cell CONTENT from normal-cell ids to block-cell ids,
/// but a formula is keyed by `CellId` in the formula manager — so the formulas
/// used to stay registered against normal cells nothing pointed at any more.
/// The converted cells kept their last computed value and stopped recomputing:
/// adopting a live model quietly froze it into numbers, while the tool reported
/// success and the values all looked right.
///
/// The earlier test for this path used a table of plain values, which is why it
/// never caught it.
#[test]
fn test_convert_block_keeps_the_formulas_live() {
    let mut wb = Workbook::default();
    // A rate in B1, and two rows that multiply by it: C2 = A2*$B$1, C3 = A3*$B$1
    let result = wb.handle_action(logisheets::EditAction::Payloads(PayloadsAction {
        payloads: vec![
            EditPayload::CellInput(CellInput {
                sheet_idx: 0,
                row: 0,
                col: 1,
                content: "2".into(),
            }),
            EditPayload::CellInput(CellInput {
                sheet_idx: 0,
                row: 1,
                col: 0,
                content: "10".into(),
            }),
            EditPayload::CellInput(CellInput {
                sheet_idx: 0,
                row: 1,
                col: 2,
                content: "=A2*$B$1".into(),
            }),
            EditPayload::CellInput(CellInput {
                sheet_idx: 0,
                row: 2,
                col: 0,
                content: "20".into(),
            }),
            EditPayload::CellInput(CellInput {
                sheet_idx: 0,
                row: 2,
                col: 2,
                content: "=A3*$B$1".into(),
            }),
        ],
        undoable: true,
        init: false,
    }));
    assert!(matches!(result.status, StatusCode::Ok(_)));
    let value = |wb: &mut Workbook, row: usize, col: usize| -> f64 {
        match wb.get_sheet_by_idx(0).unwrap().get_value(row, col).unwrap() {
            Value::Number(f) => f,
            other => panic!("expected a number at ({row},{col}), got {:?}", other),
        }
    };
    assert_eq!(value(&mut wb, 1, 2), 20.0);
    assert_eq!(value(&mut wb, 2, 2), 40.0);

    // Adopt rows 2..3, columns A..C as a block.
    let result = wb.handle_action(logisheets::EditAction::Payloads(PayloadsAction {
        payloads: vec![EditPayload::ConvertBlock(ConvertBlock {
            sheet_idx: 0,
            id: 7,
            master_row: 1,
            master_col: 0,
            row_cnt: 2,
            col_cnt: 3,
        })],
        undoable: true,
        init: false,
    }));
    assert!(
        matches!(result.status, StatusCode::Ok(_)),
        "convert should succeed, got {:?}",
        result.status
    );
    assert_eq!(value(&mut wb, 1, 2), 20.0, "values survive the conversion");

    // The point: change the rate the adopted formulas read, outside the block.
    let result = wb.handle_action(logisheets::EditAction::Payloads(PayloadsAction {
        payloads: vec![EditPayload::CellInput(CellInput {
            sheet_idx: 0,
            row: 0,
            col: 1,
            content: "3".into(),
        })],
        undoable: true,
        init: false,
    }));
    assert!(matches!(result.status, StatusCode::Ok(_)));
    assert_eq!(
        value(&mut wb, 1, 2),
        30.0,
        "an adopted formula must still recompute; 10*3"
    );
    assert_eq!(value(&mut wb, 2, 2), 60.0, "and so must the row below it");
}

/// Every rule SHAPE must survive a save and a reload — template and effect.
///
/// One field formula is already known to round-trip
/// (`test_field_ref_by_key_survives_save_and_reload`), and that is how the
/// xmlserde escaping bug was caught: a template is stored as an XML attribute
/// full of quotes, and when the writer stopped escaping them, every block field
/// rule in every file died at once. Validation and editability templates take
/// the same path and had no save coverage at all, so the same bug could land
/// again in two of the three slots and every test here would still pass.
///
/// The table is the point. It is not one rule but each shape the substituter
/// can produce, and — deliberately — the characters XML has to escape: `<` and
/// `>` from a comparison, `&` from a concatenation, `"` from a quoted key. A
/// rule is checked live, then the workbook is saved, reopened, the template read
/// back verbatim, and the shadows re-read on the far side. Adding a shape is one
/// line.
#[test]
fn every_rule_shape_survives_save_and_reload() {
    // (rule, expected per row for values 5 / 10 / 15 keyed k0 / k1 / k2)
    let cases: &[(&str, [bool; 3])] = &[
        ("#PLACEHOLDER>=10", [false, true, true]),
        // `<` and `>` in one operator.
        ("#PLACEHOLDER<>15", [true, true, false]),
        // A bare `<`, which is the character an unescaped attribute breaks on.
        ("#PLACEHOLDER<12", [true, true, false]),
        // Quotes around a literal.
        (r#"#KEY="k2""#, [false, false, true]),
        (r#"#FIELD("key")="k1""#, [false, true, false]),
        // A keyed reach into another row: the same answer on every row.
        (r#"#FIELD("value","k2")>14"#, [true, true, true]),
        // Nested, with both a comparison and a quoted key inside a call.
        (r#"AND(#PLACEHOLDER>=10,#KEY<>"k2")"#, [false, true, false]),
        // `&` — string concatenation, and the third character XML escapes.
        (r#"#KEY&"!"="k1!""#, [false, true, false]),
    ];

    let mut failures = Vec::<String>::new();
    for (rule, want) in cases {
        for kind in [ShadowKind::Validation, ShadowKind::UserEditable] {
            let (validations, editabilities) = match kind {
                ShadowKind::Validation => (vec![None, Some(rule.to_string())], vec![None, None]),
                _ => (vec![None, None], vec![None, Some(rule.to_string())]),
            };
            let mut wb = fresh_block_with_data(validations, editabilities);

            for (row, want_row) in want.iter().enumerate() {
                let got = shadow_value(&mut wb, 0, row, 1, kind);
                if !matches!(got, Value::Bool(b) if b == *want_row) {
                    failures.push(format!(
                        "{rule:?} as {kind:?}: row {row} was {got:?} before saving, wanted {want_row}"
                    ));
                }
            }

            let mut bytes = match wb.save() {
                Ok(b) => b,
                Err(e) => {
                    failures.push(format!("{rule:?} as {kind:?}: save failed: {e:?}"));
                    continue;
                }
            };
            let mut reopened = match Workbook::from_file(&mut bytes, "reload".to_string()) {
                Ok(wb) => wb,
                Err(e) => {
                    failures.push(format!("{rule:?} as {kind:?}: reopen failed: {e:?}"));
                    continue;
                }
            };

            // The template itself, verbatim. An escaping bug shows up here
            // before it shows up in a value.
            let stored = reopened
                .get_all_blocks(Some(0), None)
                .ok()
                .and_then(|bs| bs.into_iter().find_map(|b| b.schema))
                .and_then(|s| {
                    s.fields
                        .into_iter()
                        .find(|f| f.field == "value")
                        .map(|f| match kind {
                            ShadowKind::Validation => f.validation_formula,
                            _ => f.editability_formula,
                        })
                })
                .flatten();
            if stored.as_deref() != Some(*rule) {
                failures.push(format!("{rule:?} as {kind:?}: came back as {stored:?}"));
                continue;
            }

            for (row, want_row) in want.iter().enumerate() {
                let got = shadow_value(&mut reopened, 0, row, 1, kind);
                if !matches!(got, Value::Bool(b) if b == *want_row) {
                    failures.push(format!(
                        "{rule:?} as {kind:?}: row {row} came back {got:?}, wanted {want_row}"
                    ));
                }
            }
        }
    }

    assert!(
        failures.is_empty(),
        "{} rule shapes broke:\n  {}",
        failures.len(),
        failures.join("\n  ")
    );
}

/// A whole-column BLOCKREFSB reads every row, in row order, by the key cell
/// it already enumerated.
///
/// It used to resolve each row by looking its key text up again, which
/// re-enumerated every key per row — with the text-id reverse lookup that was
/// then a linear scan, a 400-row `unique` field took a minute per keystroke.
/// This pins the result of the rewritten path: same values, same order.
#[test]
fn blockrefs_column_reads_each_row_in_order() {
    let mut wb = fresh_block_with_data(vec![None, None], vec![None, None]);
    // Rows are k0=5, k1=10, k2=15.
    ok(
        &mut wb,
        vec![
            EditPayload::CellInput(CellInput {
                sheet_idx: 0,
                row: 10,
                col: 5,
                content: "=SUM(BLOCKREFSB(0,1,\"*\",\"value\"))".into(),
            }),
            EditPayload::CellInput(CellInput {
                sheet_idx: 0,
                row: 11,
                col: 5,
                content: "=INDEX(BLOCKREFSB(0,1,\"*\",\"value\"),3)".into(),
            }),
            EditPayload::CellInput(CellInput {
                sheet_idx: 0,
                row: 12,
                col: 5,
                content: "=COUNTIF(BLOCKREFSB(0,1,\"*\",\"key\"),\"k*\")".into(),
            }),
        ],
    );
    let ws = wb.get_sheet_by_idx(0).unwrap();
    let num = |r: usize| match ws.get_value(r, 5).unwrap() {
        Value::Number(n) => n,
        other => panic!("row {r}: expected a number, got {other:?}"),
    };
    assert_eq!(num(10), 30.0);
    assert_eq!(num(11), 15.0, "third row of the column is the third record");
    assert_eq!(num(12), 3.0);
}

/// A BLOCKREFS column cached within one calculation pass must not outlive a
/// write into its block during that same pass.
///
/// The engine caches each `BLOCKREFS(…)` result for the length of a pass (n
/// per-row rules over one column used to rebuild it n times). In topological
/// order every reader runs after the block cells it reads, so the cache only
/// goes stale inside a CYCLE, where the same cells are rewritten iteration
/// after iteration. Here a computed field reads an outside cell that reads the
/// field's own column: each iteration adds one until it reaches 10. A cache
/// that kept the first iteration's column would stop the climb at 1.
#[test]
fn cached_blockrefs_column_is_dropped_when_a_cycle_rewrites_the_block() {
    let mut wb = Workbook::default();
    let input = |row: usize, col: usize, v: &str| {
        EditPayload::BlockInput(BlockInput {
            sheet_idx: 0,
            block_id: 1,
            row,
            col,
            input: v.into(),
        })
    };
    ok(
        &mut wb,
        vec![
            EditPayload::CreateBlock(CreateBlock {
                sheet_idx: 0,
                id: 1,
                master_row: 0,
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
            input(0, 0, "a"),
            input(1, 0, "b"),
            EditPayload::BindFormSchema(BindFormSchema {
                sheet_idx: 0,
                block_id: 1,
                ref_name: "T".into(),
                field_from: 0,
                key_idx: 0,
                fields: vec![
                    SchemaFieldSpec::new("key", "r0"),
                    SchemaFieldSpec::new("acc", "r1")
                        .with_value_formula(Some("=IF($F$11<10,$F$11+1,$F$11)".into())),
                ],
                row: true,
                header_idx: None,
                unique_together: None,
            }),
            EditPayload::CellInput(CellInput {
                sheet_idx: 0,
                row: 10,
                col: 5,
                content: "=MAX(BLOCKREFSB(0,1,\"*\",\"acc\"))".into(),
            }),
        ],
    );
    let top = wb.get_sheet_by_idx(0).unwrap().get_value(10, 5).unwrap();
    assert!(
        matches!(top, Value::Number(n) if (n - 10.0).abs() < 1e-9),
        "the cycle climbs to 10; got {top:?}"
    );
}
