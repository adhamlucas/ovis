import { readFileSync } from "node:fs";
import { posix } from "node:path";
import ts from "typescript-api";
import { processFile, registryFile, variant, type Mutation } from "./mutants.ts";
import * as connections from "../../../server/core/connections.ts";
import * as flow from "../../../server/output-window.ts";
import * as compression from "../../../server/output-zstd.ts";
import * as negotiation from "../../../shared/terminal-zstd.ts";
import * as output from "../../../server/attach-output.ts";
import * as core from "../../../server/herdr-core/attach-session.ts";
import * as receipts from "../../../shared/receipt-resume.ts";
import type { createTerminalRegistry } from "../../../server/core/terminals.ts";

/** The only clock seen by the three loaded modules. Equal deadlines follow registration order. */
export class Clock {
  now = 0;
  private next = 0;
  private jobs = new Map<number, { at: number; run: () => void }>();
  set = (run: () => void, delay: number) => {
    const id = ++this.next;
    this.jobs.set(id, { at: this.now + delay, run });
    return id;
  };
  clear = (id: number) => { this.jobs.delete(id); };
  tick(): boolean {
    const next = [...this.jobs].sort((a, b) => a[1].at - b[1].at)[0];
    if (!next) return false;
    const [id, { at, run }] = next;
    this.now = at;
    this.clear(id);
    run();
    return true;
  }
}

/** Compile the checkout, not a model. Only the named imports can resolve; never fall back to
 * requiring a real host or runtime. No process-wide mock or timer patch survives a schedule. */
export function compile(mutation?: Mutation) {
  const files = ["server/core/attach-batch.ts", processFile, registryFile];
  const compiled = files.map(file => {
    const text = readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");
    const js = ts.transpileModule(variant(file, text, mutation), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    return new Function("require", "exports", "setTimeout", "clearTimeout", "Date", "Bun", "console", `${js}\n//# sourceURL=attach-check/${file}`);
  });
  return (clock: Clock, edges: Record<string, object>) => {
    // by repository path: what each loaded module's specifier names from its own folder
    const imports: Record<string, object> = {
      "server/core/connections.ts": connections, "server/output-window.ts": flow, "server/attach-output.ts": output,
      "server/output-zstd.ts": compression, "shared/terminal-zstd.ts": negotiation,
      "server/herdr-core/attach-session.ts": core, "shared/receipt-resume.ts": receipts,
      "server/input-guard.ts": {}, "server/mirror.ts": {}, "server/windows-control.ts": {},
      "server/conversation-monitor.ts": { ConversationMonitor: class { unwatch() {} } },
      ...edges,
    };
    const requireFrom = (file: string) => (specifier: string) => {
      const key = posix.join(posix.dirname(file), specifier);
      if (!Object.hasOwn(imports, key)) throw new Error(`unexpected terminal dependency: ${key}`);
      return imports[key];
    };
    for (const [i, fn] of compiled.entries()) {
      const exports = {};
      fn(requireFrom(files[i]!), exports, clock.set, clock.clear, { now: () => clock.now },
        { which: () => "/fixture/terminal", stripANSI: Bun.stripANSI }, {
          error(message: string) {
            if (message !== "terminal attach for pane p failed to start: fixture spawn failure") throw new Error(message);
          },
        });
      imports[files[i]!] = exports;
    }
    const loaded = imports[registryFile];
    if (!loaded || !("createTerminalRegistry" in loaded) || typeof loaded.createTerminalRegistry !== "function")
      throw new Error("terminal registry export missing");
    return loaded.createTerminalRegistry as typeof createTerminalRegistry;
  };
}
