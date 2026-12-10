/** A PC's files over HTTP: reading and saving them, project icons, and a repository's diff and pull requests. */
import { apiFetch } from "../api-request-id.ts";
import type { PullRequestCheckLog, PullRequestMergeRequest, PullRequestView } from "../../../../../packages/protocol/pull-request.ts";
import type { EditableText, TextSaved, TextSaveRequest } from "../../../../../packages/protocol/files.ts";
import { machinePath } from "../../../../../packages/protocol/machines.ts";
import type { DirectoryCreated, DirectoryListing, FileInfo, RepoBranchComparison, RepoDiffFileList, RepoDiffFilePatch, RepoDiffRefs, RepoDiffScope, ProjectFavicon } from "../../../../../packages/protocol/protocol.ts";
import { getJson, sendJson, errorFrom } from "../api.ts";

export async function fetchDirectories(path: string, hidden: boolean, machineId = "local", files = false, paneId: string | null = null): Promise<DirectoryListing> {
  const query = new URLSearchParams({ path, ...(hidden ? { hidden: "1" } : {}), ...(files ? { files: "1" } : {}), ...(paneId ? { pane_id: paneId } : {}) });
  return getJson<DirectoryListing>(machinePath(machineId, `workspace/directories?${query.toString()}`));
}

export async function createDirectory(path: string, name: string, machineId = "local"): Promise<DirectoryCreated> {
  const response = await sendJson(machinePath(machineId, "workspace/directories"), "POST", { path, name });
  return (await response.json()) as DirectoryCreated;
}

function fileQuery(path: string, paneId: string | null): string {
  return new URLSearchParams({ path, ...(paneId ? { pane_id: paneId } : {}) }).toString();
}

export async function fetchFileInfo(path: string, paneId: string | null, machineId = "local"): Promise<FileInfo | { candidates: string[] }> {
  const url = machinePath(machineId, `fs/stat?${fileQuery(path, paneId)}`);
  const response = await apiFetch(url);
  if (response.status === 409) {
    const body = (await response.json().catch(() => null)) as { error?: { candidates?: unknown } } | null;
    if (Array.isArray(body?.error?.candidates)) return { candidates: body.error.candidates.map(String) };
  }
  if (!response.ok) throw await errorFrom(url, response);
  return (await response.json()) as FileInfo;
}

export async function fetchEditableText(path: string, paneId: string, machineId = "local"): Promise<EditableText> {
  return getJson<EditableText>(machinePath(machineId, `fs/text?${fileQuery(path, paneId)}`), { cache: "no-store" });
}

export async function saveEditableText(request: TextSaveRequest, machineId = "local"): Promise<TextSaved> {
  return (await (await sendJson(machinePath(machineId, "fs/text"), "PUT", request)).json()) as TextSaved;
}

export async function fetchProjectFavicon(root: string, machineId = "local"): Promise<FileInfo | null> {
  return (await getJson<ProjectFavicon>(projectFaviconUrl(root, machineId))).icon;
}

export function projectFaviconUrl(root: string, machineId = "local"): string {
  return machinePath(machineId, `fs/favicon?${new URLSearchParams({ root }).toString()}`);
}

export function fileUrl(path: string, paneId: string | null, machineId = "local", download = false): string {
  return machinePath(machineId, `fs/file?${fileQuery(path, paneId)}${download ? "&download=1" : ""}`);
}

export interface RepoDiffQuery {
  paneId: string | null;
  directory: string | null;
  scope: RepoDiffScope;
  base: string | null;
  head: string | null;
  comparison: RepoBranchComparison | null;
}

function repoDiffQuery(query: RepoDiffQuery): URLSearchParams {
  const pinned = query.scope === "branch" && query.comparison !== null;
  return new URLSearchParams({
    ...(query.paneId ? { pane_id: query.paneId } : {}),
    ...(query.directory ? { directory: query.directory } : {}),
    scope: query.scope,
    ...((query.scope === "commit" || query.scope === "branch") && !pinned && query.base ? { base: query.base } : {}),
    ...(query.scope === "commit" && query.head ? { head: query.head } : {}),
    ...(pinned ? { comparison: JSON.stringify(query.comparison) } : {}),
  });
}

export async function fetchRepoDiffRefs(query: Pick<RepoDiffQuery, "paneId" | "directory">, machineId = "local"): Promise<RepoDiffRefs> {
  const params = new URLSearchParams({ ...(query.paneId ? { pane_id: query.paneId } : {}), ...(query.directory ? { directory: query.directory } : {}) });
  return getJson<RepoDiffRefs>(machinePath(machineId, `workspace/diff/refs?${params.toString()}`));
}

export async function fetchRepoDiffFiles(query: RepoDiffQuery, machineId = "local"): Promise<RepoDiffFileList> {
  return getJson<RepoDiffFileList>(machinePath(machineId, `workspace/diff/files?${repoDiffQuery(query).toString()}`));
}

export async function fetchRepoDiffFile(query: RepoDiffQuery, path: string, oldPath: string | null, machineId = "local"): Promise<RepoDiffFilePatch> {
  const params = repoDiffQuery(query);
  params.set("path", path);
  if (oldPath !== null) params.set("old_path", oldPath);
  return getJson<RepoDiffFilePatch>(machinePath(machineId, `workspace/diff/file?${params.toString()}`));
}

export interface PullRequestTarget { paneId: string | null; directory: string | null }

function pullRequestParams(target: PullRequestTarget): URLSearchParams {
  return new URLSearchParams({ ...(target.paneId ? { pane_id: target.paneId } : {}), ...(target.directory ? { directory: target.directory } : {}) });
}

export async function fetchPullRequest(target: PullRequestTarget, machineId = "local"): Promise<PullRequestView> {
  return getJson<PullRequestView>(machinePath(machineId, `workspace/pr?${pullRequestParams(target).toString()}`));
}

export async function fetchPullRequestLog(target: PullRequestTarget, jobId: string, host: string, machineId = "local"): Promise<PullRequestCheckLog> {
  const params = pullRequestParams(target);
  params.set("job_id", jobId);
  params.set("host", host);
  return getJson<PullRequestCheckLog>(machinePath(machineId, `workspace/pr/log?${params.toString()}`));
}

/** POST /api/workspace/pr/merge: merges the pull request at the head it was read at, with the method shown. */
export async function mergePullRequest(target: PullRequestTarget, merge: Pick<PullRequestMergeRequest, "number" | "head_oid" | "base_ref" | "method">, machineId = "local"): Promise<void> {
  await sendJson(machinePath(machineId, "workspace/pr/merge"), "POST", { ...(target.paneId ? { pane_id: target.paneId } : {}), ...(target.directory ? { directory: target.directory } : {}), ...merge } satisfies PullRequestMergeRequest);
}
