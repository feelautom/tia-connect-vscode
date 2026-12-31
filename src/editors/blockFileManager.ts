import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { createHash } from 'crypto';
import { isSameProject } from '../api/project';
import { BlockMetadata } from '../api/types';
import { TEMP_DIR_NAME, META_FILE_SUFFIX } from '../utils/constants';

/** Folders made by `projectFolder`; `cleanup` deletes nothing else. */
const PROJECT_FOLDER = /\.[0-9a-f]{8}$/;

/**
 * Manages temporary files for block editing.
 * Each block gets a .scl/.stl file + a .tia-meta.json metadata file, in one folder per project and device: a tab left
 * open on a project must never receive, nor send, the block of the same name of another project.
 */
export class BlockFileManager {
    private readonly tempDir: string;

    /**
     * Only chooses the folder: it is created with the first block written, because the extension also starts in
     * folders that the user has not trusted, where nothing may be written.
     */
    constructor() {
        // Use workspace folder or fallback to OS temp
        const wsFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        this.tempDir = wsFolder
            ? path.join(wsFolder, TEMP_DIR_NAME)
            : path.join(os.tmpdir(), 'tia-connect');
    }

    /**
     * Path of the file of a block: different for two projects, two devices or two block names. Without a project the
     * file is placed directly in the temporary folder.
     */
    getBlockFilePath(deviceName: string, blockName: string, language: string, project?: string): string {
        const ext = language.toUpperCase() === 'STL' ? '.stl' : '.scl';
        const safeName = `${this.sanitize(deviceName)}_${this.sanitize(blockName)}${ext}`;
        return project
            ? path.join(this.tempDir, this.projectFolder(project), this.sanitize(deviceName), safeName)
            : path.join(this.tempDir, safeName);
    }

    /** Get the metadata file path for a block file */
    getMetaFilePath(blockFilePath: string): string {
        return blockFilePath + META_FILE_SUFFIX;
    }

    /**
     * Writes the text of a block and its metadata, creating the folder on first use. `project` is the project the text
     * was read from: a file without it cannot be sent back. A file holding text that is not in TIA Portal is left as it
     * is, metadata included, unless `discardUnsent` is set after the user agreed. Returns the path of the file in both
     * cases. Throws when the disk refuses.
     */
    writeBlock(deviceName: string, blockName: string, language: string, content: string, modifiedDate?: string, project?: string, discardUnsent = false): string {
        const filePath = this.getBlockFilePath(deviceName, blockName, language, project);
        if (!discardUnsent && this.hasUnsentText(filePath)) { return filePath; }
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, content, 'utf-8');

        const meta: BlockMetadata = {
            deviceName,
            blockName,
            blockType: '',
            language,
            exportedAt: new Date().toISOString(),
            modifiedDate,
            project,
            tiaTextHash: this.textHash(content),
        };
        fs.writeFileSync(this.getMetaFilePath(filePath), JSON.stringify(meta, null, 2), 'utf-8');

        return filePath;
    }

    /**
     * Tells whether a block file holds text that is not in TIA Portal, so that exists nowhere else. When it cannot be
     * known (no fingerprint, unreadable file) the answer is true: keeping a useless file costs less than losing work.
     */
    hasUnsentText(filePath: string): boolean {
        if (!fs.existsSync(filePath)) { return false; }
        const known = this.readMetadata(filePath)?.tiaTextHash;
        try {
            return !known || this.textHash(fs.readFileSync(filePath, 'utf-8')) !== known;
        } catch {
            return true;
        }
    }

    /**
     * Records that TIA Portal accepted `content`. The text sent is recorded, not the file: it may have been saved again
     * during the import. Does nothing without metadata. Throws when the disk refuses.
     */
    markSent(filePath: string, content: string): void {
        const meta = this.readMetadata(filePath);
        if (!meta) { return; }
        fs.writeFileSync(this.getMetaFilePath(filePath), JSON.stringify({ ...meta, tiaTextHash: this.textHash(content) }, null, 2), 'utf-8');
    }

    /** Read metadata for a given block file */
    readMetadata(blockFilePath: string): BlockMetadata | null {
        const metaPath = this.getMetaFilePath(blockFilePath);
        if (!fs.existsSync(metaPath)) { return null; }

        try {
            const raw = fs.readFileSync(metaPath, 'utf-8');
            return JSON.parse(raw) as BlockMetadata;
        } catch {
            return null;
        }
    }

    /** Check if a file is a managed block file */
    isManagedFile(filePath: string): boolean {
        const normFile = path.normalize(filePath).toLowerCase();
        const normDir = path.normalize(this.tempDir).toLowerCase();
        return normFile.startsWith(normDir) && !normFile.endsWith(META_FILE_SUFFIX.toLowerCase());
    }

    /** Tells whether this block of this project was read less than `maxAgeMs` ago. Always false without a project. */
    hasCachedBlock(deviceName: string, blockName: string, language: string, project: string | undefined, maxAgeMs = 10 * 60 * 1000): boolean {
        const filePath = this.getBlockFilePath(deviceName, blockName, language, project);
        if (!fs.existsSync(filePath)) { return false; }
        const meta = this.readMetadata(filePath);
        if (!meta || !isSameProject(meta.project, project)) { return false; }
        const age = Date.now() - new Date(meta.exportedAt).getTime();
        return age < maxAgeMs;
    }

    /**
     * Removes the block files whose text is in TIA Portal, then the folders made by {@link projectFolder} left empty. A
     * file holding other text stays with its metadata, and so do the files of `keep` and any other folder. Never throws.
     */
    cleanup(keep: ReadonlySet<string> = new Set()): void {
        this.cleanFolder(this.tempDir, name => PROJECT_FOLDER.test(name), new Set([...keep].map(file => this.pathKey(file))));
    }

    /** Cleans one folder and those of its folders accepted by `enter`; what a project folder contains is always accepted. */
    private cleanFolder(folder: string, enter: (name: string) => boolean, keep: ReadonlySet<string>): void {
        if (!fs.existsSync(folder)) { return; }
        try {
            for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
                const target = path.join(folder, entry.name);
                try {
                    if (entry.isDirectory()) {
                        if (!enter(entry.name)) { continue; }
                        this.cleanFolder(target, () => true, keep);
                        if (fs.readdirSync(target).length === 0) { fs.rmdirSync(target); }
                    } else if (!entry.name.endsWith(META_FILE_SUFFIX)) {
                        if (keep.has(this.pathKey(target)) || this.hasUnsentText(target)) { continue; }
                        fs.unlinkSync(target);
                        fs.rmSync(this.getMetaFilePath(target), { force: true });
                    } else if (!fs.existsSync(target.slice(0, -META_FILE_SUFFIX.length))) {
                        fs.rmSync(target, { force: true });
                    }
                } catch { /* a file in use stays: the next cleanup removes it */ }
            }
        } catch { /* an unreadable folder stays as it is */ }
    }

    /** Form of a path used to compare two of them. VS Code writes the drive letter in lower case, Windows ignores the case. */
    private pathKey(filePath: string): string {
        const full = path.resolve(filePath);
        return process.platform === 'win32' ? full.toLowerCase() : full;
    }

    /** Fingerprint of a text, the same whatever its line endings and with or without a byte order mark, which editors change alone. */
    private textHash(text: string): string {
        return createHash('sha256').update(text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')).digest('hex');
    }

    /** Folder of a project: its short name to be recognised, and a hash of its whole path because names repeat. */
    private projectFolder(project: string): string {
        const name = (project.split(/[\\/]/).pop() ?? '').replace(/\.ap\d+$/i, '');
        return `${name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)}.${this.shortHash(project.replace(/\//g, '\\'))}`;
    }

    /** Name accepted by Windows. A hash is added when characters were replaced, or "FB/1" and "FB 1" would share a file. */
    private sanitize(name: string): string {
        const safe = name.replace(/[^a-zA-Z0-9_-]/g, '_');
        return safe === name ? safe : `${safe}-${this.shortHash(name)}`;
    }

    /** Eight hexadecimal digits, the same whatever the case, like Windows paths and TIA Portal names. */
    private shortHash(value: string): string {
        return createHash('sha256').update(value.toLowerCase()).digest('hex').slice(0, 8);
    }
}
