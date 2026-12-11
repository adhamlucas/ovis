import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The Windows uninstaller's own part (installer.nsh customUnInstall) and the script it runs, read: both run only on Windows. */
const uninstall = /^!macro customUnInstall\n([\s\S]*?)^!macroend/m.exec(readFileSync(join(import.meta.dir, "installer.nsh"), "utf8"))?.[1] ?? "";
const SCRIPT = join(import.meta.dir, "stop-ovis-core.ps1");
const script = existsSync(SCRIPT) ? readFileSync(SCRIPT, "utf8") : "";

/** the script's steps, in the order they must run; a step that refuses (`refuses`) ends the script before the next */
const STEPS = [
  { step: "reads the session the app recorded", at: /ReadAllText\(\$file\)/, refuses: false },
  { step: "refuses a name hc would not take", at: /\$session -cnotmatch '/, refuses: true },
  { step: "refuses the shared default session", at: /\$session -ceq 'default'/, refuses: true },
  { step: "refuses while hc's config names a socket", at: /config\.toml/, refuses: true },
  { step: "lists the pipes", at: /\$pipes = \[IO\.Directory\]::GetFiles\('\\\\\.\\pipe\\'\)/, refuses: false },
  { step: "refuses a pipe that differs from the session's only in case", at: /\$_ -ieq \$pipe -and \$_ -cne \$pipe/, refuses: true },
  { step: "returns early when the session's pipe is not there", at: /\$pipes -cnotcontains \$pipe/, refuses: true },
  { step: "refuses a pipe other than the one the app recorded", at: /\$endpoint -cne \$pipe/, refuses: true },
  { step: "takes the hc hc-current selects, else the one it was given", at: /'bin\\hc-current'/, refuses: false },
  { step: "hands hc that pipe", at: /\$env:HC_SOCKET = \$pipe/, refuses: false },
  { step: "asks for the stop", at: /& \$Hc server stop/, refuses: false },
  { step: "believes only a reply that says it stopped", at: /'"stopped":true'/, refuses: false },
] as const;

describe("removing the app on Windows", () => {
  it("runs one program: stop-ovis-core.ps1, shipped with the uninstaller, with the app's copy of hc and its data folder", () => {
    const lines = uninstall.split("\n").map((line) => line.trim());
    expect({
      runs: lines.filter((line) => /^(nsExec::|Exec|ExecWait|ExecShell)/.test(line)),
      shipped: lines.includes('File "/oname=$PLUGINSDIR\\stop-ovis-core.ps1" "${PROJECT_DIR}\\windows\\stop-ovis-core.ps1"'),
      exists: existsSync(SCRIPT),
    }).toEqual({
      runs: [`nsExec::ExecToLog /TIMEOUT=15000 '"$SYSDIR\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\\stop-ovis-core.ps1" -Hc "$APPDATA\\\${PRODUCT_NAME}\\bin\\herdr-core.exe" -Data "$APPDATA\\\${PRODUCT_NAME}"'`],
      shipped: true,
      exists: true,
    });
  });

  it("takes each step in order, ends at every refusal, and asks hc only for that one stop", () => {
    const at = STEPS.map(({ at: pattern }) => script.search(pattern));
    const endsBeforeNext = STEPS.map(({ refuses }, index) => {
      if (!refuses || at[index]! < 0) return null;
      const next = at.slice(index + 1).find((position) => position >= 0) ?? script.length;
      return /\bexit 0\b/.test(script.slice(at[index], next));
    });
    expect({
      found: STEPS.filter((_, index) => at[index]! < 0).map(({ step }) => step),
      ordered: at.every((position, index) => index === 0 || position > at[index - 1]!),
      ends: endsBeforeNext.filter((ends) => ends === false).length,
      hcCalls: script.split("\n").filter((line) => /&\s*\$Hc\b/.test(line)).length,
    }).toEqual({ found: [], ordered: true, ends: 0, hcCalls: 1 });
  });
});
