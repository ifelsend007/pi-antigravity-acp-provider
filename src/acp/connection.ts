import {
	client,
	methods,
	PROTOCOL_VERSION,
	type ClientConnection,
	RequestError,
	type AuthenticateRequest,
	type InitializeResponse,
	type McpServer,
	type PromptRequest,
	type PromptResponse,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";

import { PACKAGE_VERSION } from "../constants.js";
import { loadSessionToolFilter, type SessionToolFilter } from "../config.js";
import { PI_BRIDGE_SERVER_NAME } from "../mcp/bridge.js";
import { boundedNdjsonStream } from "./bounded-stream.js";
import { abortError, AntigravityAcpError, errorMessage, redact } from "./errors.js";
import { AntigravityProcess, type AntigravityProcessOptions } from "./process.js";
import { PromptWatchdog } from "./prompt-watchdog.js";
import { ResourceExhaustionTracker } from "./quota.js";
import {
	currentModelCatalog,
	decodeSessionState,
	findSessionSelector,
	selectorValues,
	sessionModels,
	splitSessionModelId,
	type AcpModelInfo,
	type AcpNewSessionResponse,
	type SessionSelectorCategory,
	type SessionState,
} from "./session-state.js";

const DEFAULT_OPERATION_TIMEOUT_MS = 120_000;
const EAGER_MCP_SERVERS_VERSION = [1, 5, 26] as const;

type SessionToolMetadata = {
	antigravity: SessionToolFilter & { eagerMcpServers?: string[] };
};

export interface AntigravityConnectionHandlers {
	onUpdate?: (notification: SessionNotification) => void | Promise<void>;
	onPermission?: (request: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
}

export interface AntigravityConnectionOptions extends AntigravityProcessOptions {
	handlers?: AntigravityConnectionHandlers;
	/** Overrides the config file's built-in tool filter. */
	toolFilter?: SessionToolFilter;
	initializeTimeoutMs?: number;
	operationTimeoutMs?: number;
	/** No inbound progress while the model is idle (default 10 minutes). */
	promptIdleTimeoutMs?: number;
	/** No inbound progress while a tool/permission is outstanding (default 60 minutes). */
	promptWorkIdleTimeoutMs?: number;
	maxFrameBytes?: number;
}

export class AntigravityAcpConnection {
	readonly process: AntigravityProcess;
	readonly initialized: Promise<InitializeResponse>;
	private readonly connection: ClientConnection;
	private readonly toolFilter: SessionToolFilter;
	private readonly operationTimeoutMs: number;
	private readonly promptIdleTimeoutMs: number;
	private readonly promptWorkIdleTimeoutMs: number;
	private readonly watchdogs = new Map<string, PromptWatchdog>();
	private readonly exhaustion = new Map<string, ResourceExhaustionTracker>();
	private readonly protocolFailure: Promise<never>;
	private readonly processFailure: Promise<never>;
	private readonly sessions = new Map<string, SessionState>();
	private handlers: AntigravityConnectionHandlers;
	private closePromise?: Promise<void>;

	constructor(options: AntigravityConnectionOptions) {
		this.handlers = options.handlers ?? {};
		this.toolFilter = options.toolFilter ?? loadSessionToolFilter();
		this.operationTimeoutMs = options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
		this.promptIdleTimeoutMs = options.promptIdleTimeoutMs ?? 10 * 60_000;
		this.promptWorkIdleTimeoutMs = options.promptWorkIdleTimeoutMs ?? 60 * 60_000;
		// Validate before spawning a process, including programmatic timeout overrides.
		new PromptWatchdog(this.promptIdleTimeoutMs, this.promptWorkIdleTimeoutMs, () => undefined).dispose();
		this.process = new AntigravityProcess(options);
		this.process.onStderrLine((line) => {
			for (const tracker of this.exhaustion.values()) tracker.noteStderrLine(line);
		});
		let rejectProtocolFailure!: (error: Error) => void;
		this.protocolFailure = new Promise<never>((_resolve, reject) => {
			rejectProtocolFailure = reject;
		});
		// Keep the rejection observed even if output fails while no request is
		// active. Individual operations still race against the original promise.
		void this.protocolFailure.catch(() => undefined);
		this.processFailure = this.process.exited.then(({ code, signal, stderrTail }) => {
			const status = signal ? `signal ${signal}` : `code ${String(code)}`;
			const detail = stderrTail.trim() ? `: ${stderrTail.trim()}` : "";
			throw new AntigravityAcpError(
				"process_exit",
				`Antigravity ACP process exited with ${status}${detail}`,
			);
		});
		// Process exit is expected during close; observe it here while active
		// operations race against the original rejecting promise below.
		void this.processFailure.catch(() => undefined);
		const stream = boundedNdjsonStream(this.process.output, this.process.input, {
			...(options.maxFrameBytes === undefined ? {} : { maxFrameBytes: options.maxFrameBytes }),
			onCompatibilityNoise: () => this.process.recordCompatibilityNoise(),
			onProtocolError: (error) => {
				rejectProtocolFailure(error);
				void this.close().catch(() => undefined);
			},
			closeOnProtocolError: true,
		});
		// Antigravity uses ACP v1 draft fields such as prompt usage and session
		// resume. Opt into the full v1 surface, not the experimental v2 protocol.
		this.connection = client({ name: "pi-antigravity-acp-provider" })
			.onRequest(methods.client.session.requestPermission, async ({ params: request }) => {
				this.exhaustion.get(request.sessionId)?.noteProgress();
				const release = this.watchdogs.get(request.sessionId)?.beginPermission();
				try {
					return (await this.handlers.onPermission?.(request)) ?? { outcome: { outcome: "cancelled" } };
				} finally {
					release?.();
				}
			})
			.onNotification(methods.client.session.update, async ({ params: notification }) => {
				this.watchdogs.get(notification.sessionId)?.noteUpdate(notification);
				this.exhaustion.get(notification.sessionId)?.noteProgress();
				if (notification.update.sessionUpdate === "config_option_update") {
					this.updateSessionState(notification.sessionId, notification.update);
				} else if (notification.update.sessionUpdate === "current_mode_update") {
					const state = this.getSessionState(notification.sessionId);
					if (state.modes) this.sessions.set(notification.sessionId, {
						...state, modes: { ...state.modes, currentModeId: notification.update.currentModeId },
					});
				}
				await this.handlers.onUpdate?.(notification);
			})
			.connect(stream);
		this.initialized = this.withDeadline(
			this.connection.agent.request(methods.agent.initialize, {
				protocolVersion: PROTOCOL_VERSION,
				clientCapabilities: {
					fs: { readTextFile: false, writeTextFile: false },
					terminal: false,
				},
				clientInfo: {
					name: "pi-antigravity-acp-provider",
					title: "Pi Antigravity ACP Provider",
					version: PACKAGE_VERSION,
				},
			}),
			options.initializeTimeoutMs ?? 30_000,
			"initialize",
		);
		// Initialization can outlive a cancelled catalog refresh.
		void this.initialized.catch(() => undefined);
	}

	setHandlers(handlers: AntigravityConnectionHandlers): void {
		this.handlers = handlers;
	}

	async initialize(signal?: AbortSignal): Promise<InitializeResponse> {
		const response = await this.withAbort(this.initialized, signal);
		if (response.protocolVersion !== PROTOCOL_VERSION) {
			await this.close();
			throw new AntigravityAcpError(
				"protocol",
				`Unsupported ACP protocol version ${String(response.protocolVersion)}`,
			);
		}
		return response;
	}

	async authenticate(
		request: AuthenticateRequest,
		signal?: AbortSignal,
		timeoutMs = 180_000,
	): Promise<void> {
		await this.initialize();
		await this.withAbort(
			this.withDeadline(this.connection.agent.request(methods.agent.authenticate, request), timeoutMs, "authenticate"),
			signal,
		);
	}

	async newSession(
		cwd: string,
		signal?: AbortSignal,
		mcpServers: McpServer[] = [],
	): Promise<AcpNewSessionResponse> {
		const initialized = await this.initialize();
		const response = await this.withAbort(
			this.withDeadline(
				this.connection.agent.request(methods.agent.session.new, {
					cwd,
					mcpServers,
					_meta: this.sessionToolMetadata(initialized, mcpServers),
				}),
				this.operationTimeoutMs,
				"session/new",
			),
			signal,
		);
		if (typeof response?.sessionId !== "string" || !response.sessionId) {
			throw new AntigravityAcpError("protocol", "Invalid ACP new-session response");
		}
		const session = { ...response, ...decodeSessionState(response) };
		this.sessions.set(session.sessionId, session);
		return session;
	}

	async loadSession(
		sessionId: string,
		cwd: string,
		mcpServers: McpServer[] = [],
		signal?: AbortSignal,
	): Promise<SessionState> {
		const initialized = await this.initialize();
		const response = await this.withAbort(
			this.withDeadline(
				this.connection.agent.request(methods.agent.session.load, {
					sessionId,
					cwd,
					mcpServers,
					_meta: this.sessionToolMetadata(initialized, mcpServers),
				}),
				this.operationTimeoutMs,
				"session/load",
			),
			signal,
		);
		return this.updateSessionState(sessionId, response);
	}

	async resumeSession(
		sessionId: string,
		cwd: string,
		mcpServers: McpServer[] = [],
		signal?: AbortSignal,
	): Promise<SessionState> {
		const initialized = await this.initialize();
		const response = await this.withAbort(
			this.withDeadline(
				this.connection.agent.request(methods.agent.session.resume, {
					sessionId,
					cwd,
					mcpServers,
					_meta: this.sessionToolMetadata(initialized, mcpServers),
				}),
				this.operationTimeoutMs,
				"session/resume",
			),
			signal,
		);
		return this.updateSessionState(sessionId, response);
	}

	async discoverSessionModels(sessionId: string, signal?: AbortSignal): Promise<AcpModelInfo[]> {
		await this.initialize(signal);
		const initial = this.getSessionState(sessionId);
		const selector = findSessionSelector(initial, "model");
		if (!selector) return sessionModels(initial)?.availableModels ?? [];
		const options = selectorValues(selector);
		const initialSplit = splitSessionModelId(initial, selector.currentValue);
		const originalOption = options.find((option) => option.value === selector.currentValue) ??
			(initialSplit ? options.find((option) => option.value === initialSplit.base) : undefined);
		const original = originalOption ?? { value: initialSplit?.base ?? selector.currentValue, name: initialSplit?.base ?? selector.currentValue };
		const initialThought = findSessionSelector(initial, "thought_level");
		const originalEffort = initialSplit?.effort ?? initialThought?.currentValue;
		const observations = new Map<string, AcpModelInfo[]>();
		if (originalOption) observations.set(originalOption.value, currentModelCatalog(initial, originalOption));
		let probeFailed = false;
		let probeError: unknown;
		let probed = false;
		try {
			for (const option of options) {
				if (observations.has(option.value)) continue;
				probed = true;
				await this.setModel(sessionId, option.value, signal);
				const state = this.getSessionState(sessionId);
				if (findSessionSelector(state, "model")?.currentValue !== option.value) {
					throw new AntigravityAcpError("protocol", `Antigravity did not confirm discovered model '${option.value}'`);
				}
				observations.set(option.value, currentModelCatalog(state, option));
			}
		} catch (error) {
			probeFailed = true;
			probeError = error;
		}
		if (probed) {
			try {
				await this.restoreDiscoveredSelection(sessionId, original, originalEffort, signal);
			} catch (restoreError) {
				if (probeFailed) {
					const describe = (cause: unknown) => cause instanceof AntigravityAcpError
						? `${cause.code}: ${errorMessage(cause)}`
						: errorMessage(cause);
					throw new AggregateError(
						[probeError, restoreError],
						`Antigravity model discovery failed (${describe(probeError)}) and restoring selection also failed (${describe(restoreError)})`,
					);
				}
				throw restoreError;
			}
		}
		if (probeFailed) throw probeError;
		const seen = new Set<string>();
		const available: AcpModelInfo[] = [];
		for (const option of options) {
			for (const entry of observations.get(option.value) ?? []) {
				if (seen.has(entry.modelId)) continue;
				seen.add(entry.modelId);
				available.push(entry);
			}
		}
		return available;
	}

	private async restoreDiscoveredSelection(
		sessionId: string,
		original: { value: string; name: string },
		effort: string | undefined,
		signal?: AbortSignal,
	): Promise<void> {
		await this.setModel(sessionId, original.value, signal);
		const state = this.getSessionState(sessionId);
		if (findSessionSelector(state, "model")?.currentValue !== original.value) {
			throw new AntigravityAcpError("protocol", `Antigravity did not restore original model '${original.value}'`);
		}
		const currentEffort = findSessionSelector(state, "thought_level")?.currentValue;
		if (effort !== undefined) {
			if (currentEffort !== effort) await this.setModel(sessionId, `${original.value}-${effort}`, signal);
			const restored = this.getSessionState(sessionId);
			if (findSessionSelector(restored, "model")?.currentValue !== original.value ||
				findSessionSelector(restored, "thought_level")?.currentValue !== effort) {
				throw new AntigravityAcpError("protocol", `Antigravity did not restore original model '${original.value}' and thought_level '${effort}'`);
			}
		}
	}

	async setModel(sessionId: string, modelId: string, signal?: AbortSignal): Promise<void> {
		await this.initialize(signal);
		// Match the live selectors, not a fixed suffix list: future servers may
		// advertise levels such as `off`. Exact native model IDs take precedence.
		const state = this.getSessionState(sessionId);
		const split = splitSessionModelId(state, modelId);
		if (split) {
			const baseConfirmed = findSessionSelector(state, "model")?.currentValue === split.base ||
				await this.applySelector(sessionId, "model", split.base, signal);
			if (baseConfirmed) {
				// Changing the base may replace the effort selector. Require a fresh
				// confirmation; never report a partially applied selection as success.
				if (!await this.applySelector(sessionId, "thought_level", split.effort, signal)) {
					throw new AntigravityAcpError("protocol", "Antigravity did not confirm the requested thought_level selection");
				}
				if (findSessionSelector(this.getSessionState(sessionId), "model")?.currentValue !== split.base) {
					throw new AntigravityAcpError("protocol", "Antigravity changed the model during thought_level selection");
				}
				return;
			}
		}
		if (await this.applySelector(sessionId, "model", modelId, signal)) return;
		// Older official Antigravity builds still implement this removed draft
		// method. Preserve its classified auth/transport errors and their causes.
		await this.withAbort(
			this.withDeadline(
				this.connection.agent.request("session/set_model", { sessionId, modelId }),
				this.operationTimeoutMs,
				"session/set_model",
			),
			signal,
		);
	}

	async setMode(sessionId: string, modeId: string, signal?: AbortSignal): Promise<void> {
		await this.initialize(signal);
		if (await this.setSelector(sessionId, "mode", modeId, signal)) return;
		await this.withAbort(
			this.withDeadline(
				this.connection.agent.request(methods.agent.session.setMode, { sessionId, modeId }),
				this.operationTimeoutMs,
				"session/set_mode",
			),
			signal,
		);
		const state = this.getSessionState(sessionId);
		if (state.modes) this.sessions.set(sessionId, { ...state, modes: { ...state.modes, currentModeId: modeId } });
	}

	getSessionState(sessionId: string): SessionState {
		return this.sessions.get(sessionId) ?? {};
	}

	private sessionToolMetadata(initialized: InitializeResponse, mcpServers: readonly McpServer[]): SessionToolMetadata {
		const eager = supportsEagerMcpServers(initialized.agentInfo?.version) &&
			mcpServers.some((server) => server.name === PI_BRIDGE_SERVER_NAME)
			? [PI_BRIDGE_SERVER_NAME]
			: [];
		return {
			antigravity: eager.length > 0
				? { ...this.toolFilter, eagerMcpServers: eager }
				: this.toolFilter,
		};
	}

	/** A parked Pi tool gets the bounded work-inactivity window, not an absolute deadline. */
	holdPromptWatchdog(sessionId: string): () => void {
		return this.watchdogs.get(sessionId)?.hold() ?? (() => undefined);
	}

	async prompt(request: PromptRequest, signal?: AbortSignal): Promise<PromptResponse> {
		if (signal?.aborted) throw abortError();
		const pending = this.withProgressWatchdog(request);
		if (!signal) return pending;

		return new Promise<PromptResponse>((resolve, reject) => {
			let settled = false;
			let aborting = false;
			let cancelTimer: ReturnType<typeof setTimeout> | undefined;
			const finish = (callback: () => void) => {
				if (settled) return;
				settled = true;
				if (cancelTimer) clearTimeout(cancelTimer);
				signal.removeEventListener("abort", onAbort);
				callback();
			};
			const onAbort = () => {
				if (aborting) return;
				aborting = true;
				void this.cancel(request.sessionId).catch(() => undefined);
				cancelTimer = setTimeout(() => {
					void this.close().finally(() => finish(() => reject(abortError())));
				}, 1_500);
				cancelTimer.unref?.();
			};
			signal.addEventListener("abort", onAbort, { once: true });
			if (signal.aborted) onAbort();
			pending.then(
				(value) => {
					if (aborting) finish(() => reject(abortError()));
					else finish(() => resolve(value));
				},
				(error: unknown) => finish(() => reject(aborting ? abortError() : error)),
			);
		});
	}

	async cancel(sessionId: string): Promise<void> {
		await this.connection.agent.notify(methods.agent.session.cancel, { sessionId });
	}

	get closed(): boolean {
		return this.closePromise !== undefined || this.connection.signal.aborted || !this.process.alive;
	}

	async close(): Promise<void> {
		(this.connection as ClientConnection | undefined)?.close();
		this.closePromise ??= this.process.close();
		await this.closePromise;
	}

	private updateSessionState(sessionId: string, response: unknown): SessionState {
		const state = { ...this.sessions.get(sessionId), ...decodeSessionState(response) };
		this.sessions.set(sessionId, state);
		return state;
	}

	private async setSelector(
		sessionId: string,
		category: SessionSelectorCategory,
		value: string,
		signal?: AbortSignal,
	): Promise<boolean> {
		if (!findSessionSelector(this.getSessionState(sessionId), category)) return false;
		if (await this.applySelector(sessionId, category, value, signal)) return true;
		throw new AntigravityAcpError("protocol", `Antigravity did not confirm the requested ${category} selection`);
	}

	/** A silent mismatch permits model selection to try the legacy method.
	 * Real request failures must propagate without being treated as mismatches. */
	private async applySelector(
		sessionId: string,
		category: SessionSelectorCategory,
		value: string,
		signal?: AbortSignal,
	): Promise<boolean> {
		const selector = findSessionSelector(this.sessions.get(sessionId) ?? {}, category);
		if (!selector) return false;
		const response = await this.withAbort(
			this.withDeadline(
				this.connection.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: selector.id, value }),
				this.operationTimeoutMs,
				"session/set_config_option",
			),
			signal,
		);
		const state = this.updateSessionState(sessionId, response);
		return findSessionSelector(state, category)?.currentValue === value;
	}

	private async withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
		// The operation has already started. Observe it before any cancellation
		// branch closes the transport, even when we will not await its result.
		void promise.catch(() => undefined);
		if (!signal) return promise;
		if (signal.aborted) {
			await this.close();
			throw abortError();
		}
		return new Promise<T>((resolve, reject) => {
			const abort = () => {
				void this.close();
				reject(abortError());
			};
			signal.addEventListener("abort", abort, { once: true });
			promise.then(
				(value) => {
					signal.removeEventListener("abort", abort);
					resolve(value);
				},
				(error: unknown) => {
					signal.removeEventListener("abort", abort);
					reject(classifyError(error));
				},
			);
		});
	}

	private async withProgressWatchdog(request: PromptRequest): Promise<PromptResponse> {
		if (this.watchdogs.has(request.sessionId)) {
			throw new AntigravityAcpError("invalid_input", "An ACP prompt is already running for this session");
		}
		let rejectStall!: (error: Error) => void;
		const stalled = new Promise<never>((_resolve, reject) => { rejectStall = reject; });
		const watchdog = new PromptWatchdog(this.promptIdleTimeoutMs, this.promptWorkIdleTimeoutMs, (busy, ms) => {
			const detail = this.process.stderrTail.trim() ? `: ${this.process.stderrTail.trim()}` : "";
			rejectStall(new AntigravityAcpError("timeout",
				`Antigravity ACP session/prompt timed out: no ${busy ? "tool/permission " : ""}progress for ${ms}ms${detail}`));
			void this.close().catch(() => undefined);
		});
		// agy retries a 429 without updating or answering; fail the prompt before the idle watchdog.
		const exhaustion = new ResourceExhaustionTracker((message) => {
			rejectStall(new AntigravityAcpError("quota", message));
			void this.close().catch(() => undefined);
		});
		this.watchdogs.set(request.sessionId, watchdog);
		this.exhaustion.set(request.sessionId, exhaustion);
		watchdog.arm();
		try {
			return await Promise.race([
				this.connection.agent.request(methods.agent.session.prompt, request).catch((error: unknown) => { throw classifyError(error); }),
				this.protocolFailure, this.processFailure, stalled,
			]);
		} finally {
			watchdog.dispose();
			exhaustion.dispose();
			this.watchdogs.delete(request.sessionId);
			this.exhaustion.delete(request.sessionId);
		}
	}

	private async withDeadline<T>(promise: Promise<T>, timeoutMs: number, phase: string): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				promise.catch((error: unknown) => {
					throw classifyError(error);
				}),
				this.protocolFailure,
				this.processFailure,
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => {
						const detail = this.process.stderrTail.trim() ? `: ${this.process.stderrTail.trim()}` : "";
						void this.close();
						reject(new AntigravityAcpError("timeout", `Antigravity ACP ${phase} timed out after ${timeoutMs}ms${detail}`));
					}, timeoutMs);
					timer.unref?.();
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}
}

function classifyError(error: unknown): Error {
	if (error instanceof AntigravityAcpError) return error;
	const structured =
		error instanceof RequestError
			? error
			: error &&
				  typeof error === "object" &&
				  typeof (error as { code?: unknown }).code === "number" &&
				  typeof (error as { message?: unknown }).message === "string"
				? (error as { code: number; message: string; data?: unknown })
				: undefined;
	if (structured) {
		const detail = structuredErrorDetail(structured.data);
		const message = detail ? `${structured.message}: ${detail}` : structured.message;
		if (structured.code === -32000) {
			return new AntigravityAcpError("auth", `Antigravity authentication required: ${message}`, {
				cause: error,
			});
		}
		return new AntigravityAcpError("protocol", `Antigravity ACP error ${structured.code}: ${message}`, {
			cause: error,
		});
	}
	return error instanceof Error ? error : new Error(String(error));
}

function structuredErrorDetail(data: unknown): string | undefined {
	if (!data || typeof data !== "object") return undefined;
	const detail = (data as { details?: unknown }).details;
	if (typeof detail === "string") return detail.trim() ? redact(detail.trim()) : undefined;
	if (detail === undefined || detail === null) return undefined;
	try {
		const serialized = JSON.stringify(detail);
		return serialized && serialized !== "{}" ? redact(serialized) : undefined;
	} catch {
		return undefined;
	}
}

function supportsEagerMcpServers(version: string | undefined): boolean {
	const normalized = version?.trim().replace(/^(?:agy_acp_server_)?v?/iu, "") ?? "";
	const match = /^(\d+)\.(\d+)\.(\d+)(?:[.+-]|$)/u.exec(normalized);
	if (!match) return false;
	for (let index = 0; index < EAGER_MCP_SERVERS_VERSION.length; index++) {
		const difference = Number(match[index + 1]) - EAGER_MCP_SERVERS_VERSION[index]!;
		if (difference !== 0) return difference > 0;
	}
	return true;
}
