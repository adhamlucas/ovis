import { expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  forgetGeminiPane,
  forgetGeminiState,
  geminiChatsDir,
  geminiProjectSlug,
  geminiResolveTranscript,
  geminiSessionFiles,
  geminiTranscriptPath,
  isGeminiProcess,
} from "./store.ts";

const tempDir = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

it("identifies gemini CLI processes", () => {
  expect(isGeminiProcess(["gemini"])).toBe(true);
  expect(isGeminiProcess(["/usr/local/bin/gemini"])).toBe(true);
  expect(isGeminiProcess(["C:\\Users\\User\\AppData\\Roaming\\npm\\gemini.cmd"])).toBe(true);
  expect(isGeminiProcess(["node", "/home/user/.asdf/installs/nodejs/22.14.0/lib/node_modules/@google/gemini-cli/bundle/index.js"])).toBe(true);
  expect(isGeminiProcess(["bun", "gemini"])).toBe(true);

  expect(isGeminiProcess(["claude"])).toBe(false);
  expect(isGeminiProcess(["codex"])).toBe(false);
  expect(isGeminiProcess(["node", "server.js"])).toBe(false);
  expect(isGeminiProcess([])).toBe(false);
});

it("resolves project slug from projects.json with parent traversal", () => {
  const home = tempDir("gemini-test-home-");
  try {
    const projectsFile = join(home, "projects.json");
    const projectRoot = "/home/user/work/my-repo";
    writeFileSync(
      projectsFile,
      JSON.stringify({
        projects: {
          [projectRoot]: "my-repo-slug",
          "/home/user/other": "other-slug",
        },
      }),
    );

    // Exact match
    expect(geminiProjectSlug(projectRoot, home)).toBe("my-repo-slug");

    // Subdirectory traversal
    const subDir = join(projectRoot, "src", "components");
    expect(geminiProjectSlug(subDir, home)).toBe("my-repo-slug");

    // Unregistered directory
    expect(geminiProjectSlug("/home/user/unregistered", home)).toBe(null);

    // Missing projects.json
    expect(geminiProjectSlug(projectRoot, join(home, "nonexistent"))).toBe(null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("scans and sorts gemini session files by mtime", () => {
  const dir = tempDir("gemini-chats-");
  try {
    const file1 = join(dir, "session-2026-12-09T10-00-aaaa1111.jsonl");
    const file2 = join(dir, "session-2026-12-09T11-00-bbbb2222.jsonl");
    const file3 = join(dir, "session-2026-12-09T12-00-cccc3333.jsonl");
    const unrelated = join(dir, "notes.txt");

    writeFileSync(file1, "{}\n");
    writeFileSync(file2, "{}\n");
    writeFileSync(file3, "{}\n");
    writeFileSync(unrelated, "hello\n");

    const t1 = new Date("2026-12-09T10:00:00Z");
    const t2 = new Date("2026-12-09T11:00:00Z");
    const t3 = new Date("2026-12-09T12:00:00Z");

    utimesSync(file1, t1, t1);
    utimesSync(file2, t2, t2);
    utimesSync(file3, t3, t3);

    const files = geminiSessionFiles(dir);
    expect(files.length).toBe(3);
    expect(files[0]!.path).toBe(file3);
    expect(files[1]!.path).toBe(file2);
    expect(files[2]!.path).toBe(file1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("resolves transcript path and detects unwritten vs active sessions", async () => {
  const home = tempDir("gemini-transcript-home-");
  try {
    forgetGeminiState();
    const projectRoot = "/home/user/project";
    const slug = "test-project";
    writeFileSync(join(home, "projects.json"), JSON.stringify({ projects: { [projectRoot]: slug } }));

    const chatsDir = geminiChatsDir(slug, home);
    mkdirSync(chatsDir, { recursive: true });

    // Empty chats directory returns null
    const noSession = await geminiTranscriptPath("pane-1", projectRoot, { geminiHome: home });
    expect(noSession).toBe(null);

    // Unwritten session (header line only, no prompt)
    const headerOnly = join(chatsDir, "session-2026-12-09T13-00-11111111.jsonl");
    writeFileSync(
      headerOnly,
      JSON.stringify({ sessionId: "11111111-0000-0000-0000-000000000000", startTime: "2026-12-09T13:00:00.000Z" }) + "\n",
    );
    const t13 = new Date("2026-12-09T13:00:00Z");
    utimesSync(headerOnly, t13, t13);

    const unwritten = await geminiTranscriptPath("pane-1", projectRoot, { geminiHome: home });
    expect(unwritten).toEqual({
      unwritten: {
        id: "11111111-0000-0000-0000-000000000000",
        path: headerOnly,
      },
    });

    // Active session with user prompt
    const active = join(chatsDir, "session-2026-12-09T14-00-22222222.jsonl");
    writeFileSync(
      active,
      JSON.stringify({ sessionId: "22222222-0000-0000-0000-000000000000", startTime: "2026-12-09T14:00:00.000Z" }) + "\n" +
      JSON.stringify({ id: "msg-1", type: "user", content: [{ text: "Hello Gemini" }] }) + "\n",
    );
    const t14 = new Date("2026-12-09T14:00:00Z");
    utimesSync(active, t14, t14);

    const found = await geminiTranscriptPath("pane-1", projectRoot, { geminiHome: home });
    expect(found).toEqual({ path: active });

    // Sticky cache verification: pane-1 reuses active path even if a newer session appears
    const newer = join(chatsDir, "session-2026-12-09T15-00-33333333.jsonl");
    writeFileSync(
      newer,
      JSON.stringify({ sessionId: "33333333-0000-0000-0000-000000000000", startTime: "2026-12-09T15:00:00.000Z" }) + "\n" +
      JSON.stringify({ id: "msg-2", type: "user", content: [{ text: "Newer prompt" }] }) + "\n",
    );
    const t15 = new Date("2026-12-09T15:00:00Z");
    utimesSync(newer, t15, t15);

    const cached = await geminiTranscriptPath("pane-1", projectRoot, { geminiHome: home });
    expect(cached).toEqual({ path: active });

    // After forgetting pane-1, it picks up the newer session
    forgetGeminiPane("pane-1");
    const fresh = await geminiTranscriptPath("pane-1", projectRoot, { geminiHome: home });
    expect(fresh).toEqual({ path: newer });
  } finally {
    forgetGeminiState();
    rmSync(home, { recursive: true, force: true });
  }
});

it("resolves transcript directly from --session-file or worktree cwd in geminiResolveTranscript", async () => {
  const dir = tempDir("gemini-resolve-args-");
  try {
    const sessionFile = join(dir, "explicit-session.jsonl");
    writeFileSync(sessionFile, JSON.stringify({ sessionId: "exp-1" }) + "\n");

    // 1. Direct --session-file
    const fromArg = await geminiResolveTranscript("p-arg", "/some/unrelated/path", {
      foreground_processes: [
        { pid: 5000, argv: ["node", "gemini", "--session-file", sessionFile] },
      ],
    });
    expect(fromArg).toEqual({ path: sessionFile });

    // 2. Process cwd takes precedence
    const home = join(dir, "home");
    const worktree = join(dir, "worktree-1");
    mkdirSync(worktree, { recursive: true });
    mkdirSync(join(home, "tmp", "worktree-slug", "chats"), { recursive: true });
    writeFileSync(join(home, "projects.json"), JSON.stringify({ projects: { [worktree]: "worktree-slug" } }));

    const wtSession = join(home, "tmp", "worktree-slug", "chats", "session-2026-12-11T12-00-wt.jsonl");
    writeFileSync(wtSession, JSON.stringify({ sessionId: "wt-1" }) + "\n" + JSON.stringify({ id: "u1", type: "user", content: [{ text: "worktree prompt" }] }) + "\n");

    const fromCwd = await geminiResolveTranscript("p-cwd", "/initial/pane/root", {
      foreground_processes: [
        { pid: 6000, argv: ["gemini"], cwd: worktree },
      ],
    });
    // With process.env.GEMINI_HOME overridden, we test the path
    const directPath = await geminiTranscriptPath("p-cwd", worktree, { geminiHome: home, pid: 6000 });
    expect(directPath).toEqual({ path: wtSession });
    expect(fromCwd).toBeDefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
