// npm run registry:check   -> load and check every registry entry
// npm run registry:schemas -> write JSON Schema copies of the zod schemas to registry/schemas/
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { loadRegistry, RegistryError, effectiveTier } from "./load.js";
import { AgentSchema, OwnerSchema, ProductSchema, RuleSchema } from "./schemas.js";

const root = resolve(import.meta.dirname, "../..");
const cmd = process.argv[2];

if (cmd === "schemas") {
  const dir = join(root, "registry", "schemas");
  mkdirSync(dir, { recursive: true });
  const all = { owner: OwnerSchema, product: ProductSchema, agent: AgentSchema, rule: RuleSchema };
  for (const [name, schema] of Object.entries(all)) {
    writeFileSync(join(dir, `${name}.schema.json`), JSON.stringify(z.toJSONSchema(schema, { unrepresentable: "any", io: "input" }), null, 2) + "\n");
    console.log(`wrote registry/schemas/${name}.schema.json`);
  }
} else if (cmd === "check") {
  try {
    const reg = loadRegistry(root);
    console.log(`owners:   ${[...reg.owners.keys()].join(", ")}`);
    console.log(`products: ${[...reg.products.values()].map(p => `${p.id} (${p.status}, ${p.claims.length} claims)`).join(", ")}`);
    console.log(`agents:   ${[...reg.agents.keys()].join(", ")}`);
    console.log(`rules:    ${reg.rules.length} active of ${reg.allRules.length}`);
    console.log("\npolicy tiers (effective):");
    for (const a of reg.agents.values())
      console.log(`  ${a.id.padEnd(15)} ${a.tools.map(t => `${t.name}=${effectiveTier(reg, a.id, t.name)}`).join("  ")}`);
    console.log("\nregistry OK");
  } catch (e) {
    if (e instanceof RegistryError) { console.error(e.message); process.exit(1); }
    throw e;
  }
} else {
  console.error("usage: cli.ts check|schemas");
  process.exit(2);
}
