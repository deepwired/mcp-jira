import { buildHeaders, buildBaseUrl, sanitizeError } from './auth.js';
import { ApiResponse, JiraConfig } from './types.js';

const JSON_TIMEOUT_MS = 30000;
const UPLOAD_TIMEOUT_MS = 60000;
const DEFAULT_MAX_429_RETRIES = 2;
const MAX_RETRY_DELAY_MS = 10000;
const DEFAULT_BACKOFF_BASE_MS = 500;

export interface JiraClientOptions {
  /** Injectable delay for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Max retries on HTTP 429 when Retry-After is absent or <= 10s. Defaults to 2. */
  maxRetries?: number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterSeconds(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    return parseInt(trimmed, 10);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
  }
  return undefined;
}

/**
 * Status-code semantics on the api.atlassian.com gateway are not what they look
 * like, and getting them wrong sends people hunting in the wrong place:
 *
 *   401 — the scope is missing, OR the cloudId is wrong.
 *   403 — the scope check PASSED; the account lacks permission or a licence.
 *   404 on a key you know exists — wrong base URL (site URL instead of the gateway).
 */
function describeStatus(status: number, retryAfter: string | null): string | undefined {
  switch (status) {
    case 401:
      return (
        'Authentication failed (401). Either the token is missing a required scope, or the ' +
        'Cloud ID is wrong. Scopes cannot be read back from an Atlassian token, so verify ' +
        'against the scopes you selected when creating it. If JIRA_CLOUD_ID is set manually, ' +
        'confirm it matches your site.'
      );
    case 403:
      return (
        'Permission denied (403). The token scope check passed — this is an account-level ' +
        'problem: the user lacks permission on this project or issue, or lacks the required ' +
        'product licence (e.g. a Jira Service Management agent seat).'
      );
    case 404:
      return (
        'Not found (404). Check the resource identifier. If you are certain it exists, the ' +
        'base URL is likely wrong — scoped tokens must go through ' +
        'https://api.atlassian.com/ex/jira/{cloudId}, not https://{site}.atlassian.net.'
      );
    case 429:
      return `Rate limited by Jira. Retry after ${retryAfter ?? 'unknown'} seconds.`;
    default:
      return undefined;
  }
}

export class JiraClient {
  private baseUrl: string;
  private headers: Record<string, string>;
  private token: string;
  private email: string;
  private sleep: (ms: number) => Promise<void>;
  private maxRetries: number;

  constructor(config: JiraConfig, options: JiraClientOptions = {}) {
    this.baseUrl = buildBaseUrl(config.cloudId);
    this.headers = buildHeaders(config.userEmail, config.apiToken);
    this.token = config.apiToken;
    this.email = config.userEmail;
    this.sleep = options.sleep ?? defaultSleep;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_429_RETRIES;
  }

  private mapFetchError(err: unknown): ApiResponse {
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      return { ok: false, status: 0, error: 'Request timed out' };
    }
    if (err instanceof TypeError && err.message.includes('fetch')) {
      return { ok: false, status: 0, error: 'Network error — unable to reach Jira' };
    }
    return { ok: false, status: 0, error: sanitizeError(String(err), this.token, this.email) };
  }

  /**
   * Extract any human-readable detail from a Jira error body without failing
   * when the gateway returns an empty or non-JSON body.
   */
  private async extractJiraDetail(response: Response): Promise<string | undefined> {
    if (typeof response.json !== 'function') return undefined;
    try {
      const body = (await response.json()) as Record<string, unknown> | null;
      if (!body || typeof body !== 'object') return undefined;

      const parts: string[] = [];
      if (Array.isArray(body.errorMessages) && body.errorMessages.length > 0) {
        parts.push((body.errorMessages as string[]).join('; '));
      }
      if (
        body.errors &&
        typeof body.errors === 'object' &&
        !Array.isArray(body.errors) &&
        Object.keys(body.errors as Record<string, unknown>).length > 0
      ) {
        parts.push(JSON.stringify(body.errors));
      }
      if (typeof body.message === 'string' && body.message.trim() !== '') {
        parts.push(body.message.trim());
      } else if (typeof body.error === 'string' && body.error.trim() !== '') {
        parts.push(body.error.trim());
      }

      if (parts.length === 0) return undefined;
      return sanitizeError(parts.join(' — '), this.token, this.email);
    } catch {
      return undefined;
    }
  }

  private retryDelayMs(response: Response, attempt: number): number | null {
    if (response.status !== 429 || attempt >= this.maxRetries) return null;
    const retryAfterSec = parseRetryAfterSeconds(response.headers.get('Retry-After'));
    if (retryAfterSec !== undefined) {
      const ms = retryAfterSec * 1000;
      return ms <= MAX_RETRY_DELAY_MS ? ms : null;
    }
    return DEFAULT_BACKOFF_BASE_MS * Math.pow(2, attempt);
  }

  private async handleResponse<T>(response: Response): Promise<ApiResponse<T>> {
    if (response.status === 204 || response.headers.get('content-length') === '0') {
      return { ok: true, status: response.status };
    }

    const retryAfter = response.headers.get('Retry-After');
    const described = describeStatus(response.status, retryAfter);
    if (described) {
      const detail = await this.extractJiraDetail(response);
      return {
        ok: false,
        status: response.status,
        error: detail ? `${described}\nJira detail: ${detail}` : described,
        retryAfter: parseRetryAfterSeconds(retryAfter),
      };
    }

    let data: T;
    try {
      data = (await response.json()) as T;
    } catch {
      return {
        ok: false,
        status: response.status,
        error: `Invalid JSON response from Jira (status ${response.status})`,
      };
    }

    if (!response.ok) {
      const errorBody = data as Record<string, unknown>;
      const messages =
        Array.isArray(errorBody?.errorMessages) && errorBody.errorMessages.length > 0
          ? (errorBody.errorMessages as string[]).join('; ')
          : JSON.stringify(errorBody?.errors ?? data);
      return {
        ok: false,
        status: response.status,
        error: sanitizeError(
          `Jira API error (${response.status}): ${messages}`,
          this.token,
          this.email,
        ),
      };
    }

    return { ok: true, status: response.status, data };
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<ApiResponse<T>> {
    let attempt = 0;
    while (true) {
      const options: RequestInit = {
        method,
        headers: this.headers,
        signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
      };

      if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
        options.body = JSON.stringify(body);
      }

      let response: Response;
      try {
        response = await fetch(`${this.baseUrl}${path}`, options);
      } catch (err) {
        return this.mapFetchError(err) as ApiResponse<T>;
      }

      const delay = this.retryDelayMs(response, attempt);
      if (delay !== null) {
        await this.sleep(delay);
        attempt++;
        continue;
      }

      return this.handleResponse<T>(response);
    }
  }

  async get<T>(path: string): Promise<ApiResponse<T>> {
    return this.request<T>('GET', path);
  }

  async post<T>(path: string, body: unknown): Promise<ApiResponse<T>> {
    return this.request<T>('POST', path, body);
  }

  async put<T>(path: string, body: unknown): Promise<ApiResponse<T>> {
    return this.request<T>('PUT', path, body);
  }

  async delete<T = unknown>(path: string, body?: unknown): Promise<ApiResponse<T>> {
    return this.request<T>('DELETE', path, body);
  }

  async postMultipart<T>(path: string, formData: FormData): Promise<ApiResponse<T>> {
    // Omit Content-Type so fetch sets it with the multipart boundary.
    // X-Atlassian-Token: no-check is required to bypass XSRF protection on attachment endpoints.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { 'Content-Type': _ct, ...headersWithoutCT } = this.headers;
    const headers = { ...headersWithoutCT, 'X-Atlassian-Token': 'no-check' };

    let attempt = 0;
    while (true) {
      let response: Response;
      try {
        response = await fetch(`${this.baseUrl}${path}`, {
          method: 'POST',
          headers,
          body: formData,
          signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
        });
      } catch (err) {
        return this.mapFetchError(err) as ApiResponse<T>;
      }

      const delay = this.retryDelayMs(response, attempt);
      if (delay !== null) {
        await this.sleep(delay);
        attempt++;
        continue;
      }

      return this.handleResponse<T>(response);
    }
  }

  /** Fetch raw bytes (attachment download). Bypasses JSON parsing. */
  async getBinary(path: string): Promise<ApiResponse<{ bytes: Uint8Array; contentType: string }>> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method: 'GET',
        headers: { Authorization: this.headers.Authorization },
        redirect: 'follow',
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      });
    } catch (err) {
      return this.mapFetchError(err) as ApiResponse<{ bytes: Uint8Array; contentType: string }>;
    }

    const described = describeStatus(response.status, response.headers.get('Retry-After'));
    if (described) {
      return { ok: false, status: response.status, error: described };
    }
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: `Jira API error (${response.status}) downloading attachment`,
      };
    }

    const buf = new Uint8Array(await response.arrayBuffer());
    return {
      ok: true,
      status: response.status,
      data: {
        bytes: buf,
        contentType: response.headers.get('content-type') ?? 'application/octet-stream',
      },
    };
  }
}
