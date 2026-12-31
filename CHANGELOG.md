# Changelog

All notable changes to the T-IA Connect for VS Code extension will be documented in this file.

## [2.0.0] - 2026-12-31

**This version links VS Code directly to T-IA Connect.** There is no website sign-in in VS Code any more: you copy the API key from T-IA Connect, you paste it once, and your project appears. It needs T-IA Connect 3.0 or later.

If you already use the extension, the key already stored in VS Code is kept. If VS Code asks for a key, choose **Enter API Key** in the T-IA Connect panel.

### Added
- A first-run guide in four steps. The panel always shows the next step.
- Seven more display languages, after English and French: German, Spanish, Italian, Polish, Brazilian Portuguese, Russian and Simplified Chinese. Any other VS Code language shows English.
- **T-IA Connect: Diagnostic** prepares a report without your key, ready to paste in a support request.
- PLC tests also appear in the Test view of VS Code.

### Changed
- Versions also appear in the Source Control view of VS Code. Both lists always show the same changes.
- New Overview page: one card per device with its order number, firmware and blocks by type, and buttons to ask the Copilot, create a block, compile and export. A click opens a tag table or a data type.
- The Overview, the Copilot panel and the Activity Bar show the current T-IA Connect logo.
- The T-IA Copilot panel is on the right (VS Code 1.106 or later). It opens the first time, then VS Code keeps your choice. With an older VS Code, it is in the Explorer.
- **Run All PLC Tests** runs only the PLC tests, no longer the tests of your other extensions.
- When the open project has unsaved changes, the extension asks what to do before it switches to another project.
- Importing tags no longer replaces existing tags without your approval.
- An AI action that changes your project shows the real result, and the reason given by TIA Portal when it is refused.
- An AI action asks for your approval before it saves the project, runs the PLC tests, or goes online or offline.
- In a folder you have not trusted, nothing is linked to T-IA Connect.
- Commands that work on an item of the project are offered by a right-click on that item, and no longer in the command palette, where they failed.
- The extension sends no usage statistics.

### Fixed
- Functions that failed with T-IA Connect 3.0 work again.
- GitHub Copilot can use the T-IA Connect tools again. The recent versions of VS Code offered them, then refused every call.
- A block that does not compile shows the reason given by TIA Portal.
- A project that fails to open is no longer announced as opened.
- A project or an archive opens from VS Code even when no project is open in T-IA Connect.
- A new STL block is created.
- A PLC test shows its steps when you expand it.
- A block imported from an SCL file appears at once in the project.
- Saving an STL block or importing an STL file now says that T-IA Connect cannot do it yet. TIA Portal used to refuse the text with errors that made no sense. STL blocks are read and created from VS Code, and edited in TIA Portal.
- An SCL call written on several lines is no longer underlined as an error.
- **Detect Orphaned Elements** finds a block deleted in TIA Portal since the last version.
- The question before a hardware import tells what TIA Portal really does: it keeps your devices.
- An export proposes your folder, no longer the root of the disk.
- The number of warnings after compiling a block is the one of TIA Portal.
- When T-IA Connect is too old for a function, VS Code says so instead of showing "HTTP 404".
- A block whose name contains a slash (/) cannot be opened from VS Code yet: the message says so and what to do.
- When TIA Portal refuses a block you save, the faulty line is marked in the editor.
- A pipeline created from a template asks for the values the template needs.
- A pipeline that fails is announced as failed, with the reason.
- In the LAD and FBD view, the names of the pins and variables are shown in full and no longer cross the wires.
- A project opened from VS Code is loaded once. If it cannot be opened, the closed project is no longer shown.
- Source files saved by Windows programs are accepted when you import them.
- Saving a block keeps it in front, and a double-click opens a single tab, for a block as for a tag table, a UDT, a watch table or cross-references.
- The Overview tab takes the name of the project it shows when you switch to another project.
- The waiting line disappears after a cancellation or a failure.
- When the project is closed in T-IA Connect, the panel offers to open one.
- The `.tia-temp` folder is only created when a block is opened.
- After a switch to another project, a block with the same name shows the code of the open project. A tab left from another project is never sent to the open one.
- A deleted block is shown as deleted in the Source Control view, and a commit message is kept exactly as you typed it.
- Version refreshes and exports stop as soon as you disconnect.

### Removed
- The `@tia` name in GitHub Copilot Chat. Ask your question directly in agent mode: Copilot calls the T-IA Connect tools itself.
- Website sign-in and sign-out in VS Code.
- HMI file commands that T-IA Connect 3.0 does not serve.

## [1.0.3] - 2026-07-18

### Security
- Store the local API key in VS Code SecretStorage and migrate legacy settings without normalizing the secret.
- Harden OAuth state generation, one-time validation, token persistence, and sensitive logging.
- Keep API keys out of SignalR query strings and workspace MCP configuration files.
- Add a strict nonce-based CSP, validated messages, safe Markdown rendering, and HTTP(S)-only links to Copilot Chat.
- Require native VS Code confirmation for destructive or industrial AI tool actions and fail closed when license verification is unavailable.

### Fixed
- Treat successful HTTP responses carrying `Success=false` as business failures.
- Restrict unauthenticated local-key retrieval to literal loopback hosts.
- Preserve malformed or ambiguous `.vscode/mcp.json` files instead of overwriting them.
- Exclude local `.codex` coordination metadata from VSIX packages.

### Maintenance
- Update audited development dependencies; `npm audit` reports zero known vulnerabilities.
- Add security and regression coverage, bringing the suite to 221 tests.

## [1.0.2] - 2026-06-02

### Added
- **LAD function block renderer**: 40+ instruction types (TON, TOF, TP, CTU, CTD, CTUD, MOVE, ADD, SUB, MUL, DIV, CMP...) rendered with tinted header, EN/ENO row, and named input/output pins. Connected values (PT, PV, CV, IN1, OUT...) displayed inside each pin row.
- **Auto-detect server port from instance registry**: if T-IA Connect starts on a non-default port (conflict in range 9000–9100), the extension reads `%APPDATA%\FeelAutomCorp\T-IA-Connect\instances.json` and automatically offers to update the configured server URL. Also checked before spawning a new process to avoid duplicates.

### Fixed
- Pre-load project data on connect to avoid a double API call and eliminate a race condition on tree population.

## [1.0.1] - 2026-05-07

### Added
- `X-Client-Id: vscode` header sent on all API requests for server-side client identification.

### Fixed
- Relative image paths in the VSIX package for correct rendering on the VS Code Marketplace.

## [1.0.0] - 2026-05-07

Initial release on the VS Code Marketplace. Combines all features from the 0.x development cycle (Project Explorer, SCL/STL editing, LAD viewer, Source Control, AI integration, PLC Tests, Pipelines, Export/Import, OAuth authentication, server auto-launch).

---

## [0.4.27] - 2026-05-06

### Added
- **GitHub Copilot Chat `@tia` participant**: type `@tia` in GitHub Copilot Chat to interact with your TIA Portal project using natural language. The participant auto-injects project context and uses the registered tools to answer queries and perform actions.
- **30 Language Model Tools**: registered via VS Code Language Model Tools API (`vscode.lm.registerTool`), usable by GitHub Copilot Chat and any VS Code chat participant. Tools cover:
  - **Project** (3): `tia_get_project_overview`, `tia_list_devices`, `tia_save_project`
  - **Blocks** (7): `tia_list_blocks`, `tia_get_block_content`, `tia_get_block_source`, `tia_create_block`, `tia_import_scl`, `tia_export_block`, `tia_delete_block`
  - **Compilation** (2): `tia_compile_device`, `tia_compile_block`
  - **Tags** (3): `tia_list_tag_tables`, `tia_list_tags`, `tia_create_tag`
  - **UDTs** (1): `tia_list_udts`
  - **Cross-references** (1): `tia_get_cross_references`
  - **Online/Download** (3): `tia_download_to_plc`, `tia_go_online`, `tia_go_offline`
  - **PLCSim** (3): `tia_plcsim_status`, `tia_plcsim_read_tag`, `tia_plcsim_write_tag`
  - **Tests** (1): `tia_run_tests`
  - **VCS** (3): `tia_vcs_status`, `tia_vcs_commit`, `tia_vcs_diff`
  - **Pipelines** (2): `tia_pipeline_list`, `tia_pipeline_run`
  - **Hardware** (2): `tia_search_catalog`, `tia_add_device`
- **AI license check**: the `@tia` participant and all 30 LM Tools verify the AI license feature before execution. Prevents wasting GitHub Copilot tokens on calls that would be rejected by the server. Cache with 5-minute TTL.
- **Agentic tool loop**: the `@tia` participant handles multi-turn tool calls — invokes tools, feeds results back to the model, up to 10 turns per interaction.

### Fixed
- `@tia` participant now properly executes tools (was only streaming text without handling `LanguageModelToolCallPart`)
- Use `LanguageModelChatMessage.Assistant(toolCalls)` / `.User(toolResults)` constructors instead of deprecated `content2` property

## [0.4.0] - 2026-05-06

### Added
- **OAuth Authentication**: login/register via browser (t-ia-connect.com), JWT stored in OS keyring (SecretStorage). Silent background polling for token retrieval. Session validation on startup (fast: trust stored token, validate async).
- **Welcome Views**: multi-state sidebar — not authenticated, server not installed, server not running, connected. Context keys drive conditional UI.
- **Server Detection**: auto-detect T-IA Connect installation (exe path + running status) on startup and after auth.
- **Auto API Key**: automatically fetches the local server API key via `GET /api/auth/local-key` (DPAPI-encrypted). No manual copy-paste needed.
- **Project Dashboard**: webview panel showing project stats (devices, blocks, tags), device table with details. Opens automatically on project load, re-openable via tree click.
- **Block Preloading**: SCL/STL blocks are preloaded in background after project load. Cache-first opening (10min TTL) — blocks open near-instantly.
- **Browse Project Files**: file dialog with default folder (`Documents/Automation`), supports .ap17-21 and .zap17-21 (archives).
- **Archive Support**: .zap files prompt for extraction folder, use `retrieveProject` API.
- **Smart Logging**: "not connected" / "not available" messages logged as INFO instead of ERROR when no project is open.
- **Tree State Management**: tree view properly clears on disconnect/stop server, re-populates on connect.

### Changed
- Disconnect menu now properly resets tree view state (`setConnected(false)`)
- API client distinguishes expected "not ready" responses from real errors in logs
- Phase 5 auth does NOT overwrite local API key with cloud profile token

## [0.3.0] - 2026-05-05

### Added
- **Server Launch from VS Code**: when the server is not running, the sidebar offers "Launch Headless" or "Launch with GUI" buttons. Auto-connects after server starts. Loading spinner in sidebar shows real-time progress.
- **Stop Server**: Disconnect menu now offers "Disconnect" (keep server) or "Stop Server" (shut down remotely)
- **Create Block**: right-click a device to create a new block (FB, FC, OB, DB) in any language (SCL, STL, LAD, FBD, GRAPH). SCL/STL use code templates, LAD/FBD/GRAPH use XML generation.
- **LAD/FBD/GRAPH Webview**: graphical SVG rendering of LADDER networks — contacts, coils, boxes (TON, CTU, MOVE, CMP...), wires, parallel branches, interface table
- **Hover documentation fallback**: unknown symbols query the T-IA Connect documentation API, results cached
- **System function blocks**: autocompletion and hover docs for TON, TOF, TP, R_TRIG, F_TRIG, CTU, CTD, CTUD, MOVE, NORM_X, SCALE_X, SEL, MUX with pin tables and code examples
- **Loading spinner**: sidebar shows animated loading spinner for all operations (server launch, project open, block load, compile, export, import, cross-references)
- **Localisation (i18n)**: full French translation — `package.nls.fr.json` for UI and `l10n/bundle.l10n.fr.json` for runtime messages. All user-facing strings are translatable.
- Configurable server executable path (`tiaConnect.executablePath`)
- SignalR connected early in connect() flow (fixes polling fallback during Switch Project)

### Changed
- Requires T-IA Connect server v2.1.620+ (new endpoint: `POST /api/health/shutdown`)
- LicenseGate logs reduced to verbose-only (removes 20+ lines at startup)

## [0.2.2] - 2026-05-05

### Added
- **Multi-project**: switch between TIA Portal projects from VS Code via `T-IA Connect: Switch Project` command. Shows recent projects (history) and available project files. Closes current project, opens selected one, refreshes everything automatically.
- **Switch Project button** in the Project Explorer title bar (folder icon)
- **SCL Signature Help**: shows function parameters when typing `(` — covers all 30+ built-in functions (math, string, conversion, bit operations)
- **SCL Rename Symbol** (F2): rename a local variable across the entire file, handles `#prefix` references
- **SCL Diagnostics**: lightweight syntax checking — detects unclosed VAR sections, missing END_IF/END_FOR/END_WHILE/END_CASE/END_REPEAT, unmatched parentheses, missing block END
- **Cross-file Go-to-Definition**: Ctrl+click on a quoted block name (`"FB_Motor"`) opens that block via the T-IA Connect API

## [0.2.1] - 2026-05-05

### Added
- **SignalR push notifications**: real-time job status updates via SignalR instead of HTTP polling. Automatic fallback to polling if SignalR is unavailable.
- **Test result webview**: detailed test results panel with pass/fail badges, step cards, assertions table, duration, and timestamps. Opens automatically after test execution, re-openable by clicking on a completed test.
- **Auto-export VCS**: automatic silent export every minute + on connect, keeps the Source Control panel up to date without manual action
- **VCS license check**: Source Control panel verifies `hasVcs` license feature (shows lock icon if not licensed)

### Changed
- Job monitoring now uses SignalR (push) with HTTP polling fallback — faster response, less network traffic
- Test failures now show explicit error messages (PLCSim not running, no instance, etc.)

## [0.2.0] - 2026-05-05

### Added
- **Source Control panel**: dedicated tree view in the T-IA Connect sidebar (replaces the native SCM panel)
- **Export Preview**: export project state without committing to detect changes first
- **Diff viewer**: click any changed file to open a read-only side-by-side diff (XML blocks, tags, UDTs, hardware)
- Handles Added (view content), Modified (side-by-side diff), and Removed (view previous content) files
- Title bar actions: Export Preview (eye), Commit (checkmark), Refresh (arrows)

### Changed
- Source Control now uses a custom tree view instead of VS Code's native SCM panel
- Requires T-IA Connect server v2.1.617+ (new endpoints: `export-preview`, `file-content`)

## [0.1.0] - 2026-05-04

### Added
- Project Explorer: browse TIA Portal project structure (devices, blocks, folders)
- SCL/STL editing with syntax highlighting and TextMate grammars
- Auto-reimport SCL/STL blocks into TIA Portal on save
- Optional auto-compile after reimport
- SCL code snippets (FB, FC, OB, DB, IF, FOR, CASE, TON, R_TRIG...)
- Compile device or individual block with progress UI
- Compilation diagnostics displayed in the editor
- Export blocks as SimaticML XML
- Source Control (VCS) integration: commit, push, pull, branch, merge, log
- PLC Tests panel in the T-IA Connect sidebar with license and PLCSim checks
- Run individual tests or entire suite with pass/fail results and step-level details
- Cross-references webview panel for any block type (SCL, STL, LAD, FBD, GRAPH)
- CI/CD Pipelines: list, run, create from templates, execution history
- Tag Tables in Project Explorer: browse tag tables and individual tags with type/address display
- UDTs in Project Explorer: browse User-Defined Types under each device
- Device tree now shows 3 sections: Program Blocks, Tag Tables, UDTs
- Status bar with connection state and project name
- API key authentication with interactive prompt

- Keybinding Ctrl+Shift+B to compile device (auto-picks single device or shows QuickPick)
- Project tree auto-refreshes after successful block reimport
- Conflict detection: warns before reimporting if block was modified in TIA Portal
- Custom SVG icons for block types: OB (blue), FB (green), FC (orange), DB (purple)

### Fixed
- PascalCase normalization for license features and PLCSim status types
- PLCSim status endpoint URL (`/api/simulation/status` instead of `/api/plcsim/status`)
- Job polling log no longer shows `undefined` when server message is empty
