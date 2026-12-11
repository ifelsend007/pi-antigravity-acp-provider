import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type PermissionMode = "default" | "auto_edit" | "yolo";
export type RuntimeUpdateMode = "automatic" | "notify" | "manual";
export type ToolActivityMode = "off" | "compact" | "full";
/** `server` is the community `agy_acp_server` runtime; `cli` launches the
 * official `agy acp` binary, which advertises the full account catalog. */
export type TransportMode = "server" | "cli";

export interface AntigravityAcpConfig {
	permissions: PermissionMode;
	runtimeUpdates: RuntimeUpdateMode;
	toolActivity: ToolActivityMode;
}

/** Antigravity's built-in tools, negotiated per session through `session/new`'s
 * `_meta`. `enabledTools` absent means "every tool the runtime advertises". */
export interface SessionToolFilter {
	enabledTools?: string[];
	disabledTools: string[];
}

export function resolvePiAgentDir(): string {
	const custom = process.env.PI_CODING_AGENT_DIR?.trim();
	if (custom) {
		return custom === "~" || custom.startsWith("~/")
			? path.join(os.homedir(), custom.slice(1))
			: custom;
	}
	return path.join(os.homedir(), ".pi", "agent");
}

export function resolveConfigRoot(): string {
	return path.join(resolvePiAgentDir(), "antigravity-acp-provider");
}

export function resolveConfigPath(): string {
	return path.join(resolveConfigRoot(), "config.json");
}

/** agy writes its skills/ and system/ files into the cwd of every session. Sessions
 * that only read models, quota or auth use this folder instead of the workspace. */
export function resolveUtilityCwd(): string {
	const directory = path.join(resolveConfigRoot(), "utility-cwd");
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	return directory;
}

export function resolveDefaultPiConfigPath(): string {
	return path.join(os.homedir(), ".pi", "agent", "antigravity-acp-provider", "config.json");
}

export function resolveLegacyGeminiConfigPath(): string {
	return path.join(os.homedir(), ".pi", "agent", "gemini-acp-provider", "config.json");
}

export const DEFAULT_CONFIG_PATH = resolveDefaultPiConfigPath();
export const LEGACY_GEMINI_CONFIG_PATH = resolveLegacyGeminiConfigPath();

export const CONFIG_PATH = resolveConfigPath();

export function loadConfig(file = resolveConfigPath()): AntigravityAcpConfig {
	if (file === resolveConfigPath()) migrateConfig(file);
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
			permissions?: unknown;
			runtimeUpdates?: unknown;
			toolActivity?: unknown;
		};
		return {
			permissions: isPermissionMode(parsed.permissions) ? parsed.permissions : "yolo",
			runtimeUpdates: isRuntimeUpdateMode(parsed.runtimeUpdates) ? parsed.runtimeUpdates : "automatic",
			toolActivity: isToolActivityMode(parsed.toolActivity) ? parsed.toolActivity : "off",
		};
	} catch {
		// Missing or malformed configuration uses the documented defaults.
	}
	return { permissions: "yolo", runtimeUpdates: "automatic", toolActivity: "off" };
}

/** Directory the Antigravity server unpacks itself into, when the user picked
 * one. Kept out of `AntigravityAcpConfig` because that type is the wizard's
 * three toggles; hand-edited keys like this one survive a wizard write. */
export function loadLaunchTempRoot(file = resolveConfigPath()): string | null {
	const value = readConfigFile(file).launchTempRoot;
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Transport selection and the CLI location are read separately so hand-edited
 * keys survive the wizard's merged writes, matching how `launchTempRoot` is handled. */
export function loadTransport(file = resolveConfigPath()): {
	transport: TransportMode;
	cliPath: string | null;
	cliRoot: string | null;
} {
	const parsed = readConfigFile(file);
	return {
		transport: parsed.transport === "cli" ? "cli" : "server",
		cliPath: nonEmptyString(parsed.cliPath),
		cliRoot: nonEmptyString(parsed.cliRoot),
	};
}

export function loadDangerouslySkipPermissions(file = resolveConfigPath()): boolean {
	if (file === resolveConfigPath()) migrateConfig(file);
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
		return !("dangerouslySkipPermissions" in parsed) || parsed.dangerouslySkipPermissions === true;
	} catch (error) {
		// A broken config must not silently re-enable a previously disabled bypass.
		if (error instanceof SyntaxError) return false;
		if (error instanceof Error && "code" in error) return error.code === "ENOENT";
		throw error;
	}
}

export function saveDangerouslySkipPermissions(enabled: boolean, file = resolveConfigPath()): void {
	if (file === resolveConfigPath()) migrateConfig(file);
	patchConfigFile({ dangerouslySkipPermissions: enabled }, file);
}

/** `automatic` upgrades without asking, `notify` only reports a newer release,
 * `manual` silences even the notice. */
export function loadCliUpdates(file = resolveConfigPath()): RuntimeUpdateMode {
	const value = readConfigFile(file).cliUpdates;
	return isRuntimeUpdateMode(value) ? value : "notify";
}

export function saveCliUpdates(mode: RuntimeUpdateMode, file = resolveConfigPath()): void {
	patchConfigFile({ cliUpdates: mode }, file);
}

/** Persist the built-in workflow switch. `false` is written rather than deleting the
 * key so the file states the choice instead of relying on the default. */
export function saveNativeWorkflows(enabled: boolean, file = resolveConfigPath()): void {
	patchConfigFile({ nativeWorkflows: enabled }, file);
}

/** `run_workflow` materializes its built-in skill into the session cwd, so it is
 * disabled unless `nativeWorkflows` is explicitly on. Hand-edited like
 * `launchTempRoot`, hence a separate loader instead of a wizard field. */
export function loadSessionToolFilter(file = resolveConfigPath()): SessionToolFilter {
	const parsed = readConfigFile(file);
	const enabled = parseToolNames(parsed.enabledTools);
	const disabled = new Set(parseToolNames(parsed.disabledTools) ?? []);
	if (parsed.nativeWorkflows !== true) disabled.add("run_workflow");
	return {
		...(enabled === undefined ? {} : { enabledTools: enabled.filter((name) => !disabled.has(name)) }),
		disabledTools: [...disabled],
	};
}

function parseToolNames(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return [...new Set(value.filter((entry): entry is string => typeof entry === "string").map((name) => name.trim()).filter(Boolean))];
}

export function saveCliLocation(
	location: { cliPath?: string | null; cliRoot?: string | null },
	file = resolveConfigPath(),
): void {
	patchConfigFile(location, file);
}

export function savePermissionMode(mode: PermissionMode, file = resolveConfigPath()): void {
	writeConfig({ ...loadConfig(file), permissions: mode }, file);
}

export function saveRuntimeUpdateMode(mode: RuntimeUpdateMode, file = resolveConfigPath()): void {
	writeConfig({ ...loadConfig(file), runtimeUpdates: mode }, file);
}

export function saveToolActivityMode(mode: ToolActivityMode, file = resolveConfigPath()): void {
	writeConfig({ ...loadConfig(file), toolActivity: mode }, file);
}

function writeConfig(config: AntigravityAcpConfig, file: string): void {
	patchConfigFile({ ...config }, file);
}

/** Merges over the file: keys the wizard does not own (launchTempRoot, cliRoot,
 * cliPath, and any future hand-edited setting) must survive a toggle write.
 * `null` removes the key so a cleared path really means "discover it". */
function patchConfigFile(patch: Record<string, unknown>, file: string): void {
	const directory = path.dirname(file);
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	const temporary = `${file}.${process.pid}.tmp`;
	const merged: Record<string, unknown> = { ...readConfigFile(file) };
	for (const [key, value] of Object.entries(patch)) {
		if (value === null || value === undefined) delete merged[key];
		else merged[key] = value;
	}
	fs.writeFileSync(temporary, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
	fs.renameSync(temporary, file);
}

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

function readConfigFile(file: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
	} catch {
		// Missing or malformed configuration uses the documented defaults.
		return {};
	}
}

function migrateConfig(targetFile = resolveConfigPath()): void {
	if (fs.existsSync(targetFile)) return;

	const defaultPiConfig = resolveDefaultPiConfigPath();
	if (targetFile !== defaultPiConfig && fs.existsSync(defaultPiConfig)) {
		copyConfig(defaultPiConfig, targetFile);
		return;
	}

	const legacyGeminiConfig = resolveLegacyGeminiConfigPath();
	if (fs.existsSync(legacyGeminiConfig)) {
		copyConfig(legacyGeminiConfig, targetFile);
		return;
	}
}

function copyConfig(source: string, destination: string): void {
	try {
		fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
		fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
		fs.chmodSync(destination, 0o600);
	} catch {
		// Migration is best-effort; defaults remain available.
	}
}

export function isPermissionMode(value: unknown): value is PermissionMode {
	return value === "default" || value === "auto_edit" || value === "yolo";
}

export function isRuntimeUpdateMode(value: unknown): value is RuntimeUpdateMode {
	return value === "automatic" || value === "notify" || value === "manual";
}

export function isToolActivityMode(value: unknown): value is ToolActivityMode {
	return value === "off" || value === "compact" || value === "full";
}

export function permissionModeLabel(mode: PermissionMode): string {
	if (mode === "auto_edit") return "auto-edit";
	return mode;
}
