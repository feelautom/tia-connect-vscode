import { getServerUrl, getApiKey } from '../utils/config';
import { debug, log } from '../views/outputChannel';
import { getClientIdentityHeaders } from './clientIdentity';
import { normalizeTelemetryError, trackTelemetry } from '../telemetry/telemetry';

type MessageHandler = (hubName: string, method: string, args: unknown[]) => void;

interface NegotiateResponse {
    ConnectionToken?: string;
}

interface SignalREnvelope {
    C?: string;
    G?: string;
    M?: Array<{ H?: string; M?: string; A?: unknown[] }>;
}

const FIRST_RECONNECT_DELAY_MS = 5000;
const MAX_RECONNECT_DELAY_MS = 60_000;
/** After a refusal only a T-IA Connect update helps, so the channel is tried again rarely. */
const REFUSED_RECONNECT_DELAY_MS = 5 * 60_000;
const INVOCATION_TIMEOUT_MS = 15_000;

/**
 * Lightweight ASP.NET SignalR (legacy) client using longPolling transport.
 * Compatible with Microsoft.AspNet.SignalR hubs.
 *
 * The key travels in the X-API-Key header, never in the address. T-IA Connect 3.0.0 and earlier read it only from the
 * address and therefore refuse this channel: `refused` is then true, callers re-read over HTTP, and the
 * Copilot asks for a newer T-IA Connect. Redirects are refused so the key cannot leave the configured server.
 */
export class SignalRClient {
    private connectionToken: string | null = null;
    private messageId: string | null = null;
    private groupsToken: string | null = null;
    private abortController: AbortController | null = null;
    private readonly handlers: MessageHandler[] = [];
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private reconnectDelayMs = FIRST_RECONNECT_DELAY_MS;
    private connecting: Promise<void> | null = null;
    /** True between connect() and disconnect(): only then may a lost channel be reopened. */
    private wanted = false;
    /** Identifies the current session, so late answers of a closed one are ignored. */
    private session = 0;
    private nextInvocation = 0;
    private _connected = false;
    private _refused = false;

    constructor(private readonly hubs: string[]) {}

    get connected(): boolean {
        return this._connected;
    }

    /** True when T-IA Connect answered 401 or 403 to the last attempt although it accepts the same key over HTTP. */
    get refused(): boolean {
        return this._refused;
    }

    /** Changes each time the channel is opened: the server forgets group memberships of the previous connection. */
    get connectionNumber(): number {
        return this.session;
    }

    onMessage(handler: MessageHandler): () => void {
        this.handlers.push(handler);
        return () => {
            const idx = this.handlers.indexOf(handler);
            if (idx >= 0) { this.handlers.splice(idx, 1); }
        };
    }

    /**
     * Opens the channel and keeps it open until disconnect(). Never throws: a refused or lost channel is retried in the
     * background with a growing delay, and callers fall back on HTTP. Concurrent calls share the same attempt.
     */
    async connect(): Promise<void> {
        this.wanted = true;
        if (this._connected) { return; }
        this.connecting ??= this.open().finally(() => { this.connecting = null; });
        await this.connecting;
    }

    /** Runs one attempt: negotiate, connect, start, then listen. */
    private async open(): Promise<void> {
        this.clearReconnectTimer();
        const session = ++this.session;
        this.connectionToken = null;
        this.messageId = null;
        this.groupsToken = null;
        try {
            const token = await this.negotiate();
            if (session !== this.session) { return; }
            if (!token) {
                void trackTelemetry('VSCode_SignalRFailed', { success: false, mode: 'SignalR', errorCode: 'rejected' });
                this.scheduleReconnect();
                return;
            }
            this.connectionToken = token;
            await this.startConnection();
            if (session !== this.session) { return; }
            this._connected = true;
            this._refused = false;
            this.reconnectDelayMs = FIRST_RECONNECT_DELAY_MS;
            log('[SignalR] Connected.');
            void trackTelemetry('VSCode_SignalRConnected', { success: true, mode: 'SignalR' });
            void this.pollLoop(session);
        } catch (err) {
            if (session !== this.session) { return; }
            log(`[SignalR] Connection failed${err instanceof Error ? `: ${err.name}` : ''}.`);
            void trackTelemetry('VSCode_SignalRFailed', {
                success: false,
                mode: 'SignalR',
                errorCode: normalizeTelemetryError(err),
            });
            this.scheduleReconnect();
        }
    }

    /**
     * Calls a hub method and returns its result. Long polling delivers the result in the answer of the `send` request.
     * Throws when the channel is closed, when the call takes more than 15 s, or with the hub's own error text.
     */
    async invoke<T>(hub: string, method: string, args: unknown[] = []): Promise<T> {
        if (!this._connected) { throw new Error('The T-IA Connect real-time channel is not connected.'); }
        const resp = await fetch(this.buildUrl('send', { transport: 'longPolling' }), {
            method: 'POST',
            headers: { ...this.headers, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
            body: new URLSearchParams({
                data: JSON.stringify({ H: hub, M: method, A: args, I: this.nextInvocation++ }),
            }).toString(),
            redirect: 'error',
            signal: AbortSignal.timeout(INVOCATION_TIMEOUT_MS),
        });
        if (!resp.ok) { throw new Error(`T-IA Connect real-time call failed: HTTP ${resp.status}`); }
        const answer = await resp.json() as { R?: T; E?: string };
        if (answer.E) { throw new Error(answer.E); }
        return answer.R as T;
    }

    /** Closes the channel for good, until the next connect(). */
    disconnect(): void {
        this.wanted = false;
        this._connected = false;
        this.session++;
        this.connecting = null;
        this.abortController?.abort();
        this.abortController = null;
        this.clearReconnectTimer();
        if (this.connectionToken) {
            // Fire and forget: the server also drops silent connections by itself.
            this.sendAbort().catch(() => {});
            this.connectionToken = null;
        }
        log('[SignalR] Disconnected.');
    }

    private clearReconnectTimer(): void {
        if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); }
        this.reconnectTimer = null;
    }

    private get baseUrl(): string {
        return getServerUrl().replace(/\/+$/, '');
    }

    /** Builds a request address. The key is never part of it. */
    private buildUrl(endpoint: string, extra: Record<string, string> = {}): string {
        const params = new URLSearchParams({
            clientProtocol: '1.5',
            connectionData: JSON.stringify(this.hubs.map(h => ({ name: h }))),
            ...extra,
        });
        if (this.connectionToken) { params.set('connectionToken', this.connectionToken); }
        return `${this.baseUrl}/signalr/${endpoint}?${params.toString()}`;
    }

    /** Client identity and API key. */
    private get headers(): Record<string, string> {
        const apiKey = getApiKey();
        return { ...getClientIdentityHeaders(), ...(apiKey ? { 'X-API-Key': apiKey } : {}) };
    }

    /** Options common to every SignalR request. */
    private get requestOptions(): RequestInit {
        return { headers: this.headers, redirect: 'error' };
    }

    /** Remembers an authentication refusal, which waiting does not cure, unlike an unreachable server. Logged once. */
    private noteStatus(status: number): void {
        const refused = status === 401 || status === 403;
        if (refused && !this._refused) {
            log('[SignalR] This T-IA Connect version does not accept the real-time channel from VS Code. The views refresh over HTTP; the Copilot panel needs a newer version of T-IA Connect.');
        }
        this._refused = refused;
    }

    private async negotiate(): Promise<string | null> {
        const url = this.buildUrl('negotiate');
        try {
            const resp = await fetch(url, { method: 'POST', ...this.requestOptions });
            this.noteStatus(resp.status);
            if (!resp.ok) {
                debug(`[SignalR] Negotiate failed: HTTP ${resp.status}`);
                return null;
            }
            const data = await resp.json() as NegotiateResponse;
            return data.ConnectionToken ?? null;
        } catch (err) {
            log(`[SignalR] Negotiate error${err instanceof Error ? `: ${err.name}` : ''}.`);
            return null;
        }
    }

    /** Registers the connection (which gives the first message cursor), then confirms it. Throws when refused. */
    private async startConnection(): Promise<void> {
        const connect = await fetch(this.buildUrl('connect', { transport: 'longPolling' }), { method: 'POST', ...this.requestOptions });
        this.noteStatus(connect.status);
        if (!connect.ok) { throw new Error(`Connect failed: HTTP ${connect.status}`); }
        this.updateCursors(await connect.json() as SignalREnvelope);
        const resp = await fetch(this.buildUrl('start', { transport: 'longPolling' }), this.requestOptions);
        if (!resp.ok) {
            throw new Error(`Start failed: HTTP ${resp.status}`);
        }
    }

    private async sendAbort(): Promise<void> {
        const url = this.buildUrl('abort', { transport: 'longPolling' });
        await fetch(url, { method: 'POST', ...this.requestOptions });
    }

    /** Remembers the position in the message stream and the groups joined; the next poll must send both back. */
    private updateCursors(data: SignalREnvelope): void {
        if (data.C) { this.messageId = data.C; }
        if (data.G) { this.groupsToken = data.G; }
    }

    /** Waits for messages until the session ends; a broken poll reopens the channel later. */
    private async pollLoop(session: number): Promise<void> {
        while (session === this.session) {
            try {
                this.abortController = new AbortController();
                const params: Record<string, string> = { transport: 'longPolling' };
                if (this.messageId) { params['messageId'] = this.messageId; }
                if (this.groupsToken) { params['groupsToken'] = this.groupsToken; }

                const url = this.buildUrl('poll', params);
                const resp = await fetch(url, {
                    signal: this.abortController.signal,
                    ...this.requestOptions,
                });

                if (!resp.ok) {
                    if (session !== this.session) { return; }
                    log(`[SignalR] Poll error: HTTP ${resp.status}`);
                    this.scheduleReconnect();
                    return;
                }

                const data = await resp.json() as SignalREnvelope;
                if (session !== this.session) { return; }
                this.updateCursors(data);

                // Process messages
                if (data.M && Array.isArray(data.M)) {
                    for (const msg of data.M) {
                        if (msg.H && msg.M && msg.A) {
                            for (const handler of this.handlers) {
                                try {
                                    handler(msg.H.toLowerCase(), msg.M, msg.A);
                } catch (err) {
                                    log(`[SignalR] Handler error${err instanceof Error ? `: ${err.name}` : ''}.`);
                                }
                            }
                        }
                    }
                }
            } catch (err: unknown) {
                if (session !== this.session) { return; }
                log(`[SignalR] Poll error${err instanceof Error ? `: ${err.name}` : ''}.`);
                this.scheduleReconnect();
                return;
            }
        }
    }

    /** Plans the next attempt, 5 s at first then up to 60 s (5 min after a refusal), so a refusal never becomes a tight loop. */
    private scheduleReconnect(): void {
        this._connected = false;
        if (!this.wanted) { return; }
        const delay = this._refused ? REFUSED_RECONNECT_DELAY_MS : this.reconnectDelayMs;
        if (!this._refused) {
            this.reconnectDelayMs = Math.min(delay * 2, MAX_RECONNECT_DELAY_MS);
            log(`[SignalR] Reconnecting in ${delay / 1000}s...`);
        }
        this.clearReconnectTimer();
        this.reconnectTimer = setTimeout(() => { void this.connect(); }, delay);
    }
}

// ─── Singleton instance ──────────────────────────────────────────────

let instance: SignalRClient | null = null;

export function getSignalRClient(): SignalRClient {
    if (!instance) {
        instance = new SignalRClient(['jobhub', 'assistanthub']);
    }
    return instance;
}

export function disposeSignalR(): void {
    instance?.disconnect();
    instance = null;
}
