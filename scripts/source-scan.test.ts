import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { files, isTestCode, resolveSource, roleOf, rolesOf, under } from "./source-scan.ts";

describe("isTestCode", () => {
  it("tells tests, fakes, fixtures and test helpers from the code they test", () => {
    const test = ["apps/host/a.test.ts", "src/b.live.test.tsx", "apps/host/core/status.fake.ts", "shared/account-service-fake.ts", "src/lib/settings.legacy-fixture.ts", "apps/host/relay/test-helpers.ts", "src/lib/x/fixture.test-support.ts", "apps/host/fixtures/launcher.ts", "tui/testing/pty.ts"];
    expect(test.filter((file) => !isTestCode(file))).toEqual([]);
    expect(["apps/host/a.ts", "src/testing.tsx", "apps/host/test-session.ts", "src/lib/fixtureRows.ts"].filter(isTestCode)).toEqual([]);
  });
});

describe("resolveSource", () => {
  it("finds the file an import loads as Bun does, whatever extension it is written with", () => {
    const known = new Set(["apps/host/a.ts", "apps/host/b.tsx", "apps/host/c.mts", "apps/host/d.js", "apps/host/dir/index.ts"]);
    expect(["./a.ts", "./a.js", "./a", "./b.js", "./b.jsx", "./c.mjs", "./c", "./d.js", "./dir", "./e.js"].map((specifier) => resolveSource(`apps/host/${specifier.slice(2)}`, known)))
      .toEqual(["apps/host/a.ts", "apps/host/a.ts", "apps/host/a.ts", "apps/host/b.tsx", "apps/host/b.tsx", "apps/host/c.mts", "apps/host/c.mts", "apps/host/d.js", "apps/host/dir/index.ts", undefined]);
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

describe("roles", () => {
  // made-up folders: a role moving from one folder to another, a package declared before its move, nested roles
  const roles = rolesOf({ host: ["apps/host", "server"], web: "apps/web", site: "apps/web/site", hc: "packages/hc", docs: "docs" });

  it("reads a role as one folder or a list, and refuses a role with no folder and a folder of two roles", () => {
    expect([...roles]).toEqual([["apps/host", ["apps/host", "server"]], ["apps/web", ["apps/web"]], ["apps/web/site", ["apps/web/site"]], ["packages/hc", ["packages/hc"]], ["docs", ["docs"]]]);
    expect(() => rolesOf({ host: [] })).toThrow("host in ratchets/roots.json names no folder");
    expect(() => rolesOf({ host: ["apps/host", "server"], tools: "server" })).toThrow("gives server to two roles");
  });

  it("tells the role a path is in by its deepest folder, a folder after the first included", () => {
    expect(["apps/host/herdr-core/a.ts", "apps/host", "apps/web/site/x.ts", "apps/web/lib/x.ts", "apps/webby/x.ts", "serverless/x.ts"].map((path) => roleOf(path, roles)))
      .toEqual(["apps/host", "apps/host", "apps/web/site", "apps/web", undefined, undefined]);
  });

  it("lists the files of every folder of a role, passes over a folder that is not there, and refuses a scope with no file", () => {
    const root = mkdtempSync(join(tmpdir(), "ovis-roles-"));
    try {
      for (const file of ["apps/host/index.ts", "server/herdr-core/snapshot.ts", "apps/web/main.tsx", "docs/guide.md"]) {
        mkdirSync(join(root, dirname(file)), { recursive: true });
        writeFileSync(join(root, file), "");
      }
      expect(under(["apps/host"], "**/*.ts", roles, root)).toEqual(["apps/host/index.ts", "server/herdr-core/snapshot.ts"]);
      // packages/hc is not there yet: the scope reads the folders that are
      expect(under(["apps/web", "packages/hc"], "**/*.{ts,tsx}", roles, root)).toEqual(["apps/web/main.tsx"]);
      // docs/ is there and holds none, which the other folder of the scope makes up for
      expect(under(["apps/host", "docs"], "**/*.ts", roles, root)).toEqual(["apps/host/index.ts", "server/herdr-core/snapshot.ts"]);
      expect(() => under(["packages/hc"], "**/*.ts", roles, root)).toThrow("No file matches **/*.ts in a folder of packages/hc that is there (none)");
      expect(() => under(["docs"], "**/*.ts", roles, root)).toThrow("No file matches **/*.ts in a folder of docs that is there (docs)");
      expect(() => under(["server"], "**/*.ts", roles, root)).toThrow("server is the home of no role");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
