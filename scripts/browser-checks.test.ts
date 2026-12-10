import { expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withTempDir } from "../packages/protocol/fs-test-helpers.ts";
import { findBrowserChecks } from "./browser-checks.ts";

it("selects live account browser checks for a moved host route, and recognizes retained hc sources", () => {
  const account = findBrowserChecks(["apps/host/account/routes.ts"], { limit: 0 });
  expect(account.surfaces).toContain("account");
  expect(account.matches.some((match) => match.reasons.some((reason) => reason.startsWith("surface account")))).toBe(true);
  expect(account.matches.filter((match) => match.kind === "demo")).toEqual([]);
  expect(findBrowserChecks(["server/herdr-core/snapshot.ts"]).surfaces).toContain("machines");
});

it("indexes source tokens under both the moved and retained host roots", async () => {
  await withTempDir("browser-host-index-", async (root) => {
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "scripts/ci-browser.sh"), "run_script scripts/check-fixture.ts\n");
    writeFileSync(join(root, "scripts/check-fixture.ts"), 'const route = "/api/fixture-token";');
    for (const dir of ["apps/host/account", "server/herdr-core"]) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, dir, "fixture.ts"), 'export const route = "/api/fixture-token";');
    }
    for (const dir of ["apps/host/account", "server/herdr-core"]) {
      expect(findBrowserChecks([`${dir}/fixture.ts`], { root }).matches[0]?.reasons).toContain("tokens /api/fixture-token");
    }
  });
});
