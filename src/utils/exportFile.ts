import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

/**
 * File proposed by the save dialog of an export: in the open folder, otherwise in the user's own folder. A bare file
 * name would propose the root of the disk, where Windows refuses to write. The characters that Windows forbids in a
 * file name, and TIA Portal accepts in an item name, are replaced by "_".
 */
export function exportFileUri(fileName: string): vscode.Uri {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
    return vscode.Uri.file(path.join(folder, fileName.replace(/[\\/:*?"<>|]/g, '_')));
}
