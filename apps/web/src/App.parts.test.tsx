import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { act } from "react";

import type { SessionSnapshot } from "../../../packages/protocol/protocol.ts";
import { App } from "./App.tsx";
import { indexedAccountStore } from "../../../packages/account/store.ts";
import { DeviceNoticeWire, NOTICE_SNAPSHOT } from "./lib/deviceNoticeWire.fixture.ts";
import { GhosttyTerminal } from "./lib/ghostty/terminal.ts";
import { openPage, type Page } from "./lib/page.fixture.ts";
import { PANE_TABPANEL_ID } from "./lib/paneRegion.ts";
import { SettingsProvider } from "./lib/settings.ts";
import { storeSelection } from "./lib/useSplitView.ts";

// The desktop App with one workspace of two tabs, the first with two panes: what its header, its pane slot, its actions
// and its dialogs draw and do.
const snapshot: SessionSnapshot = {
  ...NOTICE_SNAPSHOT,
  workspaces: [{ workspace_id: "w1", label: "Alpha", active_tab_id: "t1", number: 1, tab_count: 2, pane_count: 3, focused: true, agent_status: "idle", worktree: null }],
  tabs: [
    { tab_id: "t1", workspace_id: "w1", label: "First", number: 1, pane_count: 2, focused: true, agent_status: "idle" },
    { tab_id: "t2", workspace_id: "w1", label: "Second", number: 2, pane_count: 1, focused: false, agent_status: "idle" },
  ],
  panes: [
    { pane_id: "p1", workspace_id: "w1", tab_id: "t1", terminal_id: "term1", revision: 1, focused: true, agent_status: "idle", cwd: "/work/alpha", restore_error: "No test terminal" },
    { pane_id: "p3", workspace_id: "w1", tab_id: "t1", terminal_id: "term3", revision: 1, focused: false, agent_status: "idle", cwd: "/work/alpha", restore_error: "No test terminal" },
    { pane_id: "p2", workspace_id: "w1", tab_id: "t2", terminal_id: "term2", revision: 1, focused: false, agent_status: "idle", cwd: "/work/beta", restore_error: "No test terminal" },
  ],
};

let page: Page;
beforeEach(() => { page = openPage("http://localhost:4882/"); });
afterEach(async () => { await page.close(); });

type Sent = { pathname: string; body: unknown };

async function renderApp(check: (sent: (pathname: string) => Sent[]) => Promise<void>): Promise<void> {
  // each override registers its own undo as it is made, so a failed setup or a failed unmount still undoes what was done
  const undo: Array<() => void> = [];
  const install = (key: string, value: unknown): void => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    undo.push(() => { if (previous) Object.defineProperty(globalThis, key, previous); else Reflect.deleteProperty(globalThis, key); });
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  };
  try {
    const { window } = page;
    const matchesQuery = (query: string): boolean => query === "(min-width: 769px)" || query === "(hover: hover) and (pointer: fine)";
    const matchMedia = (query: string) => Object.assign(new EventTarget(), { matches: matchesQuery(query), media: query });
    Object.defineProperty(window, "matchMedia", { configurable: true, value: matchMedia });
    window.happyDOM.setViewport({ width: 1440, height: 900 });
    Object.defineProperty(window.document, "hasFocus", { configurable: true, value: () => true });
    Object.defineProperty(window.navigator, "platform", { configurable: true, value: "Linux" });
    install("localStorage", window.localStorage);
    install("sessionStorage", window.sessionStorage);
    install("location", window.location);
    install("history", window.history);
    Object.defineProperty(window.history, "go", { configurable: true, value: () => {} });
    install("matchMedia", matchMedia);
    install("HTMLElement", window.HTMLElement);
    install("HTMLInputElement", window.HTMLInputElement);
    install("HTMLTextAreaElement", window.HTMLTextAreaElement);
    install("Element", window.Element);
    install("Node", window.Node);
    install("requestAnimationFrame", window.requestAnimationFrame.bind(window));
    install("cancelAnimationFrame", window.cancelAnimationFrame.bind(window));
    install("MutationObserver", class { observe() {} disconnect() {} });
    install("ResizeObserver", class { observe() {} disconnect() {} });
    install("WebSocket", DeviceNoticeWire);
    install("EventSource", class extends EventTarget { close() {} });
    install("__HERDR_TEST_HOOKS__", false);

    const calls: Sent[] = [];
    const sent = (pathname: string): Sent[] => calls.filter((call) => call.pathname === pathname);
    const terminal = spyOn(GhosttyTerminal.prototype, "open").mockImplementation(() => {});
    undo.push(() => terminal.mockRestore());
    const account = spyOn(indexedAccountStore, "get").mockResolvedValue(undefined);
    undo.push(() => account.mockRestore());
    const fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input), window.location.href);
      if (pathname === "/api/health") return Response.json({ auth: { required: false, authenticated: true, role: "drive" }, herdr: { version: "0.9.5", protocol: 22 } });
      if (pathname === "/api/machines") return Response.json({ machines: [{ id: "local", name: "Test PC", kind: "local", enabled: true, state: "connected", error: null, snapshot }] });
      calls.push({ pathname, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
      if (pathname === "/api/tab/create") return Response.json({ pane_id: "p9", tab_id: "t9", workspace_id: "w1" });
      return new Response(null, { status: 404 });
    }, { preconnect: globalThis.fetch.preconnect }));
    undo.push(() => fetch.mockRestore());

    window.localStorage.setItem("ovis:settings", JSON.stringify({ language: "en" }));
    storeSelection("local", "p1");
    await page.render(<SettingsProvider><App /></SettingsProvider>);
    try {
      await check(sent);
    } finally {
      await page.render(null);
    }
  } finally {
    for (const step of undo.reverse()) step();
  }
}

const press = (key: string, code: string) => act(async () => {
  page.window.dispatchEvent(new page.window.KeyboardEvent("keydown", { key, code, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
});
const headerTab = (): string | null => page.container.querySelector('header .header-tabs [role="tab"][aria-selected="true"]')?.getAttribute("data-tab-id") ?? null;
const panelLabel = (): string | null => page.container.querySelector(`#${PANE_TABPANEL_ID}`)?.getAttribute("aria-label") ?? null;
const currentPane = (): string | null => page.container.querySelector(".pane-frame.is-current")?.getAttribute("data-layout-pane") ?? null;

it("draws the selected pane's tab row, lens switch, Files and connection in the header, and its slot below", async () => {
  await renderApp(async () => {
    const header = page.one("header.app-header.is-zoned");
    expect(headerTab()).toBe("t1");
    expect(header.querySelector('.view-switch[role="group"][aria-label="Chat / Terminal"]')).not.toBeNull();
    expect(header.querySelector('.header-files-button[aria-label="Browse files"]')).not.toBeNull();
    expect(header.querySelector('.header-meta .conn[role="status"]')).not.toBeNull();
    const slot = page.one('.pane-split > .pane-slot[data-slot="a"]');
    expect(slot.getAttribute("data-machine")).toBe("local");
    const panel = page.one(`#${PANE_TABPANEL_ID}`);
    expect(panel.getAttribute("role")).toBe("tabpanel");
    expect(panelLabel()).toBe("First");
    expect(slot.contains(panel)).toBe(true);
  });
});

it("moves to the next pane inside a tab, to the next tab, and round to the first pane after the last", async () => {
  await renderApp(async () => {
    expect([headerTab(), currentPane()]).toEqual(["t1", "p1"]);
    await press("ArrowDown", "ArrowDown");
    expect([headerTab(), currentPane()]).toEqual(["t1", "p3"]);
    await press("}", "BracketRight");
    expect([headerTab(), panelLabel(), currentPane()]).toEqual(["t2", "Second", "p2"]);
    await press("ArrowDown", "ArrowDown");
    expect([headerTab(), panelLabel(), currentPane()]).toEqual(["t1", "First", "p1"]);
  });
});

it("opens New workspace and the palette from their shortcuts", async () => {
  await renderApp(async () => {
    expect(page.window.document.querySelector(".new-session-modal")).toBeNull();
    await press("O", "KeyO");
    const title = page.window.document.querySelector("#new-session-title")?.textContent ?? null;
    expect(title?.startsWith("New workspace")).toBe(true);
    expect(page.window.document.querySelector('.command-palette[role="dialog"]')).toBeNull();
    await press("K", "KeyK");
    expect(page.window.document.querySelector('.command-palette[role="dialog"][aria-label="Command palette"]')).not.toBeNull();
  });
});

it("asks for a shell tab in the selected pane's workspace and folder from the header's +", async () => {
  await renderApp(async (sent) => {
    await act(async () => { page.one<HTMLButtonElement>("header .header-tabs .tab-strip-add").click(); });
    expect(sent("/api/tab/create").map((call) => call.body)).toEqual([{ workspace_id: "w1", cwd: "/work/alpha", label: null, agent: null }]);
  });
});
