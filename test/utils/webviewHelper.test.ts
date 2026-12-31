import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commands, window } from 'vscode';
import { createWebviewWithHeartbeat } from '../../src/utils/webviewHelper';

vi.mock('../../src/views/outputChannel', () => ({ log: vi.fn(), logError: vi.fn() }));

/** Panel whose page never says it is ready, as when VS Code fails to load a webview. */
function silentPanel() {
    return {
        webview: { html: '', onDidReceiveMessage: () => ({ dispose: () => {} }) },
        onDidDispose: () => ({ dispose: () => {} }),
        dispose: vi.fn(),
    };
}

describe('createWebviewWithHeartbeat, page that never loads', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(window, 'createWebviewPanel').mockImplementation((() => silentPanel()) as any);
        commands.reset();
    });
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    it('gives up at once, without waiting for the user to close the error message', async () => {
        const showError = vi.spyOn(window, 'showErrorMessage').mockReturnValue(new Promise(() => {}) as any);
        const settled = vi.fn();
        void createWebviewWithHeartbeat('view', 'Main', () => '').then(settled);
        await vi.advanceTimersByTimeAsync(6000);
        expect(showError).toHaveBeenCalledTimes(1);
        expect(settled).toHaveBeenCalledWith(undefined);
    });

    it('reloads the window when the user asks for it in the message', async () => {
        vi.spyOn(window, 'showErrorMessage').mockResolvedValue('Reload Window' as any);
        const result = createWebviewWithHeartbeat('view', 'Main', () => '');
        await vi.advanceTimersByTimeAsync(6000);
        expect(await result).toBeUndefined();
        expect(commands.executed.map(entry => entry.command)).toEqual(['workbench.action.reloadWindow']);
    });
});
