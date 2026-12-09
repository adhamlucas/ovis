import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript-api";
import { fail, importClosure, read, repo } from "./source-scan.ts";

/**
 * The files each package of the workspace move (W0) takes from where they are today, one list the file mover reads too.
 * Until the moves land, the package boundaries are held here by file.
 */
const ROWS = "scripts/ratchets/package-files.json";
const rows = JSON.parse(read(ROWS)) as Record<string, string[]>;
/** The shared/ files that go to crypto, mux and ghostty-wasm rather than protocol; the mover's root map replaces this pattern. */
const OTHER_PACKAGE = /^shared\/(?:vendor\/|ghostty\/|relay-(?:mux|mux-engine|e2ee|channel|offer|device|code-offer|wake|pair-sas|pair-code|server-proof)\.ts$|account-(?:records|service-fake)\.ts$)/;
const inProtocol = (path: string, protocolRows: ReadonlySet<string>): boolean =>
  protocolRows.has(path) || (path.startsWith("shared/") && !OTHER_PACKAGE.test(path));
/** Each `import(x)`, `require(x)` or `import.meta.resolve(x)` whose argument is not one literal string: the walk cannot read where it leads. */
function computedImports(file: string, code: string): string[] {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const loads = callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")
        || (ts.isPropertyAccessExpression(callee) && /^resolve(?:Sync)?$/.test(callee.name.text) && ts.isMetaProperty(callee.expression));
      const argument = node.arguments[0];
      if (loads && argument !== undefined && !ts.isStringLiteral(argument) && !ts.isNoSubstitutionTemplateLiteral(argument)) {
        found.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: an import with a computed name`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Each import of an hc file that leaves hc and protocol, and each import the walk cannot read. */
function hcLeaks(hc: ReadonlySet<string>, protocolRows: ReadonlySet<string>, source: (path: string) => string | undefined): string[] {
  // only hc files are read, so the walk stops at protocol and does not follow what protocol imports
  const { offenders } = importClosure([...hc], (path) => hc.has(path) ? source(path) : undefined, (path) => hc.has(path) || inProtocol(path, protocolRows));
  const computed = [...hc].flatMap((file) => computedImports(file, source(file) ?? ""));
  return [...offenders, ...computed];
}

describe("packages/hc", () => {
  const hc = new Set(rows["packages/hc"]);
  const protocol = new Set(rows["packages/protocol"]);

  it("lists only files that exist", () => {
    fail([...hc, ...protocol].filter((file) => !existsSync(join(repo, file))), `Take these rows out of ${ROWS}: the files are gone or were renamed.`);
  });

  it("imports only its own files and protocol", () => {
    fail(hcLeaks(hc, protocol, (path) => existsSync(join(repo, path)) ? read(path) : undefined),
      `These files become packages/hc, which the terminal screen imports, so they may import only each other and protocol (shared/, and the packages/protocol rows of ${ROWS}). For each line: move the function or type the hc file needs into an hc file and import it from there on both sides, or, when the whole file belongs to hc, add its row to ${ROWS}. A type-only import counts. Never import the server's own code from an hc file.`);
  });

  it("finds a value, a type, a dynamic and every computed import that leave hc, keeps literal ones, and does not follow protocol", () => {
    const graph: Record<string, string> = {
      "server/herdr-core/a.ts": 'import { b } from "./b.ts";\nimport type { T } from "../conversation.ts";\nimport { p } from "../../shared/protocol.ts";\nimport { m } from "../../shared/relay-mux.ts";',
      "server/herdr-core/b.ts": 'export const b = () => import("../index.ts");\nexport const c = (name: string) => import(name);\nexport const d = (name: string) => import("../" + name + ".ts");\nexport const e = (name: string) => import(`../${name}.ts`);\nexport const f = () => import(`./a.ts`);',
      "shared/protocol.ts": 'import "./account-records.ts";',
    };
    expect(hcLeaks(new Set(["server/herdr-core/a.ts", "server/herdr-core/b.ts"]), new Set(), (path) => graph[path])).toEqual([
      "server/herdr-core/a.ts:2: ../conversation.ts (server/conversation.ts)",
      "server/herdr-core/a.ts:4: ../../shared/relay-mux.ts (shared/relay-mux.ts)",
      "server/herdr-core/b.ts:1: ../index.ts (server/index.ts)",
      "server/herdr-core/b.ts:2: an import with a computed name",
      "server/herdr-core/b.ts:3: an import with a computed name",
      "server/herdr-core/b.ts:4: an import with a computed name",
    ]);
  });
});
