import { createContext, useContext, useMemo } from "react";
import * as api from "./api.ts";
import * as workspaceApi from "./api/workspaces.ts";
import * as fileApi from "./api/files.ts";
import type { HerdrIdentity } from "../../../../packages/protocol/machines.ts";
import type { CreateWorktreeRequest, OpenWorktreeRequest, PaneDirection, PluginActionRequest, RemoveWorktreeRequest, SessionHistoryAgent, SessionResumeRequest, SplitPaneDirection } from "../../../../packages/protocol/protocol.ts";
import type { ZoomMode } from "./layoutMap.ts";
import { ReorderCoordinator } from "./workspaceOrder.ts";
export const MachineContext = createContext("local");
export const useMachineId = () => useContext(MachineContext);
/**
 * Which layout calls a PC's herdr answers, so the components offer only those, as VS Code's `when`
 * clauses leave a command out of its menus where it cannot run: renaming workspaces and tabs,
 * splitting a pane, moving a one-pane tab to another workspace, `arrange` for the rest (reordering,
 * swap, zoom, resize, pane names) and the worktree actions. herdr's TUI server answers all of them;
 * herdr-core (packages/protocol/machines.ts HerdrIdentity.runtime) only as its `layout` says. App provides it per PC beside MachineContext (the selected PC, each half of
 * the split view, each PC's sidebar); everything outside App, as for herdr's own TUI server.
 */
export interface LayoutOffer { rename: boolean; split: boolean; move: boolean; arrange: boolean; worktrees: boolean }
export const FULL_LAYOUT: LayoutOffer = Object.freeze({ rename: true, split: true, move: true, arrange: true, worktrees: true });
const NO_LAYOUT: LayoutOffer = Object.freeze({ rename: false, split: false, move: false, arrange: false, worktrees: false });
const coreOffers = new Map<string, LayoutOffer>();
export const AppLayoutContext = createContext<LayoutOffer>(FULL_LAYOUT);
export const useAppLayout = () => useContext(AppLayoutContext);
export const appLayoutOf = (herdr: HerdrIdentity | undefined): LayoutOffer => {
  if (herdr === undefined) return NO_LAYOUT;
  if (herdr.runtime !== "herdr-core") return FULL_LAYOUT;
  const { rename = false, split = false, move = false, arrange = false, worktrees = false } = herdr.layout ?? {};
  const key = `${rename}:${split}:${move}:${arrange}:${worktrees}`;
  let offer = coreOffers.get(key);
  if (!offer) coreOffers.set(key, offer = Object.freeze({ rename, split, move, arrange, worktrees }));
  return offer;
};
export const ReorderContext = createContext(new ReorderCoordinator());
export const useReorderCoordinator = () => useContext(ReorderContext);
export function useMachineApi() {
  const id = useMachineId();
  return useMemo(() => ({
    fetchPaneTranscript: (pane: string, lines: number, signal?: AbortSignal) => api.fetchPaneTranscript(pane, lines, id, signal),
    fetchPaneConversation: (pane: string, page?: api.ConversationPageQuery) => api.fetchPaneConversation(pane, id, page),
    peekPaneConversation: (pane: string, prompts?: number) => api.peekPaneConversation(pane, id, prompts),
    searchPaneConversation: (pane: string, query: string, page?: Parameters<typeof api.searchPaneConversation>[3]) => api.searchPaneConversation(pane, query, id, page),
    fetchPanePrompt: (pane: string) => api.fetchPanePrompt(pane, id),
    fetchPanePromptState: (pane: string, signal?: AbortSignal) => api.fetchPanePromptState(pane, id, signal),
    answerPanePrompt: (answer: Parameters<typeof api.answerPanePrompt>[0]) => api.answerPanePrompt(answer, id),
    uploadPaneImage: (pane: string, image: Blob) => api.uploadPaneImage(pane, image, id),
    fetchPaneCommands: (pane: string) => api.fetchPaneCommands(pane, id),
    fetchAgentCommands: (agent: string, cwd: string | null) => api.fetchAgentCommands(agent, cwd, id),
    fetchPaneFiles: (pane: string, query: string, limit = 20) => api.fetchPaneFiles(pane, query, limit, id),
    fetchPaneDocuments: (pane: string, signal?: AbortSignal) => api.fetchPaneDocuments(pane, id, signal),
    findPane: (request: Parameters<typeof api.findPane>[0]) => api.findPane(request, id),
    fetchPaneScroll: (pane: string) => api.fetchPaneScroll(pane, id),
    scrollPane: (pane: string, offset: number) => api.scrollPane(pane, offset, id),
    fetchPaneOmoActivity: (pane: string) => api.fetchPaneOmoActivity(pane, id),
    fetchPaneBackgroundAgent: (pane: string, agent: string) => api.fetchPaneBackgroundAgent(pane, agent, id),
    fetchPanePlan: (pane: string) => api.fetchPanePlan(pane, id),
    fetchPaneArtifacts: (pane: string) => api.fetchPaneArtifacts(pane, id),
    fetchPaneBtw: (pane: string, signal?: AbortSignal) => api.fetchPaneBtw(pane, id, signal),
    askSideQuestion: (pane: string, question: string, signal?: AbortSignal, thread?: string) => api.askSideQuestion(pane, question, id, signal, thread),
    closeSideQuestion: (thread: string) => api.closeSideQuestion(thread, id),
    fetchPaneModel: (pane: string, signal?: AbortSignal) => api.fetchPaneModel(pane, id, signal),
    fetchAgentModels: (agent: string, signal?: AbortSignal, again?: boolean) => api.fetchAgentModels(agent, id, signal, again),
    changePaneModel: (change: Parameters<typeof api.changePaneModel>[0]) => api.changePaneModel(change, id),
    closePane: (pane: string) => api.closePane(pane, id),
    focusPane: (pane: string) => api.focusPane(pane, id),
    closeWorkspace: (workspace: string, closeGroup = false) => workspaceApi.closeWorkspace(workspace, id, closeGroup),
    createWorktree: (request: CreateWorktreeRequest) => workspaceApi.createWorktree(request, id),
    listWorktrees: (workspace: string) => workspaceApi.listWorktrees(workspace, id),
    readWorktreeInventory: (workspaces: readonly string[]) => workspaceApi.readWorktreeInventory(workspaces, id),
    openWorktree: (request: OpenWorktreeRequest) => workspaceApi.openWorktree(request, id),
    removeWorktree: (request: RemoveWorktreeRequest) => workspaceApi.removeWorktree(request, id),
    renamePane: (pane: string, label: string) => api.renamePane(pane, label, id),
    renameAgent: (pane: string, name: string | null) => api.renameAgent(pane, name, id),
    splitPane: (pane: string, direction: SplitPaneDirection, focus = false) => api.splitPane(pane, direction, focus, id),
    zoomPane: (pane: string, mode: ZoomMode) => api.zoomPane(pane, mode, id),
    swapPane: (pane: string, direction: PaneDirection) => api.swapPane(pane, direction, id),
    swapPaneWith: (pane: string, target: string) => api.swapPaneWith(pane, target, id),
    movePaneBeside: (pane: string, target: string, side: PaneDirection) => api.movePaneBeside(pane, target, side, id),
    setSplitRatio: (tab: string, path: boolean[], ratio: number) => api.setSplitRatio(tab, path, ratio, id),
    resizePane: (pane: string, direction: PaneDirection) => api.resizePane(pane, direction, id),
    clearPane: (pane: string) => api.clearPane(pane, id),
    renameWorkspace: (workspace: string, label: string) => workspaceApi.renameWorkspace(workspace, label, id),
    moveWorkspace: (workspace: string, index: number) => workspaceApi.moveWorkspace(workspace, index, id),
    fetchAgentKinds: () => api.fetchAgentKinds(id),
    fetchIntegrations: () => api.fetchIntegrations(id),
    fetchDirectories: (path: string, hidden: boolean, files = false, pane: string | null = null) => fileApi.fetchDirectories(path, hidden, id, files, pane),
    createDirectory: (path: string, name: string) => fileApi.createDirectory(path, name, id),
    fetchFileInfo: (path: string, pane: string | null) => fileApi.fetchFileInfo(path, pane, id),
    fileUrl: (path: string, pane: string | null, download = false) => fileApi.fileUrl(path, pane, id, download),
    fetchEditableText: (path: string, pane: string) => fileApi.fetchEditableText(path, pane, id),
    saveEditableText: (request: Parameters<typeof fileApi.saveEditableText>[0]) => fileApi.saveEditableText(request, id),
    fetchRepoDiffFiles: (query: fileApi.RepoDiffQuery) => fileApi.fetchRepoDiffFiles(query, id),
    fetchRepoDiffFile: (query: fileApi.RepoDiffQuery, path: string, oldPath: string | null) => fileApi.fetchRepoDiffFile(query, path, oldPath, id),
    fetchRepoDiffRefs: (query: Pick<fileApi.RepoDiffQuery, "paneId" | "directory">) => fileApi.fetchRepoDiffRefs(query, id),
    fetchPullRequest: (target: fileApi.PullRequestTarget) => fileApi.fetchPullRequest(target, id),
    fetchPullRequestLog: (target: fileApi.PullRequestTarget, jobId: string, host: string) => fileApi.fetchPullRequestLog(target, jobId, host, id),
    mergePullRequest: (target: fileApi.PullRequestTarget, merge: Parameters<typeof fileApi.mergePullRequest>[1]) => fileApi.mergePullRequest(target, merge, id),
    createWorkspace: (request: api.CreateWorkspaceRequest) => workspaceApi.createWorkspace(request, id),
    createTab: (request: api.CreateTabRequest) => workspaceApi.createTab(request, id),
    fetchSessionHistory: (workspace: string, agent: SessionHistoryAgent, pane: string | null = null) => workspaceApi.fetchSessionHistory(workspace, agent, id, pane),
    resumeSession: (request: SessionResumeRequest) => workspaceApi.resumeSession(request, id),
    sessionHistoryOffered: () => workspaceApi.sessionHistoryOffered(id),
    renameTab: (tab: string, label: string) => workspaceApi.renameTab(tab, label, id),
    closeTab: (tab: string) => workspaceApi.closeTab(tab, id),
    moveTab: (tab: string, index: number) => workspaceApi.moveTab(tab, index, id),
    moveTabToWorkspace: (tab: string, workspace: string) => workspaceApi.moveTabToWorkspace(tab, workspace, id),
    fetchPluginActions: () => api.fetchPluginActions(id),
    runPluginAction: (request: PluginActionRequest) => api.runPluginAction(request, id),
    fetchPluginActionStatus: (pluginId: string, logId: string) => api.fetchPluginActionStatus(pluginId, logId, id),
  }), [id]);
}
