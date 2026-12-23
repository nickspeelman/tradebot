export interface JsonFetchOptions {
  readonly fetchImpl?: typeof fetch;
  readonly expectedOrigin: string;
  readonly path: string;
  readonly init?: RequestInit;
  readonly allowStatuses?: readonly number[];
}

export class ProviderHttpError extends Error {
  constructor(
    readonly code: "BAD_DESTINATION" | "REDIRECT" | "HTTP" | "INVALID_JSON" | "OVERSIZED_RESPONSE",
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

const MAX_PROVIDER_RESPONSE_BYTES = 2_000_000;

export async function fetchJson<T>(options: JsonFetchOptions): Promise<T> {
  const origin = new URL(options.expectedOrigin);
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/") {
    throw new ProviderHttpError("BAD_DESTINATION", "Provider origin must be a credential-free HTTPS origin");
  }
  const url = new URL(options.path, origin);
  if (url.origin !== origin.origin) throw new ProviderHttpError("BAD_DESTINATION", "Provider path escaped its pinned origin");
  const fetcher = options.fetchImpl ?? fetch;
  const response = await fetcher(url, { ...options.init, redirect: "manual" });
  if (response.status >= 300 && response.status < 400) {
    throw new ProviderHttpError("REDIRECT", `Provider redirect refused (${response.status})`, response.status);
  }
  if (!response.ok && !(options.allowStatuses ?? []).includes(response.status)) {
    const body = (await response.text()).slice(0, 512).replace(/[\r\n]+/g, " ");
    throw new ProviderHttpError("HTTP", `Provider request failed (${response.status}): ${body}`, response.status);
  }
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_PROVIDER_RESPONSE_BYTES) {
    throw new ProviderHttpError("OVERSIZED_RESPONSE", "Provider response exceeds the bounded size");
  }
  const text = await response.text();
  if (response.status === 204 && text === "") return undefined as T;
  if (new TextEncoder().encode(text).byteLength > MAX_PROVIDER_RESPONSE_BYTES) {
    throw new ProviderHttpError("OVERSIZED_RESPONSE", "Provider response exceeds the bounded size");
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ProviderHttpError("INVALID_JSON", "Provider returned invalid JSON", response.status);
  }
}

export function assertNoSecrets(value: unknown): void {
  const text = JSON.stringify(value);
  const patterns = [/APCA-API-KEY/i, /authorization/i, /api[_-]?key/i, /secret/i, /cf-access-jwt/i];
  if (patterns.some((pattern) => pattern.test(text))) throw new Error("SECRET_FIELD_IN_REPORTABLE_VALUE");
}
