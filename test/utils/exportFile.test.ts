import * as os from 'os';
import * as path from 'path';
import { workspace } from 'vscode';
import { afterEach, describe, expect, it } from 'vitest';
import { exportFileUri } from '../../src/utils/exportFile';

describe('exportFileUri', () => {
    const opened = workspace.workspaceFolders;
    afterEach(() => { (workspace as any).workspaceFolders = opened; });

    it('proposes the open folder, otherwise the folder of the user', () => {
        (workspace as any).workspaceFolders = [{ uri: { fsPath: path.join(os.tmpdir(), 'cell') } }];
        expect(exportFileUri('FB_Motor.scl').fsPath).toBe(path.join(os.tmpdir(), 'cell', 'FB_Motor.scl'));
        (workspace as any).workspaceFolders = undefined;
        expect(exportFileUri('FB_Motor.scl').fsPath).toBe(path.join(os.homedir(), 'FB_Motor.scl'));
    });

    it('replaces what Windows refuses in a file name', () => {
        expect(path.basename(exportFileUri('FC_A/B: "1".scl').fsPath)).toBe('FC_A_B_ _1_.scl');
    });
});
