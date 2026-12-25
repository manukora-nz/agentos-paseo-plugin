// Where AgentOS comes from when the plugin is installed on its own (staff): the company service.
// The plugin holds no company content; it downloads the AgentOS release as a Git bundle.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { identityToken, signedInEmail, signOut, type IdentityConfig } from "./google";
import { bundleFile, exists, lastLines, run, serviceFile, sourceDir, stateDir } from "./util";

export interface Service {
  url: string;
  key: string;
  // Present when the service asks for per-person Google sign-in.
  identity?: IdentityConfig | null;
}

export class IdentityRequired extends Error {}

let lastCheck = 0;
const CHECK_EVERY_MS = 60 * 60 * 1000;

export async function loadService(): Promise<Service | null> {
  try {
    const parsed = JSON.parse(await readFile(serviceFile(), "utf8")) as Service;
    // The key is optional when the service lets people connect with Google sign-in alone.
    return parsed.url ? { ...parsed, key: parsed.key ?? "" } : null;
  } catch {
    return null;
  }
}

async function saveService(service: Service) {
  await mkdir(stateDir(), { recursive: true });
  const tmp = `${serviceFile()}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(service), { mode: 0o600 });
  await rename(tmp, serviceFile());
  await chmod(serviceFile(), 0o600);
}

export function normaliseUrl(value: string) {
  const url = new URL(value.trim());
  if (url.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(url.hostname)) {
    throw new Error("The service address must start with https://.");
  }
  return url.toString().replace(/\/$/, "");
}

async function headers(service: Service): Promise<Record<string, string>> {
  const out: Record<string, string> = service.key ? { Authorization: `Bearer ${service.key}` } : {};
  if (service.identity) {
    const token = await identityToken(service.identity.clientId);
    if (token) out["X-AgentOS-Identity"] = token;
  }
  return out;
}

async function refusal(res: Response) {
  const data = (await res.clone().json().catch(() => ({}))) as { code?: string; error?: string };
  if (data.code === "identity_required") return new IdentityRequired("Sign in with your Manukora Google account first.");
  if (data.code === "revoked") return new Error(data.error || "Your AgentOS access was turned off. Ask AI & Systems.");
  if (res.status === 401) return new Error("That access key was not accepted. Copy it again from 1Password.");
  return null;
}

async function call(service: Service, route: string, timeoutMs = 120000) {
  const sent = await headers(service);
  const res = await fetch(`${service.url}${route}`, {
    headers: sent,
    signal: (AbortSignal as unknown as { timeout(ms: number): AbortSignal }).timeout(timeoutMs),
  });
  const refused = await refusal(res);
  // The service rejected the saved sign-in: forget it, so the screen asks for a fresh one.
  if (refused instanceof IdentityRequired && sent["X-AgentOS-Identity"]) await signOut(sent["X-AgentOS-Identity"]);
  if (refused) throw refused;
  if (!res.ok) throw new Error(`The Manukora service answered ${res.status}. Try again, or tell AI & Systems.`);
  return res;
}

async function sourceHead() {
  if (!(await exists(path.join(sourceDir(), ".git")))) return "";
  return (await run("git", ["-C", sourceDir(), "rev-parse", "HEAD"])).out.split("\n")[0]?.trim() ?? "";
}

// An interrupted install can leave a populated folder that Git cannot clone into.
export async function sourceCacheRecovery(): Promise<string | null> {
  const dir = sourceDir();
  try {
    if (!(await lstat(dir)).isDirectory() || await exists(path.join(dir, ".git"))) return null;
    if ((await readdir(dir)).length === 0) return null;
    return `Move the setup cache folder "${dir}" to a backup location, then press Check again. Setup will download a fresh copy.`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// Only a standalone setup's private source clone is repairable. Never follow an
// aliased worktree or gitdir into another checkout.
async function checkSourceLocation() {
  for (const dir of [sourceDir(), path.join(sourceDir(), ".git")]) {
    try {
      if (!(await lstat(dir)).isDirectory()) throw new Error("The setup source is not a private cache directory. Check its location before repairing it.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const recovery = await sourceCacheRecovery();
  if (recovery) throw new Error(recovery);
  if (await exists(path.join(sourceDir(), ".git"))) {
    const top = await run("git", ["-C", sourceDir(), "rev-parse", "--show-toplevel"]);
    if (top.code !== 0 || path.relative(await realpath(sourceDir()), await realpath(top.out)) !== "") {
      throw new Error("The setup cache points to another working directory. Check its location before repairing it.");
    }
  }
}

async function repairTrackedSource() {
  const git = (args: string[]) => run("git", ["-C", sourceDir(), ...args], { timeoutMs: 300000 });
  const difference = await git(["diff", "--no-ext-diff", "--quiet", "HEAD", "--", "."]);
  if (difference.code === 0) return;
  if (difference.code !== 1) throw new Error("Could not verify the cached AgentOS files. Check again.");

  // Rebuild the index from HEAD so only release-owned paths are restored. Something
  // staged locally as an addition remains on disk as an untracked file.
  const reset = await git(["reset", "-q", "--mixed", "HEAD"]);
  if (reset.code !== 0) throw new Error("Could not repair the cached AgentOS index.");
  const obstructions = await git(["ls-files", "--killed"]);
  if (obstructions.code !== 0 || obstructions.out) {
    throw new Error("Untracked files may block repair of the setup cache. Move them aside before checking again.");
  }
  const restore = await git(["restore", "--worktree", "--", "."]);
  if (restore.code !== 0 || (await git(["diff", "--no-ext-diff", "--quiet", "HEAD", "--", "."])).code !== 0) {
    throw new Error("Could not restore the tracked AgentOS setup files. Check again.");
  }
}

async function bundleDigest(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

// Fetch into an empty object database. Fetching into the existing source could skip the
// pack entirely when it already contains the advertised commit, hiding a truncated pack.
async function validateBundle(file: string, sha: string) {
  const probe = path.join(stateDir(), `verify-${randomUUID()}.git`);
  try {
    const clone = await run("git", ["-c", "fetch.fsckObjects=true", "clone", "--bare", "-q", "--single-branch", "--branch", "main", file, probe], { timeoutMs: 300000 });
    if (clone.code === 0) {
      const head = await run("git", ["-C", probe, "rev-parse", "--verify", "refs/heads/main^{commit}"]);
      if (head.code === 0 && head.out.trim() === sha) return;
    }
    throw new Error("The AgentOS download was incomplete or did not match the assigned release. Check again.");
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
}

async function download(service: Service, sha: string) {
  const res = await call(service, "/v1/bundle");
  await mkdir(stateDir(), { recursive: true });
  const tmp = `${bundleFile()}.${randomUUID()}.tmp`;
  try {
    const data = Buffer.from(await res.arrayBuffer());
    await writeFile(tmp, data, { mode: 0o600 });
    await validateBundle(tmp, sha);
    const dir = sourceDir();
    if (!(await exists(path.join(dir, ".git")))) {
      // Git refuses a nonempty destination, preserving any files outside a checkout.
      const clone = await run("git", ["clone", "-q", "--branch", "main", tmp, dir], { timeoutMs: 300000 });
      if (clone.code !== 0) throw new Error(`Copying AgentOS did not finish: ${lastLines(clone.out)}`);
    } else if (await sourceHead() !== sha) {
      const fetched = await run("git", ["-C", dir, "fetch", "-q", tmp, "refs/heads/main"], { timeoutMs: 300000 });
      if (fetched.code !== 0) throw new Error(`Updating AgentOS did not finish: ${lastLines(fetched.out)}`);
      await repairTrackedSource();
      // Refuse the new release if checking it out would overwrite a local scratch file.
      const reset = await run("git", ["-C", dir, "checkout", "-q", "--no-overwrite-ignore", "-B", "main", sha]);
      if (reset.code !== 0) throw new Error(`Updating AgentOS did not finish: ${lastLines(reset.out)}`);
    }
    if (await sourceHead() !== sha) throw new Error("The cached AgentOS release differs from the service. Check again.");
    await rename(tmp, bundleFile());
    return createHash("sha256").update(data).digest("hex");
  } finally {
    await rm(tmp, { force: true });
  }
}

// Check the key and connect for the first time. Nothing is saved unless the key works. When the
// service asks for Google sign-in, the key is saved and the download waits for the sign-in.
export async function connect(url: string, key: string): Promise<"downloaded" | "needs-sign-in"> {
  const service: Service = { url: normaliseUrl(url), key: key.trim() };
  const config = (await (await call(service, "/v1/config")).json()) as { identity?: IdentityConfig | null; keyNeeded?: boolean };
  service.identity = config.identity ?? null;
  if (!service.key && config.keyNeeded !== false) throw new Error("Paste your AgentOS access key first.");
  if (service.identity?.required && !(await identityToken(service.identity.clientId))) {
    await saveService(service);
    return "needs-sign-in";
  }
  try {
    await checkRelease(service, true);
  } catch (error) {
    // A leftover or revoked sign-in: keep the accepted key and ask for a fresh sign-in.
    if (error instanceof IdentityRequired) {
      await saveService(service);
      return "needs-sign-in";
    }
    throw error;
  }
  await saveService(service);
  return "downloaded";
}

// Serialize the cache and its verification receipt across sign-in and background refreshes.
let releaseChecks: Promise<void> = Promise.resolve();
function checkRelease(service: Service, initial: boolean) {
  const next = releaseChecks.then(() => checkReleaseNow(service, initial));
  releaseChecks = next.catch(() => undefined);
  return next;
}

// Only cache the account-bound display hint. Never persist an arbitrary service response.
export function reviewReceipt(value: unknown) {
  if (!value || typeof value !== "object") return {};
  const {access, salt, subject} = value as Record<string, unknown>;
  if ((access !== "open" && access !== "status") ||
      typeof salt !== "string" || !/^[0-9a-f]{32}$/.test(salt) ||
      typeof subject !== "string" || !/^[0-9a-f]{64}$/.test(subject)) return {};
  return {review: {access, salt, subject}};
}

async function checkReleaseNow(service: Service, initial: boolean) {
  const release = (await (await call(service, "/v1/release", initial ? 120000 : 10000)).json()) as { sha?: string; review?: unknown };
  if (!release.sha || !/^[a-f0-9]{40}$/.test(release.sha)) throw new Error("The Manukora service did not say which release to use.");
  await checkSourceLocation();
  const file = path.join(stateDir(), "release-check.json");
  let digest: string | undefined;
  if (!initial && release.sha === await sourceHead()) {
    try {
      const receipt = JSON.parse(await readFile(file, "utf8").catch(() => "{}"));
      const hash = await bundleDigest(bundleFile());
      // Older plugins recorded only the release SHA and check time. Verify that bundle
      // locally once before upgrading the receipt, including when there is no receipt yet.
      if (receipt.sha !== release.sha || !receipt.bundleSha256) await validateBundle(bundleFile(), release.sha);
      else if (receipt.bundleSha256 !== hash) throw new Error("Cached bundle changed.");
      digest = hash;
    } catch { /* Missing or damaged local copy. Re-download the assigned release below. */ }
  }
  if (!digest) digest = await download(service, release.sha);
  await repairTrackedSource();
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify({ sha: release.sha, bundleSha256: digest, checkedAt: new Date().toISOString(), ...reviewReceipt(release.review) }), { mode: 0o600 });
    await rename(tmp, file);
  } catch {
    // An optional audit receipt must not turn a verified download into a failed sign-in.
    console.error("Could not save the AgentOS release check for audit.");
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
  lastCheck = Date.now();
}

// The service can switch Google sign-in on (or off) after someone connected. Pick that up.
async function refreshConfig(service: Service) {
  const config = (await (await call(service, "/v1/config", 10000)).json()) as { identity?: IdentityConfig | null };
  const identity = config.identity ?? null;
  if (JSON.stringify(identity) !== JSON.stringify(service.identity ?? null)) {
    service.identity = identity;
    await saveService(service);
  }
  return service;
}

// After Google sign-in: download the release now.
export async function downloadAfterSignIn() {
  const service = await loadService();
  if (!service) throw new Error("Connect to Manukora first.");
  await checkRelease(service, true);
}

// At most hourly, fetch a newer release if the service has one. Failures never block the screen.
// Callers during a check share it, so nobody returns early while the old bundle is still in place.
// For tests: forget when the release was last checked.
export function forgetReleaseCheck() {
  lastCheck = 0;
}

let refreshing: Promise<void> | null = null;
export function refreshSource(force = false): Promise<void> {
  // A forced check must really check, so it runs after one already under way.
  if (refreshing) return force ? refreshing.then(() => refreshSource(true)) : refreshing;
  refreshing = (async () => {
    const service = await loadService();
    if (!service || (!force && Date.now() - lastCheck < CHECK_EVERY_MS)) return;
    try {
      // The release check is small, so a slow or hung service fails it quickly and later agents
      // skip the check until the next hour instead of each waiting on it.
      // Shares the short timeout: if the service is unreachable this fails fast and is recorded.
      await refreshConfig(service);
      await checkRelease(service, false);
    } catch (error) {
      lastCheck = Date.now();
      console.error(`AgentOS release check failed: ${error instanceof Error ? error.message : error}`);
    }
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

export async function fileReport(title: string, body: string, reporter: string) {
  const service = await loadService();
  if (!service) return null;
  const res = await fetch(`${service.url}/v1/reports`, {
    method: "POST",
    headers: { ...(await headers(service)), "Content-Type": "application/json" },
    body: JSON.stringify({ title, body, reporter }),
    signal: (AbortSignal as unknown as { timeout(ms: number): AbortSignal }).timeout(60000),
  });
  const data = (await res.json().catch(() => ({}))) as { number?: number; error?: string };
  if (!res.ok) throw new Error(data.error || `The report could not be filed (${res.status}).`);
  return data.number ? `#${data.number}` : "";
}

export interface TeamKeys {
  configured: boolean;
  roles: string[];
  keys: Record<string, string | true>;
  unavailable: string[];
}

// The person's team keys from Manukora's service. Values are fetched fresh for every starting
// session (never cached), so turning someone off or changing their role takes effect at once.
// Names for the setup screen are cached for a minute per signed-in person, and only when the
// answer is complete: an unconfigured service or a missing key is asked again next time.
const keyCache = new Map<string, { at: number; value: TeamKeys }>();
export async function teamKeys(withValues: boolean, refresh = false): Promise<TeamKeys | null> {
  const service = await loadService();
  if (!service?.identity) return null;
  const who = (await signedInEmail()) || "unknown";
  if (refresh) keyCache.delete(who);
  const hit = withValues ? undefined : keyCache.get(who);
  if (hit && Date.now() - hit.at < 60 * 1000) return hit.value;
  try {
    // The service reads cold keys one at a time, so allow for several reads in a row.
    const res = await call(service, withValues ? "/v1/keys" : "/v1/keys?names=1", withValues ? 45000 : 10000);
    const value = (await res.json()) as TeamKeys;
    if (!withValues && value.configured && !value.unavailable.length) keyCache.set(who, { at: Date.now(), value });
    return value;
  } catch (error) {
    keyCache.delete(who);
    console.error(`AgentOS key check failed: ${error instanceof Error ? error.message : error}`);
    return null;
  }
}

// For tests.
export function forgetTeamKeys() {
  keyCache.clear();
}
