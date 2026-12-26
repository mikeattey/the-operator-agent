import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { effectiveTier, loadRegistry, RegistryError } from "./load.js";

const real = resolve(import.meta.dirname, "../..");

/** Copy the real registry to a temp folder, apply an edit, and return the load result or its problems. */
function copyWith(edit: (root: string) => void): string {
  const root = mkdtempSync(join(tmpdir(), "reg-"));
  for (const d of ["registry", "prompts", "skills"]) cpSync(join(real, d), join(root, d), { recursive: true });
  // evidence paths are relative to the operator folder; point the copy at the real Week 2 repo
  const repos = join(root, "registry/repos.yaml");
  writeFileSync(repos, readFileSync(repos, "utf8").replace("../../Week2/harness", resolve(real, "../../Week2/harness")));
  edit(root);
  return root;
}
function loadWith(edit: (root: string) => void): string[] {
  const root = copyWith(edit);
  try { loadRegistry(root); return []; } catch (e) { if (e instanceof RegistryError) return e.problems; throw e; }
}
const sub = (root: string, file: string, from: string | RegExp, to: string) => {
  const p = join(root, file);
  const before = readFileSync(p, "utf8");
  const after = before.replace(from, to);
  assert.notEqual(after, before, `edit did not apply to ${file}`);
  writeFileSync(p, after);
};

test("the real registry loads", () => {
  const reg = loadRegistry(real);
  assert.equal(reg.agents.size, 5);
  assert.ok(!reg.agents.has("base") && !reg.agents.has("prospect-facing"), "abstract bases are not runnable");
  assert.ok(reg.rules.length >= 10);
});

test("inherited fields reach instances; exclusions are a union", () => {
  const reg = loadRegistry(real);
  const outreach = reg.agents.get("outreach")!;
  assert.equal(outreach.model.name, "anthropic/claude-haiku-5.5");
  assert.ok(outreach.tools.some(t => t.name === "contact_opted_out" && t.tier === "never"));
  assert.ok(outreach.context.excluded.includes("secrets and credentials"));
  assert.ok(outreach.context.excluded.includes("other prospects' files"));
});

test("a tool the agent does not hold is never allowed", () => {
  const reg = loadRegistry(real);
  assert.equal(effectiveTier(reg, "research", "send_message"), "never");
  assert.equal(effectiveTier(reg, "nobody", "read_memory"), "never");
});

test("an override cannot loosen a base tier", () => {
  const problems = loadWith(r => sub(r, "registry/agents/outreach.yaml", "evals: [", "tools:\n  - { name: send_message, tier: act }\nevals: ["));
  assert.ok(problems.some(p => /send_message loosens its base tier await_owner/.test(p)), problems.join("\n"));
});

test("a tier below the catalog floor is refused", () => {
  const problems = loadWith(r => sub(r, "registry/agents/pilot-delivery.yaml", "{ name: submit_order, tier: await_owner }", "{ name: submit_order, tier: act }"));
  assert.ok(problems.some(p => /submit_order tier act is below its floor await_owner/.test(p)), problems.join("\n"));
});

test("a claim whose evidence file does not exist is refused", () => {
  const problems = loadWith(r => sub(r, "registry/products/delivery-harness.yaml", "path: src/handlers.ts", "path: src/no-such-file.ts"));
  assert.ok(problems.some(p => /evidence week2-harness:src\/no-such-file.ts not found/.test(p)), problems.join("\n"));
});

test("a claim with no evidence is refused by the schema", () => {
  const problems = loadWith(r => sub(r, "registry/products/delivery-harness.yaml", /evidence:\n {6}- \{ repo: week2-harness, path: CLAIMS.md, claim_ref: C1 \}\n {6}- \{ repo: week2-harness, path: src\/handlers.ts \}/, "evidence: []"));
  assert.ok(problems.some(p => /a claim with no evidence cannot exist/.test(p)), problems.join("\n"));
});

test("a live product needs an approved offer", () => {
  const problems = loadWith(r => sub(r, "registry/products/delivery-harness.yaml", "status: draft", "status: live"));
  assert.ok(problems.some(p => /live product needs an owner-approved offer/.test(p)), problems.join("\n"));
});

test("an objection citing an unknown claim is refused", () => {
  const problems = loadWith(r => sub(r, "registry/products/delivery-harness.yaml", "claim_ids: [exactly-once]", "claim_ids: [made-up]"));
  assert.ok(problems.some(p => /cites unknown claim made-up/.test(p)), problems.join("\n"));
});

test("context sources over the agent's budget are refused", () => {
  const problems = loadWith(r => sub(r, "registry/agents/outreach.yaml", "total_budget_tokens: 7300", "total_budget_tokens: 1000"));
  assert.ok(problems.some(p => /over its budget 1000/.test(p)), problems.join("\n"));
});

test("an unknown tool and an unknown field are refused", () => {
  const problems = loadWith(r => {
    sub(r, "registry/agents/research.yaml", "{ name: search_market, tier: act }", "{ name: wire_money, tier: act }");
    sub(r, "registry/agents/lead.yaml", "extends: base\n", "extends: base\nsecret_mode: true\n");
  });
  assert.ok(problems.some(p => /unknown tool wire_money/.test(p)), problems.join("\n"));
  assert.ok(problems.some(p => /lead.yaml/.test(p)), problems.join("\n"));
});

test("a new product is a new entry, not new code", () => {
  const problems = loadWith(r => {
    const src = readFileSync(join(r, "registry/products/spec-review.yaml"), "utf8");
    writeFileSync(join(r, "registry/products/test-audit.yaml"), src.replace("id: spec-review", "id: test-audit").replace("name: Spec review", "name: Test audit"));
  });
  assert.deepEqual(problems, []);
});

test("a rule can only tighten a tier, and a replaced rule stops applying", () => {
  // R14 sets book_call to act_notify for conversation; a new stricter rule replaces it.
  const root = copyWith(r => sub(r, "registry/rules.yaml",
    "    enforcement: { kind: tier, tool: book_call, tier: act_notify }",
    "    replaced_by: R16\n    enforcement: { kind: tier, tool: book_call, tier: act_notify }\n" +
    "  - id: R16\n    version: 1\n    text: Calls wait for the owner.\n    owner: owner-dev\n    scope: { kind: business }\n" +
    "    effective_from: 2026-12-23\n    enforcement: { kind: tier, tool: book_call, tier: await_owner }"));
  const reg = loadRegistry(root);
  assert.equal(effectiveTier(reg, "conversation", "book_call"), "await_owner");
  assert.ok(!reg.rules.some(r => r.id === "R14"), "replaced rule is not active");
});
