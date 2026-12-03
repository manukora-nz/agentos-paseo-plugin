import { realpath } from "node:fs/promises";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { identityToken } from "./server/google";
import { measureStorage } from "./server/storage";
import { keepInboxFresh } from "./server/inbox";
import { loadService, refreshSource, teamKeys } from "./server/source";
import { bundledRepo, bundleFile, exists, loadState, serviceFile } from "./server/util";
import {
  applyUpdates,
  checkUpdates,
  checkStorage,
  getRestart,
  getStatus,
  runStep,
  sendReport,
  skipStep,
} from "./shared/contracts";
import {
  currentFolder,
  report,
  restartView,
  runAction,
  setSkip,
  status,
  updatesApply,
  updatesCheck,
  type Paseo,
} from "./server/engine";

export default function contribute(server: PluginServerContext) {
  server.handle(checkStorage, async () => {
    try {
      return { text: await measureStorage(await currentFolder()) };
    } catch {
      throw new Error("Could not read AgentOS storage.");
    }
  });
  server.handle(getStatus, ({ refresh }) => status(refresh));
  server.handle(getRestart, async () => {
    const view = await restartView();
    return { needed: view.needed, names: view.names, now: view.now };
  });
  server.handle(runStep, ({ stepId, values, operationId }, { paseo }) =>
    runAction(paseo as unknown as Paseo, stepId, values, operationId),
  );
  server.handle(skipStep, ({ stepId, skipped }) => setSkip(stepId, skipped));
  server.handle(sendReport, ({ text }, { paseo }) => report(paseo as unknown as Paseo, text));
  server.handle(checkUpdates, () => updatesCheck());
  server.handle(applyUpdates, () => updatesApply());
  server.before("agent.session_open", async ({ request }) => {
    const env: Record<string, string> = { ...request.env };
    // The service release belongs to the standalone installation's selected folder.
    // A second checkout, or the developer plugin, must keep its own update route.
    const selected = (await loadState()).folder;
    const selectedPath = selected ? await realpath(selected).catch(() => undefined) : undefined;
    const cwd = selectedPath ? await realpath(request.cwd).catch(() => undefined) : undefined;
    const managed = cwd && selectedPath && path.relative(selectedPath, cwd) === "" && await bundledRepo().catch(() => undefined) === null;
    if (managed) {
      await Promise.race([refreshSource(), new Promise((resolve) => setTimeout(resolve, 20000).unref?.())]);
      if (await exists(bundleFile())) env.AGENTOS_UPDATE_SOURCE = bundleFile();
    } else if (env.AGENTOS_UPDATE_SOURCE === bundleFile()) {
      delete env.AGENTOS_UPDATE_SOURCE;
    }
    if (await exists(serviceFile())) {
      env.AGENTOS_SERVICE_FILE = serviceFile();
      // A signed-in person's ID token (at least 10 minutes left), so /report in chat files under them.
      const clientId = (await loadService())?.identity?.clientId;
      const token = clientId ? await identityToken(clientId) : "";
      if (token) env.AGENTOS_IDENTITY_TOKEN = token;
      // The person's team keys (transcription, and Xero or n8n by role) reach this session only,
      // in memory. Tools read them through run-with-env, which keeps a value already set. A key
      // the person set in .env by hand still wins.
      const team = token ? await teamKeys(true) : null;
      if (team) {
        for (const [name, value] of Object.entries(team.keys)) {
          if (typeof value === "string" && !(name in request.env)) env[name] = value;
        }
        env.AGENTOS_KEYS_PROVIDED = Object.keys(team.keys).join(",");
      }
    }
    return { ...request, env };
  });
  // "Shared with you" in the Skills library: refreshed every 15 minutes in the background.
  const stopInbox = keepInboxFresh();
  return () => {
    stopInbox();
  };
}
