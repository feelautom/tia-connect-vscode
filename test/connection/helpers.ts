import { vi } from 'vitest';

/** One scripted HTTP answer, selected by the path that T-IA Connect would receive. */
export interface ScriptedReply { status?: number; body?: unknown; headers?: Record<string, string> }

/** Licence payload with the exact shape returned by T-IA Connect 3.0.0 on GET /api/license/features. */
export function licenseBody(features: Record<string, boolean>, isValid = true, message = 'License valid (Pro).'): unknown {
    return {
        response: {
            success: true,
            message,
            data: { edition: 'Pro', isValid, features: Object.entries(features).map(([key, enabled]) => ({ key, name: key, enabled })) },
        },
        success: true,
        message,
    };
}

/**
 * Replaces fetch with a scripted T-IA Connect. An unscripted path answers 404 like the product,
 * so a test fails when the extension calls an address that does not exist.
 */
export function stubServer(routes: Record<string, ScriptedReply | (() => ScriptedReply)>) {
    const calls: Array<{ method: string; path: string; url: string; init: any; body: any }> = [];
    const fetchMock = vi.fn(async (input: string, init: any = {}) => {
        const url = new URL(input);
        const method = init.method ?? 'GET';
        calls.push({ method, path: url.pathname + url.search, url: input, init, body: init.body ? JSON.parse(init.body) : undefined });
        const route = routes[`${method} ${url.pathname}`] ?? routes[url.pathname] ?? { status: 404, body: { success: false, message: 'HTTP 404' } };
        const reply = typeof route === 'function' ? route() : route;
        const status = reply.status ?? 200;
        const text = JSON.stringify(reply.body ?? { success: true, message: 'ok', data: {} });
        return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text), headers: new Headers(reply.headers) };
    });
    vi.stubGlobal('fetch', fetchMock);
    /** Calls made to T-IA Connect features, without the background telemetry. */
    const featureCalls = () => calls.filter(call => !call.path.startsWith('/api/telemetry/'));
    return { calls, featureCalls, fetchMock };
}
