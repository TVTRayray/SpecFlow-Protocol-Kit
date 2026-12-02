import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { join } from "node:path";
import { type Change, PHASE_TRANSITIONS, SPEC_TRANSITIONS, describeChange, holdSpec, migrateChange, moveSpec, promoteReadySpecs, setPhase } from "./state.js";

// Rows of the first table after `heading`: `| \`from\` | \`to\`, \`to\` | ... |`, with — for none.
async function documentedTransitions(heading: string): Promise<Record<string, string[]>> {
  const doc = await readFile(join(process.cwd(), "01-methodology", "state-machine.md"), "utf8");
  const section = doc.slice(doc.indexOf(`\n${heading}\n`));
  const table: Record<string, string[]> = {};
  for (const line of section.split("\n").slice(2)) {
    if (line.startsWith("## ")) break;
    const cells = line.split("|").map((cell) => cell.trim());
    const from = cells[1]?.match(/^`(\w+)`$/)?.[1];
    if (!from || !cells[2]) continue;
    table[from] = [...cells[2].matchAll(/`(\w+)`/g)].map((match) => match[1]!);
  }
  return table;
}

test("the documented transition tables match the runtime", async () => {
  assert.deepEqual(await documentedTransitions("## Change phase"), PHASE_TRANSITIONS);
  assert.deepEqual(await documentedTransitions("## Spec 状态"), SPEC_TRANSITIONS);
});

function change(specs: Array<[string, Change["specs"][number]["state"], string[]?]>, phase: Change["phase"] = "executing"): Change {
  return {
    change_id: "c", phase, created_at: "", updated_at: "", leases: [], history: [],
    specs: specs.map(([id, state, depends_on = []]) => ({ id, title: id, state, depends_on, qa_attempts: 0 })),
  };
}

test("illegal transitions are refused", () => {
  const subject = change([["a", "qa_passed"]]);
  assert.throws(() => moveSpec(subject.specs[0]!, "implementing"), /Illegal spec transition qa_passed -> implementing for a/);
  assert.throws(() => setPhase(change([], "planning"), "executing"), /Illegal phase transition planning -> executing/);
  assert.throws(() => setPhase(change([], "archived"), "executing"), /Illegal phase transition archived -> executing/);
});

test("a plan awaiting approval can return to planning but not be cancelled", () => {
  const subject = change([], "awaiting_plan_approval");
  assert.throws(() => setPhase(subject, "cancelled"), /Illegal phase transition awaiting_plan_approval -> cancelled/);
  setPhase(subject, "planning");
  assert.equal(subject.phase, "planning");
});

test("holds belong to their spec and record where to resume", () => {
  const subject = change([["a", "reviewing"], ["b", "implementing"]]);
  holdSpec(subject, subject.specs[0]!, "decision_required", "reviewing", "security_risk");
  moveSpec(subject.specs[1]!, "reviewing");
  assert.equal(describeChange(subject), "executing [a:decision_required]");
  assert.equal(subject.specs[0]?.resume_state, "reviewing");
  moveSpec(subject.specs[0]!, "repairing");
  assert.equal(subject.specs[0]?.resume_state, undefined);
  assert.equal(subject.history.at(-1)?.detail, "a: security_risk");
});

test("sequential promotion waits while any spec is in flight, including a held one", () => {
  const subject = change([["a", "decision_required"], ["b", "todo"], ["c", "todo", ["a"]]]);
  promoteReadySpecs(subject, true);
  assert.deepEqual(subject.specs.map((spec) => spec.state), ["decision_required", "todo", "todo"]);
  promoteReadySpecs(subject, false);
  assert.deepEqual(subject.specs.map((spec) => spec.state), ["decision_required", "ready", "todo"]);
});

test("legacy change states migrate to a phase, and legacy decisions to a change-level hold", () => {
  const legacy = (state: string, extra: Record<string, unknown> = {}) => migrateChange({
    change_id: "old", state, created_at: "", updated_at: "", leases: [{ id: "l", task_id: "t", role: "implementer", expires_at: "", previous_change_state: "ready" }],
    history: [{ at: "", event: "decision_required", detail: "a:security_risk" }], specs: [{ id: "a", title: "a", state: "reviewing", depends_on: [], qa_attempts: 0 }], ...extra,
  } as never);
  for (const [state, phase] of [["draft", "planning"], ["ready", "executing"], ["implementing", "executing"], ["reviewing", "executing"], ["repairing", "executing"], ["awaiting_archive_approval", "awaiting_archive_approval"]]) {
    const migrated = legacy(state!) as Change & { state?: string };
    assert.deepEqual([migrated.phase, migrated.hold, migrated.state], [phase, undefined, undefined]);
    assert.equal((migrated.leases[0] as { previous_change_state?: string }).previous_change_state, undefined);
  }
  const held = legacy("decision_required", { resume_state: "reviewing" }) as Change & { resume_state?: string };
  assert.deepEqual([held.phase, held.hold, held.resume_state], ["executing", { kind: "decision_required", reason: "a:security_risk" }, undefined]);
  assert.equal(legacy("blocked", { resume_state: "planning" }).phase, "planning");
  const current = change([["a", "todo"]], "planning");
  assert.equal(migrateChange(current as never), current);
});
