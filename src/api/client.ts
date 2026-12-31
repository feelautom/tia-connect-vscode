import * as vscode from 'vscode';
import { getServerUrl, getApiKey } from '../utils/config';
import { ApiResponse } from './types';
import { log, debug } from '../views/outputChannel';
import { getClientIdentityHeaders } from './clientIdentity';
import { categorizeApiPath, normalizeTelemetryError, trackTelemetry } from '../telemetry/telemetry';
import { assertWorkspaceTrusted } from '../security/workspaceTrust';
import { isNoProjectMessage, isProjectItemAddress, isSlashInName, isUnknownAddress, TiaApiError } from './errors';

/**
 * Recursively convert first char of each key to uppercase (PascalCase)
 * @param namesUnder property whose own keys are kept as they are; see RequestOptions.namesUnder.
 * @internal Exported for testing
 */
export function toPascalCaseKeys(obj: unknown, namesUnder?: string): unknown {
    if (obj === null || obj === undefined || typeof obj !== 'object') {
        return obj;
    }
    if (Array.isArray(obj)) {
        return obj.map(item => toPascalCaseKeys(item, namesUnder));
    }
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
        const pascal = key.charAt(0).toUpperCase() + key.slice(1);
        const named = pascal === namesUnder && value !== null && typeof value === 'object' && !Array.isArray(value);
        result[pascal] = named
            ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, toPascalCaseKeys(item, namesUnder)]))
            : toPascalCaseKeys(value, namesUnder);
    }
    return result;
}

/** Per-call options. */
export interface RequestOptions {
    /**
     * Key to try for this call only, instead of the stored one. It lets a typed key be checked by T-IA Connect
     * before it replaces the stored key, so a wrong entry never destroys a working one.
     */
    apiKey?: string;
    /**
     * Property, written with its capital, whose keys are names chosen by the product and not fields. They are kept
     * exactly as sent, because T-IA Connect compares them with their letter case when they come back.
     */
    namesUnder?: string;
}

/**
 * HTTP client for T-IA Connect REST API. The key is sent only to the server address chosen by the user:
 * redirects are refused, because fetch would forward the custom X-API-Key header to the redirect target.
 * Every failure is thrown as TiaApiError with the product's own message.
 */
export class TiaClient {
    private abortControllers: Set<AbortController> = new Set();

    private get baseUrl(): string {
        return getServerUrl().replace(/\/+$/, '');
    }

    /** Request headers; `candidateKey` replaces the stored key while the user is entering a new one. */
    private headers(candidateKey?: string): Record<string, string> {
        const h: Record<string, string> = {
            ...getClientIdentityHeaders(),
            'Content-Type': 'application/json',
            'Accept': 'application/json',
        };
        const key = candidateKey ?? getApiKey();
        if (key) {
            h['X-API-Key'] = key;
        }
        return h;
    }

    /** Called each time T-IA Connect refuses a call because no project is open; see SetupMonitor. */
    onNoProject: (() => void) | undefined;

    /** Reads a resource. Throws TiaApiError when T-IA Connect refuses or cannot be reached. */
    async get<T>(path: string, options?: RequestOptions): Promise<ApiResponse<T>> {
        return this.request<T>('GET', path, undefined, options);
    }

    async post<T>(path: string, body?: unknown): Promise<ApiResponse<T>> {
        return this.request<T>('POST', path, body);
    }

    /** Replaces a value. */
    async put<T>(path: string, body?: unknown): Promise<ApiResponse<T>> {
        return this.request<T>('PUT', path, body);
    }

    async delete<T>(path: string): Promise<ApiResponse<T>> {
        return this.request<T>('DELETE', path);
    }

    /**
     * Tells whether T-IA Connect answers. Uses its public ping address: /api/health needs a key and an open
     * project, so it reported a running server as stopped.
     */
    async ping(): Promise<boolean> {
        try {
            const res = await this.get('/api/health/ping');
            return res.Success;
        } catch {
            return false;
        }
    }

    /** Cancel all pending requests */
    cancelAll(): void {
        for (const c of this.abortControllers) {
            c.abort();
        }
        this.abortControllers.clear();
    }

    /**
     * Sends one call and unwraps the product envelope. Nothing is sent from an untrusted
     * workspace, not even a read: it carries the key and brings back the project. A refused call throws
     * TiaApiError carrying the product message and its business payload; the key never appears in a log or an error.
     */
    private async request<T>(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<ApiResponse<T>> {
        assertWorkspaceTrusted();
        const url = `${this.baseUrl}${path}`;
        const startedAt = Date.now();
        const controller = new AbortController();
        this.abortControllers.add(controller);

        try {
            debug(`${method} ${path}`);
            let resp: Response;
            try {
                resp = await fetch(url, {
                    method,
                    headers: this.headers(options.apiKey),
                    body: body ? JSON.stringify(body) : undefined,
                    redirect: 'error',
                    signal: controller.signal,
                });
            } catch {
                if (controller.signal.aborted) {
                    throw new TiaApiError('Request cancelled.', 'cancelled');
                }
                throw new TiaApiError(`Cannot reach T-IA Connect server at ${this.baseUrl}. Check that the server is running.`, 'unreachable');
            }

            const text = await resp.text();
            let raw: any;
            if (!text || text.trim() === '') {
                // Empty response (e.g. server-side file export) — treat as success
                raw = { Success: resp.ok, Message: '' };
            } else {
                try {
                    raw = JSON.parse(text);
                } catch {
                    throw new TiaApiError(`Invalid JSON response from ${path}: ${text.substring(0, 200)}`, 'rejected', resp.status);
                }
            }

            // Normalize entire response to PascalCase keys
            const normalized = toPascalCaseKeys(raw, options.namesUnder) as any;

            // T-IA Connect wraps responses in { Status, Response: { Success, Data }, Success, Message }
            // Extract the inner Response if present, otherwise use top-level
            const inner = normalized.Response ?? normalized;
            const json: ApiResponse<T> = {
                Success: inner.Success ?? normalized.Success ?? false,
                Message: inner.Message ?? normalized.Message ?? '',
                Data: inner.Data ?? normalized.Data ?? null,
                Timestamp: inner.Timestamp ?? normalized.Timestamp ?? '',
            };

            if (!resp.ok) {
                if (resp.status === 429) {
                    const resetHeader = resp.headers.get('X-RateLimit-Reset');
                    const resetInfo = resetHeader
                        ? ` Resets at ${new Date(Number(resetHeader) * 1000).toLocaleTimeString()}.`
                        : '';
                    const quotaMsg = json.Message || `API rate limit exceeded.${resetInfo} Upgrade your license to remove all limits.`;
                    log(`QUOTA ${method} ${path}: ${quotaMsg}`);
                    throw new TiaApiError(quotaMsg, 'quota', resp.status);
                }
                if (resp.status === 401) {
                    log(`AUTH ${method} ${path}: unauthorized`);
                    throw new TiaApiError(
                        json.Message || 'Authentication failed. Configure your T-IA Connect API key and try again.',
                        'unauthorized',
                        resp.status,
                    );
                }
                if (resp.status === 403) {
                    const featureMsg = json.Message || 'This feature is not available in your license edition.';
                    log(`LICENSE ${method} ${path}: ${featureMsg}`);
                    throw new TiaApiError(featureMsg, 'forbidden', resp.status);
                }
                if (isUnknownAddress(resp.status, path, text)) {
                    // The log keeps the address for support; the user only needs to know what to do.
                    log(`UNSUPPORTED ${method} ${path}: HTTP ${resp.status} ${json.Message}`.trimEnd());
                    throw new TiaApiError(
                        vscode.l10n.t('This function needs a newer version of T-IA Connect. Update T-IA Connect, then try again.'),
                        'unsupported',
                        resp.status,
                    );
                }
                if (isSlashInName(resp.status, path, text)) {
                    log(`SLASH IN NAME ${method} ${path}: HTTP ${resp.status}`);
                    throw new TiaApiError(
                        isProjectItemAddress(path)
                            ? vscode.l10n.t('T-IA Connect cannot open an item whose name contains a slash (/) from VS Code yet. Rename it in TIA Portal, or ask T-IA Copilot.')
                            : vscode.l10n.t('T-IA Connect does not accept a name that contains a slash (/) from VS Code yet.'),
                        'rejected',
                        resp.status,
                    );
                }
                const msg = json.Message || `HTTP ${resp.status}`;
                // Having no open project is a normal state: it must not fill the output with errors.
                const isNotReady = isNoProjectMessage(msg);
                if (isNotReady) {
                    debug(`${method} ${path}: ${msg}`);
                    this.onNoProject?.();
                } else {
                    log(`ERROR ${method} ${path}: ${msg}`);
                }
                throw new TiaApiError(msg, isNotReady ? 'noProject' : 'rejected', resp.status, json.Data);
            }

            if (!json.Success) {
                const msg = json.Message || `T-IA Connect rejected ${method} ${path}.`;
                log(`BUSINESS ${method} ${path}: ${msg}`);
                throw new TiaApiError(msg, 'rejected', resp.status, json.Data);
            }

            void trackTelemetry('VSCode_CommandExecuted', {
                success: true,
                durationMs: Date.now() - startedAt,
                mode: 'REST',
                commandCategory: categorizeApiPath(path),
            });
            return json;
        } catch (error) {
            void trackTelemetry('VSCode_CommandExecuted', {
                success: false,
                durationMs: Date.now() - startedAt,
                mode: 'REST',
                commandCategory: categorizeApiPath(path),
                errorCode: normalizeTelemetryError(error),
            });
            throw error;
        } finally {
            this.abortControllers.delete(controller);
        }
    }
}

/** Singleton client instance */
export const client = new TiaClient();
