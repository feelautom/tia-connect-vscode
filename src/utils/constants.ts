export const EXTENSION_ID = 'tiaConnect';
export const OUTPUT_CHANNEL_NAME = 'T-IA Connect';
export const TEMP_DIR_NAME = '.tia-temp';
export const META_FILE_SUFFIX = '.tia-meta.json';
export const ORIGINAL_SCHEME = 'tia-original';

export const COMMANDS = {
    connect: 'tiaConnect.connect',
    disconnect: 'tiaConnect.disconnect',
    refreshProject: 'tiaConnect.refreshProject',
    openBlock: 'tiaConnect.openBlock',
    compileDevice: 'tiaConnect.compileDevice',
    compileBlock: 'tiaConnect.compileBlock',
    exportBlock: 'tiaConnect.exportBlock',
    copilotClear: 'tiaConnect.copilotClear',
    copilotStop: 'tiaConnect.copilotStop',
} as const;

export const CONTEXT_KEYS = {
    connected: 'tiaConnect.connected',
    /** A first detection pass has run; the panel stays empty until then instead of showing a wrong step. */
    setupChecked: 'tiaConnect.setupChecked',
    serverInstalled: 'tiaConnect.serverInstalled',
    serverNotInstalled: 'tiaConnect.serverNotInstalled',
    serverRunning: 'tiaConnect.serverRunning',
    serverNotRunning: 'tiaConnect.serverNotRunning',
    /** T-IA Connect accepted the key and reported a valid licence. */
    accessAccepted: 'tiaConnect.accessAccepted',
    /** T-IA Connect wants a key that the extension does not have, or refused the stored one. */
    needsKey: 'tiaConnect.needsKey',
    /** T-IA Connect accepted the key but has no valid licence. */
    licenseRefused: 'tiaConnect.licenseRefused',
    projectOpen: 'tiaConnect.projectOpen',
    vcsInitialized: 'tiaConnect.vcsInitialized',
    vcsHasRemote: 'tiaConnect.vcsHasRemote',
    hasVcs: 'tiaConnect.hasVcs',
    hasAi: 'tiaConnect.hasAi',
} as const;

export const EDITABLE_LANGUAGES = ['SCL', 'STL'] as const;

export type EditableLanguage = typeof EDITABLE_LANGUAGES[number];
