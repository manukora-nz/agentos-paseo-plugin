import type { Step } from "./contracts";

const optionalReasons: Record<string, string> = {
  google: "Signing in puts your name on the reports you file.",
  theme: "Use Manukora colours in Paseo.",
  onepassword: "Give AgentOS access to the vault used by transcription and your role's tools.",
  "shared-keys": "Connect the services that supply transcription and tools for your role.",
  voice: "Add screenshots from Loom recordings to your walkthroughs.",
  "slack-drafts": "Review replies in your own Slack Drafts before sending.",
  "role-tools": "Use the additional tools selected for your role during onboarding.",
  codex: "Use your AgentOS workspace from Codex as well as Claude.",
  "tune-up": "Run maintenance and check for updates automatically.",
  "where-to-start": "Find out when to open a workspace or start another chat.",
  audit: "See which connections and tools still need attention.",
};

export function optionalReason(step: Step) {
  if (step.id === "google" && !step.skippable) return undefined;
  return optionalReasons[step.id];
}

export function setupSummary(steps: Step[], restartNeeded: boolean) {
  if (!steps.length) return "Checking your setup...";
  let required = 0;
  let optional = 0;
  let deferred = 0;
  for (const step of steps) {
    if (step.status === "done") continue;
    if (step.status === "skipped") {
      if (!optionalReason(step)) deferred++;
      continue;
    }
    if (optionalReason(step)) optional++;
    else required++;
  }
  if (!required && !optional && !deferred) {
    return restartNeeded ? "Restart Paseo to finish setup." : "All required steps done.";
  }
  const requiredText = required
    ? `${required} required ${required === 1 ? "step" : "steps"} left.`
    : deferred ? "Required setup is unfinished." : "All required steps done.";
  const optionalText = optional ? ` ${optional} optional ${optional === 1 ? "step" : "steps"} left.` : "";
  const deferredText = deferred ? ` ${deferred} required ${deferred === 1 ? "step" : "steps"} deferred.` : "";
  return requiredText + optionalText + deferredText;
}

export const newFolderInputs: Step["inputs"] = [
  { key: "name", label: "Your full name (first and last)", secret: false, value: "" },
  { key: "email", label: "Your work email", secret: false, value: "" },
];

// A detected existing folder only needs its path. Keep the new-folder route available if
// the person deliberately replaces that path on the same card.
export function setupInputs(step: Step, enteredFolder?: string) {
  const pathInput = step.inputs.find(input => input.key === "folder");
  if (step.id === "folder" && step.inputs.length === 1 && pathInput && enteredFolder?.trim() && enteredFolder.trim() !== pathInput.value) {
    return [...step.inputs, ...newFolderInputs];
  }
  return step.inputs;
}
