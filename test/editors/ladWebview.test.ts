import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getBlockDetails, createWebviewWithHeartbeat } = vi.hoisted(() => ({
    getBlockDetails: vi.fn(),
    createWebviewWithHeartbeat: vi.fn(),
}));
vi.mock('../../src/api/blocks', () => ({ getBlockDetails }));
vi.mock('../../src/utils/webviewHelper', () => ({ createWebviewWithHeartbeat }));

/** Panel whose closing can be triggered by the test, as when the user closes the tab. */
function fakePanel() {
    let onDispose = () => {};
    return {
        reveal: vi.fn(),
        onDidDispose: (callback: () => void) => { onDispose = callback; return { dispose: () => {} }; },
        close: () => onDispose(),
    };
}

describe('openLadWebview', () => {
    let openLadWebview: typeof import('../../src/editors/ladWebview').openLadWebview;

    beforeEach(async () => {
        vi.resetModules();
        getBlockDetails.mockReset().mockResolvedValue({ Name: 'Main', Networks: [] });
        createWebviewWithHeartbeat.mockReset().mockImplementation(async () => fakePanel());
        ({ openLadWebview } = await import('../../src/editors/ladWebview'));
    });

    it('opens one tab when the same block is opened twice before the first tab is ready', async () => {
        await Promise.all([openLadWebview('PLC_1', 'Main', 'LAD'), openLadWebview('PLC_1', 'Main', 'LAD')]);
        expect(createWebviewWithHeartbeat).toHaveBeenCalledTimes(1);
        expect(getBlockDetails).toHaveBeenCalledTimes(1);
    });

    it('opens one tab per block when two different blocks are opened together', async () => {
        await Promise.all([openLadWebview('PLC_1', 'Main', 'LAD'), openLadWebview('PLC_2', 'Main', 'LAD')]);
        expect(createWebviewWithHeartbeat).toHaveBeenCalledTimes(2);
    });

    it('can open the block again after a failed opening', async () => {
        createWebviewWithHeartbeat.mockResolvedValueOnce(undefined);
        await openLadWebview('PLC_1', 'Main', 'LAD');
        await openLadWebview('PLC_1', 'Main', 'LAD');
        expect(createWebviewWithHeartbeat).toHaveBeenCalledTimes(2);
    });

    it('can open the block again after an unexpected error', async () => {
        createWebviewWithHeartbeat.mockRejectedValueOnce(new Error('window closing'));
        await expect(openLadWebview('PLC_1', 'Main', 'LAD')).rejects.toThrow('window closing');
        await openLadWebview('PLC_1', 'Main', 'LAD');
        expect(createWebviewWithHeartbeat).toHaveBeenCalledTimes(2);
    });

    it('brings the open tab to the front, then opens a new one once it is closed', async () => {
        const panel = fakePanel();
        createWebviewWithHeartbeat.mockResolvedValueOnce(panel);
        await openLadWebview('PLC_1', 'Main', 'LAD');
        await openLadWebview('PLC_1', 'Main', 'LAD');
        expect(panel.reveal).toHaveBeenCalledTimes(1);
        panel.close();
        await openLadWebview('PLC_1', 'Main', 'LAD');
        expect(createWebviewWithHeartbeat).toHaveBeenCalledTimes(2);
    });
});
