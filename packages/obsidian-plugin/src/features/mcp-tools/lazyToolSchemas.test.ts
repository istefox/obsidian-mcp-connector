import { describe, expect, test } from "bun:test";
import { readdirSync } from "fs";
import { join } from "path";
import { isLazyToolSchema } from "$/shared/lazyToolSchema";

/**
 * Every tool module's request schema is a lazy handle (#629), and the
 * handle's `name` is what the registry routes on while the wire entry is
 * read off the compiled schema. The two are written separately in each
 * tool file, so this walks every module and holds them equal.
 */
const toolsDir = join(import.meta.dir, "tools");
const modules = readdirSync(toolsDir).filter(
  (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
);

type Handle = {
  name: string;
  schema: () => {
    get: (key: string) => { toJsonSchema: () => { const?: unknown } };
  };
};

async function handlesIn(file: string): Promise<[string, Handle][]> {
  const mod = (await import(join(toolsDir, file))) as Record<string, unknown>;
  return Object.entries(mod).filter(([, v]) => isLazyToolSchema(v)) as [
    string,
    Handle,
  ][];
}

describe("lazy tool schemas (#629)", () => {
  test("each handle's name is the compiled schema's name literal", async () => {
    let count = 0;
    for (const file of modules) {
      for (const [exportName, handle] of await handlesIn(file)) {
        count++;
        const literal = handle.schema().get("name").toJsonSchema().const;
        expect(`${file}:${exportName}:${handle.name}`).toBe(
          `${file}:${exportName}:${String(literal)}`,
        );
      }
    }
    expect(count).toBeGreaterThanOrEqual(60);
  });

  test("no tool module exports a request schema that is compiled at load", async () => {
    // A `*Schema` export that is not a handle is a module-scope `type()`
    // again. Output schemas are internal contracts, not request schemas.
    for (const file of modules) {
      const mod = (await import(join(toolsDir, file))) as Record<
        string,
        unknown
      >;
      for (const [exportName, value] of Object.entries(mod)) {
        if (!exportName.endsWith("Schema")) continue;
        if (exportName.endsWith("OutputSchema")) continue;
        expect(`${file}:${exportName}:${isLazyToolSchema(value)}`).toBe(
          `${file}:${exportName}:true`,
        );
      }
    }
  });
});
