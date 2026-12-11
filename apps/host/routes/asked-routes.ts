import { createAgentModelsHandler } from "../panes/agent-models.ts";
import type { AgentDetector } from "../panes/agent-catalog-detect.ts";
import { AGENT_CATALOG, catalogPlatform } from "../../../packages/protocol/agent-catalog.ts";
import { handleAgentsRequest } from "./agents-routes.ts";
import { handleAgentCatalogRequest } from "./agent-catalog-routes.ts";
import { handleIntegrationsRequest } from "./integrations-routes.ts";
import { handleFileRequest } from "./file-routes.ts";
import { handleWorkspaceRequest } from "./workspace-routes.ts";
import { handlePluginRequest } from "./plugin-routes.ts";
import { handlePaneRequest } from "./pane-routes.ts";
import { handleTasksRequest } from "./tasks-routes.ts";
import { BACKGROUND_AGENT_PATH, handleBackgroundAgentRequest } from "../panes/background-agent.ts";
import { agentPrompt, paneGet } from "../herdr/client.ts";
import { handlePlanRequest } from "./plan-routes.ts";
import { handleArtifactsRequest } from "../agents/claude/claude-artifacts.ts";
import { handleBtwRequest } from "../agents/omp/omp-btw.ts";
import { paneTranscript } from "../panes/transcript-paths.ts";
import { ConversationNotStarted, ConversationUnavailable } from "../agents/common/conversation-shared.ts";
import { catalogLocate, handleSideQuestionRequest } from "../panes/side-question.ts";
import { paneContext } from "../agents/common/pane-context.ts";
import { handleSessionHistoryRequest, handleSessionResumeRequest, SESSION_HISTORY_PATH, SESSION_RESUME_PATH } from "./session-history-routes.ts";
import { setRequestRoute } from "../platform/http.ts";
import { errorResponse } from "../herdr/worded-errors.ts";
import type { PromptRequestOptions } from "../panes/prompt-read.ts";
import { confirmClaudeModelSwitch, handlePromptRequest } from "../panes/prompt.ts";
import { handlePaneModelRequest, paneModelControl } from "../panes/pane-model.ts";
import { terminalModelReason } from "../pane-models/terminal-model.ts";
import { AGENT_MODELS_PATH } from "../../../packages/protocol/agent-models.ts";
import { AGENT_MODEL_PROBE_MS } from "../panes/agent-model-probe.ts";
import { NO_ROUTE, type RouteAnswer, type RouteRequest } from "./route-request.ts";

/** one handler for the server's life, so the lists it keeps outlive a request; binaries found as the agent catalog finds them */
let agentModels: ReturnType<typeof createAgentModelsHandler> | null = null;
function agentModelsHandler(detector: AgentDetector): ReturnType<typeof createAgentModelsHandler> {
  const platform = catalogPlatform(process.platform);
  agentModels ??= createAgentModelsHandler((agent, binary) => detector.executable(binary,
    platform === null ? [] : AGENT_CATALOG.find((entry) => entry.id === agent)?.detect.install_dirs?.[platform] ?? [], platform));
  return agentModels;
}

/** The handlers asked in turn, each answering only the paths it knows, with the routes between them. */
export async function askedRoutes(route: RouteRequest): Promise<RouteAnswer> {
  const { request, url, pathname, ctx, access, bridgeAuthorized, forwarded, requestHost, client, readOnly } = route;
  const { options, shellAgents, agentDetector, agentOffered, agentInstaller, openCodeState, approvals, piReader, orderSequence } = ctx.services;
  const { serialize, settleAfterTyping, personTyped, machines, broadcastAll, queueFirstMessage, askFirstMessage } = ctx.services.core;
  // A PC proxy sends its full token for watchers too, with an opt-out from profile refresh.
  const checkAgentProfile = !readOnly && url.searchParams.get("profile-recheck") !== "0";
  const agentsResponse = await handleAgentsRequest(request, pathname, shellAgents, (kind) => agentOffered(kind, checkAgentProfile));
  if (agentsResponse) return agentsResponse;

  const installResponse = await agentInstaller.handle(request, pathname);
  if (installResponse) return installResponse;
  const catalogResponse = await handleAgentCatalogRequest(request, pathname, agentDetector, undefined, readOnly, checkAgentProfile);
  if (catalogResponse) return catalogResponse;

  const integrationsResponse = await handleIntegrationsRequest(request, pathname);
  if (integrationsResponse) return integrationsResponse;

  const filesResponse = await handleFileRequest(request, url, pathname, { bridgeAuthorized, requestHost, forwarded, client, access });
  if (filesResponse) return filesResponse;

  const workspaceResponse = await handleWorkspaceRequest(request, url, pathname, ctx, broadcastAll, { ask: askFirstMessage, queue: queueFirstMessage }, () => {
    const receipt = orderSequence.moved();
    void machines?.refreshLocal();
    return receipt;
  }, shellAgents, options.localFiles !== false);
  if (workspaceResponse) return workspaceResponse;

  const pluginResponse = await handlePluginRequest(request, url, pathname, options);
  if (pluginResponse) return pluginResponse;

  const paneResponse = await handlePaneRequest(request, url, pathname, { ...options, approvals, serialize, settleAfterTyping, personTyped });
  if (paneResponse) return paneResponse;

  const { omo, gjc, claudeAgents, opencodeAgents, taskAgents, plans } = ctx.services.core.readPaneServices();
  const tasksResponse = await handleTasksRequest(request, url, pathname, { omo, claudeAgents, opencodeAgents, taskAgents, gjc });
  if (tasksResponse) return tasksResponse;

  // a GET a watching device may make on purpose: a subagent's prose and tool-call arguments (which can carry file
  // contents) are what the live conversation already shows it of the agents of this pane
  if (pathname === BACKGROUND_AGENT_PATH) {
    return handleBackgroundAgentRequest(request, url, { paneGet, omoPane: (paneId) => omo.sessionOf(paneId) !== null, claudeAgents, opencodeAgents, read: options.backgroundAgentRead });
  }

  const planResponse = await handlePlanRequest(request, url, pathname, { omo, claudeAgents, plans });
  if (planResponse) return planResponse;

  const artifactsResponse = await handleArtifactsRequest(request, url, pathname, { claudeAgents });
  if (artifactsResponse) return artifactsResponse;

  const btwResponse = await handleBtwRequest(request, url, pathname, {
    transcript: (paneId) => paneTranscript(paneId, options.codexHome, undefined, options.devinDbPath, options.opencodeDb, options.hermesHome, options.grokHome, options.museData).then(
      (found) => found.source === "omp-transcript" ? found.path : null,
      (error: unknown) => { if (error instanceof ConversationUnavailable) return null; throw error; },
    ),
  });
  if (btwResponse) return btwResponse;

  const sideQuestionResponse = await handleSideQuestionRequest(request, pathname, {
    pane: (paneId) => paneContext(paneId),
    transcript: (paneId) => paneTranscript(paneId, options.codexHome, undefined, options.devinDbPath, options.opencodeDb, options.hermesHome, options.grokHome, options.museData).catch(
      (error: unknown) => { if (error instanceof ConversationUnavailable || error instanceof ConversationNotStarted) return null; throw error; },
    ),
    codexHome: options.codexHome,
    terminal: {
      prompt: async (paneId, text, session) => {
        // a /btw waiting its turn is typed only into the agy conversation it was asked about
        const now = await paneTranscript(paneId, options.codexHome).catch(() => null);
        if (now?.source !== "agy-transcript" || !("agy" in now) || now.agy?.session !== session) throw new Error("the pane no longer runs that agy conversation");
        await agentPrompt(paneId, text);
      },
    },
    holdOpen: (seconds) => ctx.timeout(request, seconds),
    locate: catalogLocate(agentDetector),
  });
  if (sideQuestionResponse) return sideQuestionResponse;

  if (pathname === SESSION_HISTORY_PATH) {
    setRequestRoute(SESSION_HISTORY_PATH);
    return handleSessionHistoryRequest(request, url, { readOnly, stores: { codexHome: options.codexHome, opencodeDb: options.opencodeDb, hermesHome: options.hermesHome, piReader } });
  }

  if (pathname === SESSION_RESUME_PATH) {
    setRequestRoute(SESSION_RESUME_PATH);
    // agent.start can legitimately take a minute; Bun's default idle timeout is shorter
    return handleSessionResumeRequest(request, { readOnly, stores: { codexHome: options.codexHome, opencodeDb: options.opencodeDb, hermesHome: options.hermesHome }, holdOpen: (seconds) => ctx.timeout(request, seconds) });
  }

  const promptOptions = (): PromptRequestOptions => ({ serialize, codexHome: options.codexHome, claudeTranscript: (paneId) => claudeAgents.sessionOf(paneId)?.path ?? null, readOnly, openCodeStateDir: options.openCodeStateDir, openCodeState, approvals, ...(options.telemetry ? { onAnswering: (paneId: string) => options.telemetry!.answering(paneId) } : {}) });
  const modelResponse = await handlePaneModelRequest(request, url, pathname, { control: (paneId) => paneModelControl(paneId,
    (id, label, card) => confirmClaudeModelSwitch({ paneId: id, label, card, signal: request.signal }, promptOptions())), readOnly,
    inTerminal: (paneId) => terminalModelReason(paneId) });
  if (modelResponse) return modelResponse;

  if (pathname === AGENT_MODELS_PATH) {
    ctx.timeout(request, AGENT_MODEL_PROBE_MS / 1_000 + 5);
    return agentModelsHandler(agentDetector)(request, url);
  }

  if (pathname.startsWith("/api/pane/prompt")) {
    try {
      const response = await handlePromptRequest(request, url, promptOptions());
      if (response) return response;
    } catch (error) {
      return errorResponse(error);
    }
  }
  return NO_ROUTE;
}
