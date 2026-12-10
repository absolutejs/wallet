import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import { manifest } from "../src/manifest";

describe("manifest typebox 1.x schemas", () => {
  test("settings is a typebox 1.x object schema", () => {
    expect(Type.IsObject(manifest.settings)).toBe(true);
  });

  test("manifest declares its tools", () => {
    expect(Object.keys(manifest.tools ?? {}).length).toBeGreaterThan(0);
  });

  for (const [name, tool] of Object.entries(manifest.tools ?? {})) {
    test(`tool ${name} input is a typebox 1.x schema`, () => {
      expect({
        name,
        typebox: Type.IsObject(tool.input) || Type.IsUnion(tool.input),
      }).toEqual({ name, typebox: true });
    });
  }
});
