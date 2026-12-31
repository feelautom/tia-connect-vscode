import * as vscode from 'vscode';
import { getExtensionVersion } from '../api/clientIdentity';

export type TelemetryEventName =
    | 'VSCode_ExtensionActivated'
    | 'VSCode_ExtensionDeactivated'
    | 'VSCode_DesktopDetected'
    | 'VSCode_DesktopConnected'
    | 'VSCode_DesktopConnectionFailed'
    | 'VSCode_CommandExecuted'
    | 'VSCode_SignalRConnected'
    | 'VSCode_SignalRFailed'
    | 'VSCode_McpConfigured'
    | 'VSCode_McpConfigurationFailed';

export type TelemetryMode = 'REST' | 'MCP' | 'SignalR';
export type CommandCategory =
    | 'auth'
    | 'blocks'
    | 'copilot'
    | 'health'
    | 'hmi'
    | 'jobs'
    | 'licensing'
    | 'pipelines'
    | 'project'
    | 'tags'
    | 'tests'
    | 'vcs'
    | 'other';

export type TelemetryErrorCode =
    | 'cancelled'
    | 'forbidden'
    | 'invalid_response'
    | 'offline'
    | 'rate_limited'
    | 'rejected'
    | 'timeout'
    | 'unauthorized'
    | 'unknown'
    | 'unsupported';

export interface TelemetryProperties {
    success?: boolean;
    durationMs?: number;
    mode?: TelemetryMode;
    commandCategory?: CommandCategory;
    errorCode?: TelemetryErrorCode;
    desktopVersion?: string;
}

interface TelemetryPayload extends TelemetryProperties {
    eventName: TelemetryEventName;
    extensionVersion: string;
    vscodeVersion: string;
}

const MODES = new Set<TelemetryMode>(['REST', 'MCP', 'SignalR']);
const COMMAND_CATEGORIES = new Set<CommandCategory>([
    'auth', 'blocks', 'copilot', 'health', 'hmi', 'jobs', 'licensing',
    'pipelines', 'project', 'tags', 'tests', 'vcs', 'other',
]);
const ERROR_CODES = new Set<TelemetryErrorCode>([
    'cancelled', 'forbidden', 'invalid_response', 'offline', 'rate_limited',
    'rejected', 'timeout', 'unauthorized', 'unknown', 'unsupported',
]);

/**
 * Sends nothing. The events of 1.0.3 were never received by any T-IA Connect version and are too many (one per call);
 * they must not start flowing the day the product gets a route. The call sites stay until the short list
 * of messages that replaces them is approved.
 */
export async function trackTelemetry(
    _eventName: TelemetryEventName,
    _properties: TelemetryProperties = {},
): Promise<void> {
    // Intentionally empty.
}

export function buildTelemetryPayload(
    eventName: TelemetryEventName,
    properties: TelemetryProperties = {},
): TelemetryPayload {
    const payload: TelemetryPayload = {
        eventName,
        extensionVersion: getExtensionVersion(),
        vscodeVersion: vscode.version,
    };

    if (typeof properties.success === 'boolean') { payload.success = properties.success; }
    if (typeof properties.durationMs === 'number') { payload.durationMs = boundDuration(properties.durationMs); }
    if (properties.mode !== undefined && MODES.has(properties.mode)) { payload.mode = properties.mode; }
    if (properties.commandCategory !== undefined && COMMAND_CATEGORIES.has(properties.commandCategory)) {
        payload.commandCategory = properties.commandCategory;
    }
    if (properties.errorCode !== undefined && ERROR_CODES.has(properties.errorCode)) {
        payload.errorCode = properties.errorCode;
    }
    if (properties.desktopVersion !== undefined && /^\d+(?:\.\d+){1,3}$/.test(properties.desktopVersion)) {
        payload.desktopVersion = properties.desktopVersion;
    }

    return payload;
}

export function categorizeApiPath(path: string): CommandCategory {
    const normalized = path.toLowerCase();
    if (normalized.startsWith('/api/health')) { return 'health'; }
    if (normalized.includes('/auth/')) { return 'auth'; }
    if (normalized.includes('/copilot')) { return 'copilot'; }
    if (normalized.includes('/hmi/')) { return 'hmi'; }
    if (normalized.includes('/jobs/')) { return 'jobs'; }
    if (normalized.includes('/licens')) { return 'licensing'; }
    if (normalized.includes('/pipelines')) { return 'pipelines'; }
    if (normalized.includes('/source-control') || normalized.includes('/vcs')) { return 'vcs'; }
    if (normalized.includes('/test')) { return 'tests'; }
    if (normalized.includes('/tag') || normalized.includes('/udt') || normalized.includes('/watch-table')) { return 'tags'; }
    if (normalized.includes('/block') || normalized.includes('/external-source')) { return 'blocks'; }
    if (normalized.includes('/project') || normalized.includes('/device')) { return 'project'; }
    return 'other';
}

export function normalizeTelemetryError(error: unknown): TelemetryErrorCode {
    if (error instanceof DOMException && error.name === 'AbortError') { return 'timeout'; }
    if (!(error instanceof Error)) { return 'unknown'; }

    const message = error.message.toLowerCase();
    if (message.includes('cancel')) { return 'cancelled'; }
    if (message.includes('timeout') || message.includes('timed out')) { return 'timeout'; }
    if (message.includes('cannot reach') || message.includes('offline') || message.includes('fetch')) { return 'offline'; }
    if (message.includes('unauthor') || message.includes('authentication')) { return 'unauthorized'; }
    if (message.includes('forbidden') || message.includes('license edition')) { return 'forbidden'; }
    if (message.includes('rate limit') || message.includes('quota')) { return 'rate_limited'; }
    if (message.includes('invalid json') || error instanceof SyntaxError) { return 'invalid_response'; }
    return 'rejected';
}

function boundDuration(value: number): number {
    if (!Number.isFinite(value) || value <= 0) { return 0; }
    return Math.min(60_000, Math.round(value));
}
