# Harness evolution workflow

Use when the owner states a durable architecture, process, convention, or
tooling decision, asks for a retro, or corrects agent behavior. The rules for
capturing a decision are in the `harness-evolution` skill; this workflow is the
dispatcher's phase plan.

## Roles

| Phase | Owner | Notes |
| --- | --- | --- |
| Discover | dispatcher | `scripts/opencode-sessions --hours 24` (or `--id <session>`); read flagged sessions. |
| Triage | dispatcher | Separate harness gaps from one-off task mistakes. |
| Capture | feature-implementer | Write the rule in its canonical home and add or extend a test. |
| Verify | feature-implementer / repo-inspector | Run the relevant harness tests and validate config. |
| Record | dispatcher | Session ledger summary and report. |

## Phases

1. **Discover.** Load `harness-evolution`. If no specific correction is named,
   run `scripts/opencode-sessions --hours 24` and review `error`, `blocked`,
   `correction`, and missing-ledger flags.
2. **Triage.** Name the claimed outcome, the missed outcome, and the evidence
   that would have distinguished them. Keep one-off preferences scoped to the
   task.
3. **Choose the canonical home.** Prefer updating an existing artifact:
   `AGENTS.md` for a short always-relevant rule, a skill for a reusable
   procedure, an agent for a role/permission boundary, a command for a repeated
   prompt, `config/opencode/workflows/` for a multi-phase process, `docs/` for
   reference contracts, `opencode.json` for config. One rule has one home; link
   instead of restating.
4. **Write and test.** Capture the rule with scope, imperative language, and
   verification. Reproduce behavioral misses with an isolated test when
   feasible; add or extend a regression test.
5. **Validate.** Check frontmatter, permission shapes, relative paths, and that
   no secret was added. Run the relevant harness tests and
   `scripts/config-sync validate --source config/opencode` (Workbench fallback;
   publish runs on the agent host after merge). Warm config changes need a
   session restart to load.
6. **Record and report.** Write the session ledger summary, state the canonical
   home and verification, and leave a concrete next step if blocked.

## Gates and stop conditions

- Do not capture a proposal the owner is still weighing; ask one short question first.
- Do not create a new skill or workflow for a one-off preference.
- Never copy the same rule into multiple homes; update the existing canonical one.
- Never add a permission or tool without validating the config and agent shapes.

## Related

- Skill: `harness-evolution` (`../skills/harness-evolution/SKILL.md`)
- Command: `/harness-retro` (`../commands/harness-retro.md`)
- Procedure: [harness evolution workflow](../docs/harness/harness-evolution.md)
- Related: [feature-delivery](feature-delivery.md)
