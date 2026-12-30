# Graph data-model change workflow

Use when a change adds or modifies a durable Graph label, property,
relationship, constraint, or index. The conventions are the
[Graph ingestion conventions](../docs/integration/graph-ingestion-conventions.md);
modeling is updated in the same task, not deferred.

## Roles

| Phase | Owner | Notes |
| --- | --- | --- |
| Scope | dispatcher | Identify the label/property/relationship/constraint/index change and the owning app. |
| Implement | feature-implementer | App code, saved Graph data model(s), and ingestion registry together. |
| Verify | feature-implementer / dispatcher | Tests plus `scripts/graph-model-drift`; record the result. |
| Report | dispatcher | Session ledger summary and any follow-up. |

## Phases

1. **Scope.** Name the durable change and its owning app. Follow
   [Graph ingestion conventions](../docs/integration/graph-ingestion-conventions.md):
   app-prefixed singular labels, UPPER_SNAKE relationships, camelCase properties,
   UUID `id`, additive schema changes, and required constraints/indexes.
2. **Update in the same task.** Change the app code, update the saved Graph data
   model(s) (`forge_models_create` for a new model, `forge_models_save` for an
   existing model — writes require the opt-in `write:models` token scope, and
   the dispatcher is read-only so delegate the write to `feature-implementer`),
   and update the ingestion registry in
   `docs/integration/graph-ingestion-conventions.md`. Do not defer modeling to a
   cleanup task.
3. **Verify.** Run the app's focused tests and the release gate, then run
   `scripts/graph-model-drift` and confirm it reports no drift (or explain and
   resolve any reported drift). Graph writes follow the ingestion protocol
   (`upsert`/`sync`/`dryRun`, `IngestionRun` provenance, soft delete).
4. **Report.** State the labels/properties/relationships/constraints/indexes
   changed, the saved model(s) and registry updated, the drift-check result, and
   any unverified environment.

## Gates and stop conditions

- No durable label/property/relationship/constraint/index change without the
  saved model and registry update in the same task.
- Saved model create/save requires the opt-in `write:models` scope; if the token
  lacks it, report the blocker instead of bypassing the gate.
- Do not write another app's labels or use generic labels.
- Schema changes are additive; a rename is a new property/label with dual-write
  and migration, not an in-place rename.
- If `scripts/graph-model-drift` reports drift, resolve it before calling the
  task done; do not pass `--allow-drift` to hide it.

## Related

- Contract: [Graph ingestion conventions](../docs/integration/graph-ingestion-conventions.md)
- Workflows: [feature-delivery](feature-delivery.md)
- Skill: `feature-dispatch`
