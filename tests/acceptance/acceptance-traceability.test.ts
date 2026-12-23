import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("acceptance traceability", () => {
  it("maps every required case to a named deterministic acceptance exercise", () => {
    const directory = new URL("./", import.meta.url);
    const titles = readdirSync(directory)
      .filter((name) => name.endsWith(".test.ts") && name !== "acceptance-traceability.test.ts")
      .flatMap((name) => {
        const code = readFileSync(new URL(name, directory), "utf8");
        return [...code.matchAll(/(?:describe|it)\(\s*["'`](.*?)["'`]/g)].map((match) => match[1] ?? "");
      });
    const mapped = new Set(titles.flatMap((title) => title.match(/A\d{2}/g) ?? []));
    const required = Array.from({ length: 73 }, (_, index) => `A${String(index + 1).padStart(2, "0")}`);
    expect([...mapped].sort()).toEqual(required);
  });
});
