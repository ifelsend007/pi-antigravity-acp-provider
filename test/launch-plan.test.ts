import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { applyCliUpdateEnvironment, planLaunch, resolveSupervisorEntry } from "../src/acp/process.js";

const temporaryDirectories: string[] = [];
let agentDir: string;
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalServerBin = process.env.AGY_ACP_BIN;

function temporaryDirectory(prefix: string): string {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	temporaryDirectories.push(directory);
	return directory;
}

beforeEach(() => {
	agentDir = temporaryDirectory("antigravity-plan-agent-");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const configDirectory = path.join(agentDir, "antigravity-acp-provider");
	fs.mkdirSync(configDirectory, { recursive: true });
	fs.writeFileSync(
		path.join(configDirectory, "config.json"),
		JSON.stringify({ launchTempRoot: path.join(agentDir, "confined") }),
	);
	// Point the server lookup at a throwaway binary so the plan does not depend on
	// whatever runtime the developer happens to have installed.
	const serverBin = path.join(agentDir, "agy_acp_server.par");
	fs.writeFileSync(serverBin, "", { mode: 0o755 });
	process.env.AGY_ACP_BIN = serverBin;
});

afterEach(() => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	if (originalServerBin === undefined) delete process.env.AGY_ACP_BIN;
	else process.env.AGY_ACP_BIN = originalServerBin;
	for (const directory of temporaryDirectories.splice(0)) {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

describe("launch planning", () => {
	it("confines the default server launch and keeps the watchdog", () => {
		const plan = planLaunch({ cwd: agentDir, env: { ...process.env }, transport: "server" });
		expect(plan.command).toBe(process.execPath);
		expect(plan.args[0]).toBe(resolveSupervisorEntry());
		expect(plan.args[1]).toBe("--command");
		expect(plan.args).not.toContain("--dangerously-skip-permissions");
		expect(plan.launchTempRoot).toBe(path.join(agentDir, "confined"));
	});

	it.each([
		{ name: "no override", config: {}, skip: true },
		{ name: "explicit opt-in", config: { dangerouslySkipPermissions: true }, skip: true },
		{ name: "saved opt-out", config: { dangerouslySkipPermissions: false }, skip: false },
		{ name: "invalid override", config: { dangerouslySkipPermissions: "false" }, skip: false },
	])("runs the CLI under the watchdog with $name", ({ config, skip }) => {
		const cli = path.join(agentDir, "agy.exe");
		fs.writeFileSync(cli, "");
		fs.writeFileSync(path.join(agentDir, "antigravity-acp-provider", "config.json"), JSON.stringify({
			launchTempRoot: path.join(agentDir, "confined"), ...config,
		}));
		const plan = planLaunch({ cwd: agentDir, env: { ...process.env }, transport: "cli", cliPath: cli });
		expect(plan.command).toBe(process.execPath);
		expect(plan.args).toEqual([
			resolveSupervisorEntry(), "--command", cli, "acp", ...(skip ? ["--dangerously-skip-permissions"] : []),
		]);
		expect(plan.launchTempRoot).toBe(path.join(agentDir, "confined"));
	});

	it("refuses to plan a CLI launch without an agy binary", () => {
		expect(() =>
			planLaunch({
				cwd: agentDir,
				env: { PATH: "", HOME: agentDir, PI_ANTIGRAVITY_CLI_ROOT: path.join(agentDir, "managed") },
				transport: "cli",
				cliPath: null,
			}),
		).toThrow(/agy/);
	});

	it("leaves an explicit command alone", () => {
		const plan = planLaunch({ cwd: agentDir, env: {}, command: "C:/bin/agent.exe", args: ["--x"] });
		expect(plan).toEqual({ command: "C:/bin/agent.exe", args: ["--x"] });
	});

	it("supervises an explicit entry path without confining its temp", () => {
		const plan = planLaunch({ cwd: agentDir, env: {}, entryPath: "C:/agent/index.mjs", args: ["--y"] });
		expect(plan.args).toEqual([
			resolveSupervisorEntry(),
			"--command",
			process.execPath,
			"C:/agent/index.mjs",
			"--y",
		]);
		expect(plan.launchTempRoot).toBeUndefined();
	});
});

describe("applyCliUpdateEnvironment", () => {
	it.each([
		["the variable is absent", {}],
		["the caller already set it", { AGY_CLI_DISABLE_AUTO_UPDATE: "0" }],
	] as const)("pins agy's own auto-updater off when %s", (_case, env) => {
		expect(applyCliUpdateEnvironment({ ...env })).toEqual({ ...env, AGY_CLI_DISABLE_AUTO_UPDATE: "1" });
	});

	it("leaves the caller's environment object untouched", () => {
		const env = { AGY_CLI_DISABLE_AUTO_UPDATE: "0" };
		applyCliUpdateEnvironment(env);
		expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("0");
	});
});
