import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { loadSessionToolFilter, resolveConfigPath } from "../src/config.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const configPath = resolveConfigPath();
const originalConfig = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : undefined;
const directories: string[] = [];

afterEach(() => {
	if (originalConfig === undefined) fs.rmSync(configPath, { force: true });
	else fs.writeFileSync(configPath, originalConfig);
	for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function writeConfig(config: Record<string, unknown>): void {
	fs.mkdirSync(path.dirname(configPath), { recursive: true });
	fs.writeFileSync(configPath, JSON.stringify(config));
}

function setup(cwd: string, env: Record<string, string> = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-native-workflows-"));
	directories.push(root);
	const log = path.join(root, "calls.jsonl");
	fs.writeFileSync(log, "");
	const connection = new AntigravityAcpConnection({
		cwd,
		command: process.execPath,
		args: [fakeAgent],
		env: { ...process.env, FAKE_AGENT_LOG_FILE: log, FAKE_AGENT_WRITE_RUN_WORKFLOW: "1", ...env },
	});
	const entries = () =>
		fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as {
			method: string;
			meta?: { antigravity?: { enabledTools?: string[]; disabledTools: string[]; eagerMcpServers?: string[] } };
		});
	return { connection, entries };
}

const filters = [
	{ name: "blocks the built-in workflow by default", config: {}, expected: { disabledTools: ["run_workflow"] } },
	{ name: "keeps the workflow when nativeWorkflows is on", config: { nativeWorkflows: true }, expected: { disabledTools: [] } },
	{
		name: "drops a denied tool from enabledTools and dedupes the rest",
		config: { enabledTools: ["run_workflow", " file_edit ", "file_edit"], disabledTools: ["run_workflow"] },
		expected: { enabledTools: ["file_edit"], disabledTools: ["run_workflow"] },
	},
	{
		name: "passes an allow list through when nothing is denied",
		config: { nativeWorkflows: true, enabledTools: ["file_edit"] },
		expected: { enabledTools: ["file_edit"], disabledTools: [] },
	},
	{
		name: "ignores entries that are not tool names",
		config: { enabledTools: [1, "file_edit", null], disabledTools: ["", 7] },
		expected: { enabledTools: ["file_edit"], disabledTools: ["run_workflow"] },
	},
] as const;

describe("Antigravity built-in tool filter", () => {
	it.each(filters)("$name", ({ config, expected }) => {
		const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "acp-tool-filter-")), "config.json");
		fs.writeFileSync(file, JSON.stringify(config));
		expect(loadSessionToolFilter(file)).toEqual(expected);
	});

	it.each([
		["newSession", "session/new"],
		["loadSession", "session/load"],
		["resumeSession", "session/resume"],
	] as const)("%s sends the filter to Antigravity", async (method, request) => {
		writeConfig({});
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-tool-cwd-"));
		directories.push(cwd);
		const { connection, entries } = setup(cwd);
		try {
			await connection.initialize();
			if (method === "newSession") await connection.newSession(cwd);
			else await connection[method]("fake-session", cwd);
		} finally {
			await connection.close();
		}
		expect(entries().find((candidate) => candidate.method === request)?.meta)
			.toEqual({ antigravity: { disabledTools: ["run_workflow"] } });
	});

	it.each([
		["1.5.25", undefined],
		["1.5.26", ["pi-bridge"]],
		["1.5.29", ["pi-bridge"]],
		["agy_acp_server_1.5.26", ["pi-bridge"]],
		["v1.5.29", ["pi-bridge"]],
	] as const)("enables eager MCP tools according to the CLI version (%s)", async (version, eager) => {
		writeConfig({});
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-tool-cwd-"));
		directories.push(cwd);
		const { connection, entries } = setup(cwd, { FAKE_AGENT_VERSION: version });
		try {
			await connection.initialize();
			await connection.newSession(cwd, undefined, [
				{ type: "http", name: "other", url: "http://127.0.0.1:9/mcp", headers: [] },
				{ type: "http", name: "pi-bridge", url: "http://127.0.0.1:9/mcp", headers: [] },
			]);
		} finally {
			await connection.close();
		}
		const meta = entries().find((candidate) => candidate.method === "session/new")?.meta?.antigravity;
		expect(meta?.disabledTools).toEqual(["run_workflow"]);
		expect(meta?.eagerMcpServers).toEqual(eager);
	});

	it.each(["loadSession", "resumeSession"] as const)("keeps eager MCP metadata on %s", async (method) => {
		writeConfig({});
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-tool-cwd-"));
		directories.push(cwd);
		const { connection, entries } = setup(cwd, { FAKE_AGENT_VERSION: "1.5.29" });
		try {
			await connection.initialize();
			await connection[method]("fake-session", cwd, [
				{ type: "http", name: "pi-bridge", url: "http://127.0.0.1:9/mcp", headers: [] },
			]);
		} finally {
			await connection.close();
		}
		const request = method === "loadSession" ? "session/load" : "session/resume";
		expect(entries().find((candidate) => candidate.method === request)?.meta?.antigravity?.eagerMcpServers)
			.toEqual(["pi-bridge"]);
	});

	it.each([
		{ name: "materializes the workflow skill only when nativeWorkflows is on", nativeWorkflows: true, written: true },
		{ name: "leaves the workspace alone by default", nativeWorkflows: false, written: false },
	] as const)("$name", async ({ nativeWorkflows, written }) => {
		writeConfig({ nativeWorkflows });
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-tool-cwd-"));
		directories.push(cwd);
		const { connection } = setup(cwd);
		try {
			await connection.initialize();
			await connection.newSession(cwd);
		} finally {
			await connection.close();
		}
		expect(fs.existsSync(path.join(cwd, "skills", "system", "run-workflow", "SKILL.md"))).toBe(written);
	});
});
