import { spawn } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { posix, win32 } from "node:path";
import { assertNotEmptyWindowsCache, stageWindowsCache } from "./windows-cache.mjs";
import { CACHE_ERROR, cacheError, isManagedAzureProfile, MANAGED_PROFILE, managedAzureProfileRoot, REPAIR_COMMAND } from "./profile.mjs";

export const AUTHORIZATION_TIMEOUT_MS = 180_000;
export const SIGN_IN_REQUIRED = "AGENT_RELAY_AUTH_SIGN_IN";
export const WRONG_ACCOUNT = "AGENT_RELAY_AUTH_WRONG_ACCOUNT";

const SAFE_ERROR = Symbol("safeAuthorizationError");

function safeError(message, props) {
  const error = new Error(message);
  error[SAFE_ERROR] = true;
  if (props) Object.assign(error, props);
  return error;
}

function sanitizeSyncError(error) {
  if (error && (error[SAFE_ERROR] || error.code === CACHE_ERROR)) return error;
  const code = typeof error?.code === "string" && /^[A-Z0-9_]+$/.test(error.code)
    ? error.code
    : (error?.name || "Error");
  return safeError(`Azure authorization program could not be prepared (${code})`, { localFailure: true });
}

function findEnvKey(env, name, caseInsensitive) {
  if (!caseInsensitive) return Object.hasOwn(env, name) ? name : null;
  const upper = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper) return key;
  }
  return null;
}

function getEnvValue(env, name, caseInsensitive) {
  const key = findEnvKey(env, name, caseInsensitive);
  return key ? env[key] : undefined;
}

function deleteEnvKeys(env, name, caseInsensitive) {
  if (!caseInsensitive) {
    delete env[name];
    return;
  }
  const target = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === target) delete env[key];
  }
}

function setEnvValue(env, name, value, caseInsensitive) {
  deleteEnvKeys(env, name, caseInsensitive);
  env[name] = value;
}

function authorizationEnvironment(env, log, platform = process.platform) {
  const caseInsensitive = platform === "win32";
  const childEnv = { ...env };
  // Never spawn a detached Azure CLI telemetry Python process per token request.
  setEnvValue(childEnv, "AZURE_CORE_COLLECT_TELEMETRY", "false", caseInsensitive);
  const marker = getEnvValue(childEnv, "COPILOT_AGENT_SESSION_ID", caseInsensitive);
  if (/^[\da-f]{2}-[\da-f]{32}-[\da-f]{16}-[\da-f]{2}$/i.test(marker ?? "")) {
    const canonical = getEnvValue(childEnv, "SESSION_ID", caseInsensitive);
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(canonical ?? "")) {
      throw safeError("Azure authorization: session attribution cannot be normalized", { retryable: false, localFailure: true });
    }
    setEnvValue(childEnv, "COPILOT_AGENT_SESSION_ID", canonical, caseInsensitive);
    log("authorization: normalized session attribution");
  }
  return childEnv;
}

function isUsableExecutable(filePath, platform) {
  try {
    if (!statSync(filePath).isFile()) return false;
    if (platform !== "win32") accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isRootedPath(entry, platform) {
  if (platform === "win32") {
    return /^[a-zA-Z]:[\\/]/.test(entry) || /^\\\\[^\\]+\\[^\\]+/.test(entry);
  }
  return entry.startsWith("/");
}

export function resolveAzureCli(env = process.env, platform = process.platform) {
  const caseInsensitive = platform === "win32";
  const pathOps = platform === "win32" ? win32 : posix;
  const pathValue = getEnvValue(env, "PATH", caseInsensitive) ?? "";
  const separator = platform === "win32" ? ";" : ":";
  const names = platform === "win32" ? ["az.exe", "az.cmd"] : ["az"];
  const directories = pathValue
    .split(separator)
    .map((entry) => entry.trim().replace(/^"|"$/g, "").trim())
    .filter((entry) => entry && isRootedPath(entry, platform));
  for (const directory of directories) {
    for (const name of names) {
      const command = pathOps.join(directory, name);
      if (!isUsableExecutable(command, platform)) continue;
      if (platform !== "win32" || name.endsWith(".exe")) return { command, prefix: [] };
      const python = pathOps.resolve(pathOps.dirname(command), "..", "python.exe");
      let wrapper;
      try {
        wrapper = readFileSync(command, "utf8");
      } catch (error) {
        throw sanitizeSyncError(error);
      }
      if (!isUsableExecutable(python, platform) || !wrapper.includes('python.exe" -IBm azure.cli')) {
        throw safeError("Azure authorization: the installed az.cmd wrapper is unsupported", { retryable: false, localFailure: true });
      }
      return { command: python, prefix: ["-IBm", "azure.cli"], installer: true };
    }
  }
  throw safeError("Azure authorization: Azure CLI was not found in this session's PATH", { retryable: false, localFailure: true });
}

function repairEvidence(text, previous) {
  // Apply the same precedence over the entire stream, not just one chunk.
  // Private cache faults must never become a shared sign-in repair latch.
  if (previous === CACHE_ERROR || /PersistenceDecryptionError|CryptUnprotectData/i.test(text)) return CACHE_ERROR;
  if (previous === "AADSTS50020" || /\bAADSTS50020\b/.test(text)) return "AADSTS50020";
  if (previous && previous !== SIGN_IN_REQUIRED) return previous;
  const known = text.match(/\bAADSTS(?:50058|50076|50173|70043|700082)\b/)?.[0];
  if (known) return known;
  if (previous || /\baz login\b|\binteraction_required\b|\blogin required\b/i.test(text)) return SIGN_IN_REQUIRED;
}

function commandFailure(stderr, code, evidence) {
  if (evidence === CACHE_ERROR) return cacheError();
  const wrongAccount = evidence === "AADSTS50020";
  const login = Boolean(evidence) && !wrongAccount;
  const aad = evidence?.startsWith("AADSTS") ? evidence : stderr.match(/\bAADSTS\d{1,12}\b/)?.[0];
  const hasDiagnosticCode = Boolean(aad) || /\bAADSTS\d+\b/.test(stderr);
  const timedOut = !hasDiagnosticCode && /\b(?:ConnectTimeoutError|ReadTimeoutError)\b/i.test(stderr);
  const networkFailure = !hasDiagnosticCode && /\b(?:NameResolutionError|Temporary failure in name resolution|getaddrinfo failed)\b/i.test(stderr);
  const props = wrongAccount ? { code: WRONG_ACCOUNT, retryable: false } :
    login ? { code: SIGN_IN_REQUIRED, retryable: false } :
    timedOut ? { retryOnDemand: true, recoveryKind: "authorization-timeout" } :
    networkFailure ? { retryOnDemand: true, recoveryKind: "network" } : undefined;
  return safeError(
    `Azure authorization failed (exit ${code ?? "unknown"}${aad ? `, ${aad}` : ""}` +
    `${wrongAccount ? ", wrong Azure account or tenant" : login ? ", 'az login' required" : ""})` +
    `${login || wrongAccount ? `. In a terminal run: ${REPAIR_COMMAND}` : ""}`,
    props,
  );
}

export function createAzureCliTokenSource({
  env = process.env,
  tenantId,
  timeoutMs = AUTHORIZATION_TIMEOUT_MS,
  log = () => {},
  launcher = resolveAzureCli,
  spawnProcess = spawn,
  platform = process.platform,
  managed = isManagedAzureProfile(getEnvValue(env, "AZURE_CONFIG_DIR", platform === "win32"),
    getEnvValue(env, MANAGED_PROFILE, platform === "win32"), platform, managedAzureProfileRoot(env)),
} = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Azure authorization requires a positive timeout");
  }
  let child = null;
  let active = null;
  let closed = false;

  return {
    getToken(scope) {
      if (closed) return Promise.reject(new Error("Azure authorization provider is closed"));
      if (active) return Promise.reject(new Error("Azure authorization request is already running"));
      active = new Promise((resolveRequest, rejectRequest) => {
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let cancelled = false;
        let overflow = false;
        let launchError = null;
        let deadline = null;
        let killDeadline = null;
        let proc = null;
        let exited = false;
        let terminalEvidence;
        let diagnosticTail = "";
        let cache;
        const destroyPipes = () => {
          proc?.stdout?.destroy?.();
          proc?.stderr?.destroy?.();
        };
        const killProc = (signal) => {
          if (!proc || proc.pid == null) return;
          if (exited || proc.exitCode != null || proc.signalCode != null) return;
          try {
            proc.kill(signal);
          } catch {
            // Process may have failed to spawn or already exited (EINVAL/ESRCH).
          }
        };
        const finish = (error, result) => {
          clearTimeout(deadline);
          clearTimeout(killDeadline);
          child = null;
          if (cache) {
            try { cache.close(); }
            catch { log("authorization: could not remove the encrypted temporary CLI profile", { level: "warning" }); }
            cache = null;
          }
          if (error) rejectRequest(error);
          else resolveRequest(result);
        };
        try {
          const childEnv = authorizationEnvironment(env, log, platform);
          const launch = launcher(childEnv);
          if (launch.installer) setEnvValue(childEnv, "AZ_INSTALLER", "MSI", platform === "win32");
          const profile = getEnvValue(childEnv, "AZURE_CONFIG_DIR", platform === "win32");
          if (platform === "win32" && profile) {
            if (managed) {
              cache = stageWindowsCache(profile);
              setEnvValue(childEnv, "AZURE_CONFIG_DIR", cache.dir, true);
              setEnvValue(childEnv, "AZURE_CORE_ENCRYPT_TOKEN_CACHE", "true", true);
            } else {
              assertNotEmptyWindowsCache(profile);
            }
          }
          const args = [
            ...launch.prefix, "account", "get-access-token", "--output", "json",
            "--resource", scope.replace(/\/\.default$/, ""),
            ...(tenantId ? ["--tenant", tenantId] : []),
          ];
          proc = spawnProcess(launch.command, args, {
            env: childEnv, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
          });
          child = proc;
          const stop = () => {
            if (exited || proc.exitCode != null || proc.signalCode != null) {
              clearTimeout(killDeadline);
              destroyPipes();
              return;
            }
            killProc("SIGTERM");
            if (proc.pid == null) return;
            killDeadline ??= setTimeout(() => {
              log("authorization process: still stopping; terminating the same process", { level: "warning" });
              killProc("SIGKILL");
            }, 5000);
          };
          log(`authorization process started pid=${proc.pid ?? "pending"} timeout_ms=${timeoutMs}`);
          proc.stdout.setEncoding("utf8");
          proc.stderr.setEncoding("utf8");
          proc.stdout.on("data", chunk => {
            if (overflow) return;
            if (stdout.length + chunk.length > 1_048_576) {
              overflow = true;
              stop();
              return;
            }
            stdout += chunk;
          });
          proc.stderr.on("data", chunk => {
            // A chunk ending in digits is not necessarily the end of a code.
            // Preserve both word boundaries across chunks until actual close.
            const text = diagnosticTail + chunk;
            terminalEvidence = repairEvidence(text + "_", terminalEvidence);
            diagnosticTail = text.length > 128
              ? (/\w/.test(text.at(-129)) ? "_" : " ") + text.slice(-128)
              : text;
            stderr = (stderr + chunk).slice(-65_536);
          });
          proc.on("error", error => { launchError = error; });
          proc.once("exit", () => {
            exited = true;
            clearTimeout(killDeadline);
            if (timedOut || cancelled || closed || overflow) {
              // Destroy local pipe ends once the owned process has exited so a
              // detached grandchild inheriting stdio cannot block 'close' forever.
              destroyPipes();
            }
          });
          proc.once("close", code => {
            log(`authorization process exited pid=${proc.pid ?? "unknown"} code=${code ?? "signal"}`);
            terminalEvidence = repairEvidence(diagnosticTail, terminalEvidence);
            if (cancelled || closed) {
              finish(safeError("Azure authorization was cancelled; its process has stopped"));
            } else if (terminalEvidence && (timedOut || code !== 0) && !overflow && proc.pid != null) {
              finish(commandFailure(stderr, code, terminalEvidence));
            } else if (timedOut) {
              finish(safeError(`Azure authorization exceeded ${timeoutMs}ms; its process has stopped`, {
                code: "AGENT_RELAY_AUTH_TIMEOUT",
                retryable: false,
                retryOnDemand: true,
                recoveryKind: "authorization-timeout",
              }));
            } else if (overflow) {
              log(`authorization output limit exceeded retained_chars=${stdout.length}`, { level: "warning" });
              finish(safeError("Azure authorization returned more output than allowed"));
            } else if (launchError) {
              finish(safeError(`Azure authorization program could not start (${launchError.code ?? launchError.name})`, { localFailure: true }));
            } else if (code !== 0) {
              finish(commandFailure(stderr, code));
            } else {
              let result;
              try {
                result = JSON.parse(stdout);
              } catch {
                finish(safeError("Azure authorization returned invalid token or expiry data"));
                return;
              }
              const expiresOnTimestamp = Number(result?.expires_on) * 1000;
              if (typeof result?.accessToken !== "string" || !result.accessToken ||
                  !Number.isFinite(expiresOnTimestamp) || expiresOnTimestamp <= Date.now()) {
                finish(safeError("Azure authorization returned no valid token and expiry"));
                return;
              }
              try {
                cache?.commit();
              } catch (error) {
                if (error.code === CACHE_ERROR) {
                  finish(error);
                  return;
                }
                // The token is usable, and a failed atomic replace leaves the prior cache intact.
                log("authorization: could not save the refreshed encrypted Azure CLI cache", { level: "warning" });
              }
              finish(null, { token: result.accessToken, expiresOnTimestamp });
            }
          });
          deadline = setTimeout(() => {
            // Preserve definitive repair evidence even if process or pipe
            // shutdown stalls. Still wait for close before releasing ownership.
            timedOut = true;
            log(`authorization process timed out pid=${proc.pid ?? "unknown"}`, { level: "warning" });
            stop();
          }, timeoutMs);
          proc.cancelAuthorization = () => {
            if (timedOut || cancelled) return;
            clearTimeout(deadline);
            cancelled = true;
            stop();
          };
        } catch (error) {
          killProc("SIGTERM");
          finish(sanitizeSyncError(error));
        }
      });
      const request = active;
      return request.finally(() => {
        if (active === request) active = null;
      });
    },
    async close() {
      closed = true;
      if (child) child.cancelAuthorization();
      if (active) {
        try {
          await active;
        } catch {
          // The original caller receives the cancellation error.
        }
      }
    },
  };
}
