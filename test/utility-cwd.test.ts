import fs from "node:fs";
import path from "node:path";
import type { Context, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { resolveConfigRoot } from "../src/config.js";
import { AntigravityRuntime } from "../src/runtime.js";

const model: Model<"antigravity-acp"> = {
	id: "gemini-test", name: "Test", api: "antigravity-acp", provider: "antigravity-acp", baseUrl: "",
	reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000000, maxTokens: 8192,
};
const runtimes: AntigravityRuntime[] = [];
afterEach(async () => {
	await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
});

/** Records the session cwd the runtime hands to every connection it builds and
 * stops there: the cwd is the only thing under test. */
function capture() {
	const seen: string[] = [];
	const runtime = new AntigravityRuntime((options) => {
		seen.push(options.cwd);
		throw new Error("connection factory reached");
	});
	runtimes.push(runtime);
	return { runtime, seen };
}
const user = (content: string): Context["messages"][number] => ({ role: "user", content, timestamp: 1 });

const utilitySessions = [
	{ name: "discoverModels", run: (runtime: AntigravityRuntime) => runtime.discoverModels(undefined) },
	{ name: "quota", run: (runtime: AntigravityRuntime) => runtime.quota(undefined) },
	{ name: "loginGoogle", run: (runtime: AntigravityRuntime) => runtime.loginGoogle() },
	{ name: "verifyApiKey", run: (runtime: AntigravityRuntime) => runtime.verifyApiKey("test-key") },
] as const;

// agy writes its skills/ and system/ files into the session cwd, so a read-only
// session that borrows the workspace cwd leaves files behind in the user's project.
describe("utility sessions stay out of the workspace", () => {
	it.each(utilitySessions)("$name runs in the plugin utility cwd", async ({ run }) => {
		const { runtime, seen } = capture();
		await expect(run(runtime)).rejects.toThrow("connection factory reached");
		expect(seen).toEqual([path.join(resolveConfigRoot(), "utility-cwd")]);
	});

	it("creates the utility cwd as a private directory", async () => {
		const { runtime } = capture();
		await expect(runtime.discoverModels(undefined)).rejects.toThrow("connection factory reached");
		const cwd = path.join(resolveConfigRoot(), "utility-cwd");
		expect(fs.statSync(cwd).isDirectory()).toBe(true);
		if (process.platform !== "win32") expect(fs.statSync(cwd).mode & 0o777).toBe(0o700);
	});

	it("keeps a user turn in the workspace cwd", async () => {
		const { runtime, seen } = capture();
		const writer = runtime.stream(model, { messages: [user("hello")] }, { sessionId: "workspace-cwd", apiKey: "test-key" });
		for await (const _event of writer.stream) void _event;
		expect(writer.message.stopReason).toBe("error");
		expect(seen).toEqual([process.cwd()]);
	});
});
