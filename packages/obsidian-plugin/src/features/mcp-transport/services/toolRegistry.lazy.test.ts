import { describe, expect, test } from "bun:test";
import { type } from "arktype";
import { lazyToolSchema } from "$/shared/lazyToolSchema";
import { ToolRegistryClass } from "./toolRegistry";

const fakeContext = { server: {} as never };

/** A lazy tool whose builder counts how often it ran. */
function countingTool(name: string) {
  let builds = 0;
  const handle = lazyToolSchema(name, () => {
    builds++;
    return type({
      name: `"${name}"` as `"${string}"`,
      arguments: { "flag?": "boolean" },
    }).describe(`${name} tool`);
  });
  return { handle, builds: () => builds };
}

const ok = () => ({ content: [{ type: "text" as const, text: "ok" }] });

describe("ToolRegistry with lazy schemas (#629)", () => {
  test("registering and every name-keyed setter leave the schema unbuilt", () => {
    const registry = new ToolRegistryClass();
    const alpha = countingTool("alpha");
    const beta = countingTool("beta");
    registry.register(alpha.handle, ok);
    registry.register(beta.handle, ok);

    registry.setAnnotations({ alpha: { readOnlyHint: true } });
    registry.setTitles({ alpha: "Alpha" });
    registry.setMeta({ beta: { ui: "x" } });
    registry.setOutputSchemas({ beta: { type: "object" } });
    registry.setUserDisabled("beta", true);
    registry.setUserDisabled("beta", false);
    registry.setAdaptiveDisabled("alpha", true);
    registry.enableByName("alpha");
    registry.disableByName("beta");
    registry.enable(beta.handle);
    registry.disable(alpha.handle);
    registry.enable(alpha.handle);
    registry.isInactive("alpha");

    expect(alpha.builds()).toBe(0);
    expect(beta.builds()).toBe(0);
  });

  test("the first list builds each schema once, later lists reuse it", () => {
    const registry = new ToolRegistryClass();
    const alpha = countingTool("alpha");
    registry.register(alpha.handle, ok);

    const first = registry.list().tools;
    expect(first.map((t) => t.name)).toEqual(["alpha"]);
    expect(first[0].description).toBe("alpha tool");
    registry.setAnnotations({ alpha: { readOnlyHint: true } });
    registry.list();
    registry.listAll();
    expect(alpha.builds()).toBe(1);
  });

  test("a call builds the schema and validates against it", async () => {
    const registry = new ToolRegistryClass();
    const alpha = countingTool("alpha");
    registry.register(alpha.handle, ok);

    const good = await registry.dispatch(
      { name: "alpha", arguments: { flag: "true" } } as never,
      fakeContext,
    );
    expect(good).toEqual(ok());
    const bad = await registry.dispatch(
      { name: "alpha", arguments: { flag: 3 } } as never,
      fakeContext,
    );
    expect((bad as { isError?: boolean }).isError).toBe(true);
    expect(alpha.builds()).toBe(1);
  });

  test("a disabled lazy tool is hidden and refused without being built", async () => {
    const registry = new ToolRegistryClass();
    const alpha = countingTool("alpha");
    const beta = countingTool("beta");
    registry.register(alpha.handle, ok);
    registry.register(beta.handle, ok);
    registry.setUserDisabled("beta", true);

    const result = await registry.dispatch(
      { name: "beta", arguments: {} } as never,
      fakeContext,
    );
    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(beta.builds()).toBe(0);
    expect(registry.list().tools.map((t) => t.name)).toEqual(["alpha"]);
  });

  test("a lazy handle and a compiled schema with the same name collide", () => {
    const registry = new ToolRegistryClass();
    registry.register(countingTool("alpha").handle, ok);
    expect(() =>
      registry.register(
        type({ name: '"alpha"', arguments: {} }).describe("dup"),
        ok,
      ),
    ).toThrow("Tool already registered: alpha");
  });

  test("enable/disable by an unregistered schema is a no-op", () => {
    const registry = new ToolRegistryClass();
    registry.register(countingTool("alpha").handle, ok);
    const stranger = countingTool("stranger");
    registry.disable(stranger.handle);
    registry.disable(type({ name: '"other"', arguments: {} }));
    expect(registry.list().tools.map((t) => t.name)).toEqual(["alpha"]);
    expect(stranger.builds()).toBe(0);
  });
});
