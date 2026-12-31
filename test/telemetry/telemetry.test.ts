import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    buildTelemetryPayload,
    categorizeApiPath,
    normalizeTelemetryError,
    trackTelemetry,
} from '../../src/telemetry/telemetry';

describe('privacy-safe telemetry', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('serializes only allowlisted fields and bounds durations', () => {
        const payload = buildTelemetryPayload('VSCode_CommandExecuted', {
            success: false,
            durationMs: 999_999,
            mode: 'REST',
            commandCategory: 'blocks',
            errorCode: 'rejected',
            desktopVersion: '2.2.840',
            token: 'secret-token',
            path: 'D:\\Sensitive\\Project.ap20',
            message: 'raw PLC response',
        } as any);

        expect(payload).toEqual({
            eventName: 'VSCode_CommandExecuted',
            extensionVersion: '1.0.3-test',
            vscodeVersion: '1.99.0-test',
            success: false,
            durationMs: 60_000,
            mode: 'REST',
            commandCategory: 'blocks',
            errorCode: 'rejected',
            desktopVersion: '2.2.840',
        });
        expect(JSON.stringify(payload)).not.toContain('secret-token');
        expect(JSON.stringify(payload)).not.toContain('Sensitive');
        expect(JSON.stringify(payload)).not.toContain('raw PLC');
    });

    it('drops runtime values outside the allowlists', () => {
        const payload = buildTelemetryPayload('VSCode_CommandExecuted', {
            success: 'yes',
            durationMs: 'forever',
            mode: 'raw-mode',
            commandCategory: 'D:\\Sensitive',
            errorCode: 'token=secret',
            desktopVersion: '2.2.840\r\nX-Injected: yes',
        } as any);

        expect(payload).toEqual({
            eventName: 'VSCode_CommandExecuted',
            extensionVersion: '1.0.3-test',
            vscodeVersion: '1.99.0-test',
        });
    });

    it('sends nothing, whatever the event, until the new list is approved', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        await trackTelemetry('VSCode_ExtensionActivated', { success: true, mode: 'REST' });
        await trackTelemetry('VSCode_CommandExecuted', { success: true, commandCategory: 'vcs' });

        expect(fetchMock).not.toHaveBeenCalled();
        vi.unstubAllGlobals();
    });

    it('normalizes paths and errors without returning raw messages', () => {
        expect(categorizeApiPath('/api/devices/PLC_1/blocks/SecretBlock')).toBe('blocks');
        expect(categorizeApiPath('/api/source-control/status')).toBe('vcs');
        expect(normalizeTelemetryError(new Error('Cannot reach server at a private URL'))).toBe('offline');
        expect(normalizeTelemetryError(new Error('Authentication failed for token abc'))).toBe('unauthorized');
    });
});
