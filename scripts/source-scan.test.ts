import { describe, expect, it } from "bun:test";
import { files, isTestCode, resolveSource } from "./source-scan.ts";

describe("isTestCode", () => {
  it("tells tests, fakes, fixtures and test helpers from the code they test", () => {
    const test = ["server/a.test.ts", "src/b.live.test.tsx", "server/core/status.fake.ts", "shared/account-service-fake.ts", "src/lib/settings.legacy-fixture.ts", "server/relay/test-helpers.ts", "src/lib/x/fixture.test-support.ts", "server/fixtures/launcher.ts", "tui/testing/pty.ts"];
    expect(test.filter((file) => !isTestCode(file))).toEqual([]);
    expect(["server/a.ts", "src/testing.tsx", "server/test-session.ts", "src/lib/fixtureRows.ts"].filter(isTestCode)).toEqual([]);
  });
});

describe("resolveSource", () => {
  it("finds the file an import loads as Bun does, whatever extension it is written with", () => {
    const known = new Set(["server/a.ts", "server/b.tsx", "server/c.mts", "server/d.js", "server/dir/index.ts"]);
    expect(["./a.ts", "./a.js", "./a", "./b.js", "./b.jsx", "./c.mjs", "./c", "./d.js", "./dir", "./e.js"].map((specifier) => resolveSource(`server/${specifier.slice(2)}`, known)))
      .toEqual(["server/a.ts", "server/a.ts", "server/a.ts", "server/b.tsx", "server/b.tsx", "server/c.mts", "server/c.mts", "server/d.js", "server/dir/index.ts", undefined]);
  });
});

describe("files", () => {
  it("lists the files a pattern matches", () => {
    expect(files("scripts/source-scan.ts")).toEqual(["scripts/source-scan.ts"]);
    expect(files("scripts/source-scan*.ts")).toContain("scripts/source-scan.test.ts");
  });

  it("refuses a pattern that matches nothing, so a check never passes over no files", () => {
    expect(() => files("no-such-folder/**/*.ts")).toThrow("No file matches no-such-folder/**/*.ts");
    // a brace holding a "/" matches nothing in Bun.Glob, though both folders exist
    expect(() => files("{src/components,src/lib/relay}/**/*.ts")).toThrow("No file matches");
  });
});
