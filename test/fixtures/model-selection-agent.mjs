import readline from "node:readline";

// A real JSON-RPC child process: selector updates can be ignored, partially
// applied, or fail in transport, independently of provider-side cached state.
const scenario = process.argv[2] ?? "split";
let model = "gemini-a";
let effort = "high";
let mode = "default";
let qualifiedModel = scenario === "probe-qualified-current";
const legacy = scenario.startsWith("legacy");
const thoughtId = scenario === "category-only" ? "custom-thinking" :
	scenario === "thought-alias" ? "thought_level" : "thinking_level";
const values = (ids) => ids.map((value) => ({ value, name: value }));
const probeLevels = {
	"gemini-a": ["low", "medium", "high"], "gemini-b": ["low", "medium"], "gemini-b-off": ["low", "medium"],
};
const modelIds = () => [
	"gemini-a", "gemini-b",
	...(scenario === "native-id" ? ["gemini-a-low"] : []),
	...(scenario === "probe-qualified" ? ["gemini-b-off"] : []),
	...(["probe-restore-fail", "probe-and-restore-fail"].includes(scenario) ? ["gemini-c"] : []),
];
const levels = () => scenario === "probe-qualified" && model === "gemini-a" ? ["off", ...probeLevels[model]] :
	scenario.startsWith("probe-") ? probeLevels[model] : ["off", "low", "medium", "high"];
const hidesThoughtForDefault = () => scenario === "probe-default-none" && model === "gemini-a";
const configOptions = () => [
	{ id: "model", name: "Model", category: "model", type: "select", currentValue: qualifiedModel ? `${model}-${effort}` : model,
		options: [{ group: "google", name: "Google", options: values(modelIds()) }] },
	...(!legacy && !hidesThoughtForDefault() && !(scenario === "disappearing" && model === "gemini-b") ? [{
		id: thoughtId, name: "Thinking", type: "select", currentValue: effort,
		...(["thinking-alias", "thought-alias"].includes(scenario) ? {} : { category: "thought_level" }),
		options: [{ group: "levels", name: "Levels", options: values(levels()) }],
	}] : []),
	{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: mode,
		options: values(["default", "auto_edit", "yolo"]) },
];
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
for await (const line of readline.createInterface({ input: process.stdin })) {
	const { id, method, params } = JSON.parse(line);
	if (id === undefined) continue;
	if (method === "initialize") {
		reply(id, { protocolVersion: 1, agentInfo: { name: "model-selection-agent" }, authMethods: [],
			agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } });
	} else if (method === "session/new") {
		reply(id, { sessionId: "selection-session", configOptions: configOptions() });
	} else if (method === "session/resume" || method === "session/load") {
		reply(id, { configOptions: configOptions() });
	} else if (method === "session/set_config_option") {
		if (["selector-auth", "selector-protocol"].includes(scenario)) {
			send({ jsonrpc: "2.0", id, error: { code: scenario === "selector-auth" ? -32000 : -32602, message: "Selector update rejected" } });
			continue;
		}
		if (["probe-restore-fail", "probe-and-restore-fail"].includes(scenario) && params.configId === "model" && params.value === "gemini-c") {
			send({ jsonrpc: "2.0", id, error: { code: -32602, message: "probe failed" } });
			continue;
		}
		if (scenario === "probe-and-restore-fail" && params.configId === "model" && params.value === "gemini-a") {
			send({ jsonrpc: "2.0", id, error: { code: -32602, message: "restore failed" } });
			continue;
		}
		if (params.configId === "model" && modelIds().includes(params.value)) {
			qualifiedModel = false;
			if (scenario !== "ignored-base") model = params.value;
			if (scenario.startsWith("probe-") && !probeLevels[model].includes(effort)) effort = probeLevels[model][0];
		} else if (params.configId === thoughtId) {
			if (!(scenario === "reject-low" && params.value === "low")) effort = params.value;
			if (scenario === "model-drift") model = "gemini-a";
		} else if (params.configId === "mode") mode = params.value;
		reply(id, { configOptions: configOptions() });
	} else if (method === "session/set_model") {
		if (scenario === "legacy-auth") {
			send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Token expired" } });
		} else if (scenario === "legacy-timeout") {
			continue;
		} else if (scenario === "legacy-exit") {
			process.stderr.write("selection transport exited\n");
			process.exit(7);
		} else if (legacy || scenario === "ignored-base") {
			model = params.modelId;
			reply(id, {});
		} else {
			send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Draft model method unavailable" } });
		}
	} else if (method === "session/prompt") {
		send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${model}/${effort}` } } } });
		reply(id, { stopReason: "end_turn" });
	} else {
		send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method ${method}` } });
	}
}
