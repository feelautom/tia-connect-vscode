import { beforeEach, describe, expect, it, vi } from 'vitest';

const { createWebviewWithHeartbeat } = vi.hoisted(() => ({ createWebviewWithHeartbeat: vi.fn() }));
vi.mock('../../src/utils/webviewHelper', () => ({ createWebviewWithHeartbeat }));
vi.mock('../../src/views/outputChannel', () => ({ log: vi.fn(), logError: vi.fn() }));
vi.mock('../../src/api/tags', () => ({
    getTagsInTable: vi.fn(async () => []),
    getUdtDetails: vi.fn(async () => ({ Name: 'X', Members: [] })),
    getWatchTableDetails: vi.fn(async () => ({ Name: 'X', Entries: [] })),
}));
vi.mock('../../src/api/blocks', () => ({ getCrossReferences: vi.fn(async () => ({ SourceCount: 0, Sources: [] })) }));

type Open = (deviceName: string, name: string) => Promise<void>;
const views: [string, () => Promise<Open>][] = [
    ['tag table', async () => (await import('../../src/editors/tagTableWebview')).openTagTableWebview],
    ['UDT', async () => (await import('../../src/editors/udtWebview')).openUdtWebview],
    ['watch table', async () => (await import('../../src/editors/watchTableWebview')).openWatchTableWebview],
    ['cross-references', async () => (await import('../../src/editors/crossRefWebview')).openCrossRefWebview],
];

describe.each(views)('%s view', (_name, load) => {
    let open: Open;
    let reveal: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
        vi.resetModules();
        reveal = vi.fn();
        createWebviewWithHeartbeat.mockReset()
            .mockImplementation(async () => ({ reveal, onDidDispose: () => ({ dispose: () => {} }) }));
        open = await load();
    });

    it('opens one tab on a double-click, then brings it to the front', async () => {
        await Promise.all([open('PLC_1', 'X'), open('PLC_1', 'X')]);
        expect(createWebviewWithHeartbeat).toHaveBeenCalledTimes(1);
        await open('PLC_1', 'X');
        expect(createWebviewWithHeartbeat).toHaveBeenCalledTimes(1);
        expect(reveal).toHaveBeenCalledTimes(1);
    });

    it('opens one tab per device', async () => {
        await Promise.all([open('PLC_1', 'X'), open('PLC_2', 'X')]);
        expect(createWebviewWithHeartbeat).toHaveBeenCalledTimes(2);
    });

    it('does not show the tab of another project that has the same names', async () => {
        const { setTabProject } = await import('../../src/utils/singleOpening');
        setTabProject('C:\\a\\Cell.ap21');
        await open('PLC_1', 'X');
        setTabProject('C:\\b\\Test.ap21');
        await open('PLC_1', 'X');
        expect(createWebviewWithHeartbeat).toHaveBeenCalledTimes(2);
        expect(reveal).not.toHaveBeenCalled();
    });

    it('can be opened again after a failed opening', async () => {
        createWebviewWithHeartbeat.mockRejectedValueOnce(new Error('window closing'));
        await expect(open('PLC_1', 'X')).rejects.toThrow('window closing');
        await open('PLC_1', 'X');
        expect(createWebviewWithHeartbeat).toHaveBeenCalledTimes(2);
    });
});
