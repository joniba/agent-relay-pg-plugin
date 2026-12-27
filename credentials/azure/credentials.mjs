import { createAzureCliTokenSource, AUTHORIZATION_TIMEOUT_MS, SIGN_IN_REQUIRED, WRONG_ACCOUNT } from "./cli-token-source.mjs";
import { CACHE_ERROR } from "./windows-cache.mjs";
import { isManagedAzureProfile, MANAGED_PROFILE, managedAzureProfileRoot } from "./profile.mjs";

function authorizationFailureReason(error) {
  if (error?.code === CACHE_ERROR) return "Azure sign-in cache missing or unreadable; run the PostgreSQL plugin's repair command";
  const message = String(error?.message ?? "");
  const aad = message.match(/\bAADSTS\d+\b/)?.[0];
  if (aad) return aad;
  if (error?.code === "AGENT_RELAY_AUTH_TIMEOUT" ||
      (error?.retryable === false && /timeout|timed out|exceeded/i.test(message))) {
    return "authorization deadline exceeded";
  }
  if (/cancelled|closed/i.test(message)) return "authorization cancelled";
  if (/expired/i.test(message)) return "authorization expired";
  if (/sign-in|az login/i.test(message)) return "Azure CLI sign-in requires attention";
  if (/not found.*PATH/i.test(message)) return "Azure CLI unavailable in this session";
  if (/wrapper is unsupported/i.test(message)) return "unsupported Azure CLI wrapper";
  if (/session attribution cannot be normalized/i.test(message)) return "invalid session attribution";
  if (/could not be prepared|could not start/i.test(message)) return "Azure CLI launch failed";
  if (/invalid|no valid token|no token/i.test(message)) return "invalid authorization response";
  return "authorization failed";
}

/**
 * Azure Entra CredentialProvider — mints a PostgreSQL-scoped Microsoft Entra
 * access token for the Postgres transport to use as its connection password.
 *
 * This is the ONLY module that knows about Azure. It lives in the self-contained
 * `azure/` lib so it can be lifted out into a separate repo / npm package later
 * with no change to the rest of the extension (the transport depends on the
 * Credentials *seam*, never on this module directly).
 *
 * Honors the {@link CredentialProvider} shape:
 * `get()` resolves to the raw token string (the transport passes it as the `pg`
 * connection password). Reuses unexpired tokens and shares concurrent acquisition.
 *
 * @param {object} [opts]
 * @param {{ getToken: (scope: string|string[]) => Promise<{ token: string } | null> }} [opts.credential]
 *   The underlying Azure token source. Defaults to the existing Azure CLI login.
 *   Inject a fake in tests.
 * @param {string} [opts.scope]  OAuth scope for the token. Defaults to the
 *   Azure Database for PostgreSQL AAD scope.
 * @param {string} [opts.tenantId]  Microsoft Entra tenant to acquire the token
 *   for. Set this when the signed-in account spans multiple tenants (or the DB
 *   tenant enforces MFA), so the token targets the server's tenant explicitly
 *   instead of relying on the `az` default context. Ignored when a `credential`
 *   is injected.
 * @returns {CredentialProvider}
 */
export function createAzureEntraCredentials({
  credential, scope = PG_AAD_SCOPE, tenantId, env = process.env,
  log = () => {}, clock = Date.now, timeoutMs,
} = {}) {
  const managed = isManagedAzureProfile(env.AZURE_CONFIG_DIR, env[MANAGED_PROFILE], process.platform, managedAzureProfileRoot(env));
  const deadline = timeoutMs ?? (managed && process.platform === "win32" ? 300_000 : AUTHORIZATION_TIMEOUT_MS);
  const source = credential ?? createAzureCliTokenSource({ tenantId, env, log, timeoutMs: deadline, managed });
  let cached = null;
  let acquiring = null;
  let closed = false;
  let closing = null;
  let needsRepair = null;

  return {
    async get() {
      if (closed) throw new Error("Azure authorization provider is closed");
      if (needsRepair) throw needsRepair;
      if (cached && cached.expiresOnTimestamp > clock() + 300_000) {
        log(`authorization cache hit remaining_ms=${cached.expiresOnTimestamp - clock()}`, { level: "debug" });
        return cached.token;
      }
      if (!acquiring) {
        acquiring = Promise.resolve().then(async () => {
          if (closed) throw new Error("Azure authorization provider is closed");
          const started = clock();
          log("authorization request started");
          try {
            const result = await source.getToken(scope);
            if (!result?.token) throw new Error("azure-entra credentials: token acquisition returned no token");
            if (closed) throw new Error("Azure authorization provider closed before acquisition finished");
            const remaining = typeof result.expiresOnTimestamp === "number"
              ? result.expiresOnTimestamp - clock()
              : NaN;
            cached = Number.isFinite(remaining) && remaining > 300_000 ? result : null;
            if (Number.isFinite(remaining) && remaining <= 0) {
              throw new Error("Azure authorization returned an expired token");
            }
            log(`authorization acquired elapsed_ms=${clock() - started} cacheable=${!!cached}`);
            return result.token;
          } catch (error) {
            // Guided repair selects a new profile. Until the session reloads its
            // configuration, retrying this old profile cannot repair sign-in.
            if (managed && [CACHE_ERROR, SIGN_IN_REQUIRED, WRONG_ACCOUNT].includes(error?.code)) needsRepair = error;
            log(`authorization request failed elapsed_ms=${clock() - started} reason=${authorizationFailureReason(error)}`, { level: "warning" });
            throw error;
          }
        });
      } else {
        log("authorization request joined; no additional process started", { level: "debug" });
      }
      const request = acquiring;
      try {
        return await request;
      } finally {
        if (acquiring === request) acquiring = null;
      }
    },
    close() {
      closed = true;
      cached = null;
      closing ??= (async () => {
        await source.close?.();
      })();
      return closing;
    },
  };
}

/** The Azure Database for PostgreSQL Microsoft Entra (AAD) OAuth scope. */
export const PG_AAD_SCOPE = "https://ossrdbms-aad.database.windows.net/.default";
