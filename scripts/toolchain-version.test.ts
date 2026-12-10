import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { root } from "./shell-workflow-rules.ts";

const SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides"] as const;
type Manifest = { packageManager?: string; workspaces?: string[] } & Partial<Record<(typeof SECTIONS)[number], Record<string, string>>>;
const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

const read = (path: string): string => readFileSync(join(root, path), "utf8");
const rootManifest = JSON.parse(read("package.json")) as Manifest;
// The root, each workspace, and the deploy tools under .github (their own lockfile, outside the workspaces).
const manifests = [
  "package.json",
  ...rootManifest.workspaces!.map((workspace) => `${workspace}/package.json`),
  ...readdirSync(join(root, ".github"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && readdirSync(join(root, ".github", entry.name)).includes("package.json"))
    .map((entry) => `.github/${entry.name}/package.json`),
].map((path) => ({ path, manifest: JSON.parse(read(path)) as Manifest }));

const bun = /^bun@(.+)$/.exec(rootManifest.packageManager ?? "")?.[1];
const majorMinor = (version: string): string => version.split(".").slice(0, 2).join(".");

test("every manifest names exact versions: a workspace link, X.Y.Z, or an npm: alias of X.Y.Z", () => {
  expect(manifests.length).toBeGreaterThan(rootManifest.workspaces!.length);
  const ranges = manifests.flatMap(({ path, manifest }) => SECTIONS.flatMap((section) =>
    Object.entries(manifest[section] ?? {})
      .filter(([, spec]) => spec !== "workspace:*" && !EXACT.test(spec.replace(/^npm:(@[^@/]+\/)?[^@]+@/, "")))
      .map(([name, spec]) => `${path} ${section} ${name}: ${spec}`)));
  expect(ranges).toEqual([]);
});

test("one Bun version in packageManager, the CI setup action, every workflow pin and CONTRIBUTING.md", () => {
  expect(bun).toMatch(EXACT);
  const action = Bun.YAML.parse(read(".github/actions/setup-ci/action.yml")) as { inputs: Record<string, { default?: string }> };
  const pins = readdirSync(join(root, ".github/workflows")).filter((name) => name.endsWith(".yml")).flatMap((name) =>
    [...read(`.github/workflows/${name}`).matchAll(/bun-version:\s*'?([^'\s]+)'?/g)]
      .map((match) => match[1]!).filter((pin) => !pin.startsWith("${{")).map((pin) => `${name} ${pin}`));
  expect(pins.length).toBeGreaterThan(0);
  expect({
    setupCi: action.inputs["bun-version"]?.default,
    workflows: pins.filter((pin) => !pin.endsWith(` ${bun}`)),
    contributing: /^- Bun (\S+?)[,\s]/m.exec(read("CONTRIBUTING.md"))?.[1],
  }).toEqual({ setupCi: bun, workflows: [], contributing: bun });
});

test("@types/bun is pinned to the same Bun major.minor as packageManager", () => {
  // bun.lock resolves @types/bun and the patched bun-types (patches/bun-types@X.Y.Z.patch) together, so the patch
  // level moves with them in its own change; a different major.minor means the types describe another Bun.
  const pins = manifests.flatMap(({ path, manifest }) =>
    SECTIONS.flatMap((section) => manifest[section]?.["@types/bun"] === undefined ? [] : [`${path} ${manifest[section]!["@types/bun"]}`]));
  expect(pins.length).toBeGreaterThan(0);
  expect(pins.filter((pin) => majorMinor(pin.split(" ")[1]!) !== majorMinor(bun!))).toEqual([]);
});
