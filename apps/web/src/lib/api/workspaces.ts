/** A PC's workspaces, tabs and worktrees over HTTP, and the agent sessions a workspace can resume. */
import { machinePath } from "../../../../../packages/protocol/machines.ts";
import type { WorkspaceMoved, CreateWorktreeRequest, CreateTabRequest, CreateWorkspaceRequest, MoveTabRequest, MoveTabToWorkspaceRequest, TabMoved, TabMovedToWorkspace, OpenWorktreeRequest, RemoveWorktreeRequest, SessionHistoryAgent, SessionHistoryResponse, SessionResumeRequest, SessionResumeResponse, TabCreated, WorkspaceCreated, WorktreeInventory, WorktreeListing, WorktreeOpened, WorktreeRemoved } from "../../../../../packages/protocol/protocol.ts";
import { sendJson, getJson, routeMissing, ApiError } from "../api.ts";

/**
 * POST /api/workspace/create: a new herdr workspace (and an agent started in its root
 * pane when `agent` is given). Slow when an agent starts: herdr waits for the agent's
 * interactive prompt (up to 60s) before answering.
 */
export async function createWorkspace(request: CreateWorkspaceRequest, machineId = "local"): Promise<WorkspaceCreated> {
  const response = await sendJson(machinePath(machineId, "workspace/create"), "POST", request);
  return (await response.json()) as WorkspaceCreated;
}

export async function createWorktree(request: CreateWorktreeRequest, machineId = "local"): Promise<WorktreeOpened> {
  const response = await sendJson(machinePath(machineId, "worktree/create"), "POST", request);
  return (await response.json()) as WorktreeOpened;
}

export function listWorktrees(workspaceId: string, machineId = "local"): Promise<WorktreeListing> {
  return getJson<WorktreeListing>(`${machinePath(machineId, "worktree/list")}?workspace_id=${encodeURIComponent(workspaceId)}`);
}

export function readWorktreeInventory(workspaceIds: readonly string[], machineId = "local"): Promise<WorktreeInventory> {
  return getJson<WorktreeInventory>(`${machinePath(machineId, "worktree/inventory")}?${workspaceIds.map((id) => `workspace_id=${encodeURIComponent(id)}`).join("&")}`);
}

export async function openWorktree(request: OpenWorktreeRequest, machineId = "local"): Promise<WorktreeOpened> {
  const response = await sendJson(machinePath(machineId, "worktree/open"), "POST", request);
  return (await response.json()) as WorktreeOpened;
}

export function fetchSessionHistory(workspaceId: string, agent: SessionHistoryAgent, machineId = "local", paneId: string | null = null): Promise<SessionHistoryResponse> {
  const query = new URLSearchParams({ workspace_id: workspaceId, agent, ...(paneId === null ? {} : { pane_id: paneId }) });
  return getJson<SessionHistoryResponse>(`${machinePath(machineId, "sessions/history")}?${query.toString()}`, { cache: "no-store" });
}

export async function resumeSession(request: SessionResumeRequest, machineId = "local"): Promise<SessionResumeResponse> {
  const response = await sendJson(machinePath(machineId, "sessions/resume"), "POST", request);
  return (await response.json()) as SessionResumeResponse;
}

/**
 * Whether the PC's bridge has the session history route, asked without a query so no session is
 * listed: a bridge that has it refuses the query (400), one from before it answers not_found (404).
 * Any other refusal (403 for a device that only watches) still says the route is there; a PC that
 * could not be asked rejects, so the caller asks again when it comes back.
 */
export async function sessionHistoryOffered(machineId = "local"): Promise<boolean> {
  try { await getJson(machinePath(machineId, "sessions/history")); return true; }
  catch (error) {
    if (routeMissing(error)) return false;
    if (error instanceof ApiError && error.status < 500) return true;
    throw error;
  }
}

export async function createTab(request: CreateTabRequest, machineId = "local"): Promise<TabCreated> {
  const response = await sendJson(machinePath(machineId, "tab/create"), "POST", request);
  return (await response.json()) as TabCreated;
}

export async function renameTab(tabId: string, label: string, machineId = "local"): Promise<void> {
  await sendJson(machinePath(machineId, "tab/rename"), "POST", { tab_id: tabId, label });
}

export async function moveTab(tabId: string, insertIndex: number, machineId = "local"): Promise<TabMoved> {
  const request: MoveTabRequest = { tab_id: tabId, insert_index: insertIndex };
  const response = await sendJson(machinePath(machineId, "tab/move"), "POST", request);
  return (await response.json()) as TabMoved;
}

/** A one-pane tab into a new tab of another workspace; its pane answers under its new ID. */
export async function moveTabToWorkspace(tabId: string, workspaceId: string, machineId = "local"): Promise<TabMovedToWorkspace> {
  const request: MoveTabToWorkspaceRequest = { tab_id: tabId, workspace_id: workspaceId };
  const response = await sendJson(machinePath(machineId, "tab/move-to-workspace"), "POST", request);
  return (await response.json()) as TabMovedToWorkspace;
}

/** POST /api/tab/close: the tab and every pane in it; a workspace's last tab takes the workspace with it. */
export async function closeTab(tabId: string, machineId = "local"): Promise<void> {
  await sendJson(machinePath(machineId, "tab/close"), "POST", { tab_id: tabId });
}

export async function renameWorkspace(workspaceId: string, label: string, machineId = "local"): Promise<void> {
  await sendJson(machinePath(machineId, "workspace/rename"), "POST", { workspace_id: workspaceId, label });
}

export async function moveWorkspace(workspaceId: string, insertIndex: number, machineId = "local"): Promise<WorkspaceMoved> {
  const response = await sendJson(machinePath(machineId, "workspace/move"), "POST", { workspace_id: workspaceId, insert_index: insertIndex });
  return (await response.json().catch(() => ({ ok: true }))) as WorkspaceMoved;
}

/** closeGroup takes the repository's open worktree workspaces with it; herdr refuses to close over them otherwise. */
export async function closeWorkspace(workspaceId: string, machineId = "local", closeGroup = false): Promise<void> {
  await sendJson(machinePath(machineId, "workspace/close"), "POST", { workspace_id: workspaceId, ...(closeGroup ? { close_group: true } : {}) });
}

export async function removeWorktree(request: RemoveWorktreeRequest, machineId = "local"): Promise<WorktreeRemoved> {
  const response = await sendJson(machinePath(machineId, "worktree/remove"), "POST", request);
  return (await response.json()) as WorktreeRemoved;
}
