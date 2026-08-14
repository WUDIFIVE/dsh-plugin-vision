/**
 * Smoke test for dsh-plugin-vision: verifies the plugin module shape, tool
 * registration, the full analyze flow (fs read -> base64 -> vision request ->
 * result), the prompt-engineering pass (LLM rewrites the request and picks an
 * official size before generation), and the main error paths — with a stubbed
 * fetch and a mock fs.
 *
 * Run from the plugin directory:
 *   node test/smoke.mjs
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const plugin = await import("../lib/index.js");

// 1x1 PNG (known good bytes).
const PNG_1PX = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64"
);

let passed = 0;
async function ok(name, fn) {
	try {
		await fn();
		passed += 1;
		console.log(`  ok  ${name}`);
	} catch (error) {
		console.error(`FAIL ${name}`);
		throw error;
	}
}

// ── module shape ────────────────────────────────────────────────────────────

await ok("module exports name/inject/Config/apply", () => {
	assert.equal(plugin.name, "vision");
	assert.deepEqual(plugin.inject, ["tools"]);
	assert.equal(typeof plugin.apply, "function");
	assert.equal(typeof plugin.Config, "function"); // schemastery schema (callable)
});

// ── registration with a mock ctx ────────────────────────────────────────────

function mockCtx(overrides = {}) {
	const tools = [];
	return {
		services: new Map(),
		get(name) {
			return overrides[name] ?? this.services.get(name);
		},
		tools: {
			register(tool) {
				tools.push(tool);
			}
		},
		__tools: tools
	};
}

const fsMock = {
	async resolve(path, options) {
		return { displayPath: `/workspace/${path}`, targetKey: `/workspace/${path}` };
	},
	async stat(target) {
		return { type: "file", size: PNG_1PX.length };
	},
	async readBytes(target, signal, maxBytes) {
		return PNG_1PX;
	}
};
const execMock = {
	agent: { session: { header: { cwd: "/workspace" } } },
	signal: new AbortController().signal
};

const ctx = mockCtx({
	fs: fsMock
});
const config = {
	apiKey: "sk-test",
	baseUrl: "https://vision.example.com/v1",
	model: "gpt-test-vision",
	detail: "high",
	maxTokens: 512,
	timeoutMs: 30000
};
plugin.apply(ctx, config);
await ok("apply registers image_analyze and image_generate", () => {
	assert.equal(ctx.__tools.length, 2);
	assert.equal(ctx.__tools[0].name, "image_analyze");
	assert.equal(ctx.__tools[1].name, "image_generate");
});
const tool = ctx.__tools[0];

// ── happy path with stubbed fetch ───────────────────────────────────────────

let capturedRequest = null;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
	capturedRequest = { url, init };
	return {
		ok: true,
		status: 200,
		async json() {
			return { choices: [{ message: { content: "A small red pixel." } }] };
		}
	};
};

const result = await tool.execute({ path: "img.png", question: "What color is this?" }, execMock);

await ok("execute returns the analysis plus image facts", () => {
	assert.equal(result.analysis, "A small red pixel.");
	assert.equal(result.mediaType, "image/png");
	assert.equal(result.bytes, PNG_1PX.length);
	assert.equal(result.sourcePath, "/workspace/img.png");
});

await ok("request hits {baseUrl}/chat/completions with bearer auth", () => {
	assert.equal(capturedRequest.url, "https://vision.example.com/v1/chat/completions");
	const headers = capturedRequest.init.headers;
	assert.equal(headers.authorization, "Bearer sk-test");
	assert.equal(headers["content-type"], "application/json");
});

await ok("request body carries the question, model, and base64 data URL", () => {
	const body = JSON.parse(capturedRequest.init.body);
	assert.equal(body.model, "gpt-test-vision");
	assert.equal(body.max_tokens, 512);
	const content = body.messages[0].content;
	assert.equal(content[0].type, "text");
	assert.equal(content[0].text, "What color is this?");
	assert.equal(content[1].type, "image_url");
	assert.equal(content[1].image_url.detail, "high");
	assert.ok(content[1].image_url.url.startsWith(`data:image/png;base64,`));
	assert.equal(
		Buffer.from(content[1].image_url.url.slice("data:image/png;base64,".length), "base64").equals(PNG_1PX),
		true
	);
});

// ── credential resolution: credentials service first, env fallback ──────────

const ctxEnv = mockCtx({ fs: fsMock });
const oldEnv = process.env.VISION_TEST_KEY;
process.env.VISION_TEST_KEY = "sk-from-env";
plugin.apply(ctxEnv, { ...config, apiKey: "", apiKeyEnv: "VISION_TEST_KEY" });
const toolEnv = ctxEnv.__tools[0];
await toolEnv.execute({ path: "img.png" }, execMock);
await ok("resolves the key from the process environment when configured", () => {
	assert.equal(capturedRequest.init.headers.authorization, "Bearer sk-from-env");
});

const ctxCreds = mockCtx({
	fs: fsMock,
	credentials: { async resolve(ref) { return ref === "VISION_TEST_KEY" ? { value: "sk-from-store", source: "file" } : void 0; } }
});
plugin.apply(ctxCreds, { ...config, apiKey: "", apiKeyEnv: "VISION_TEST_KEY" });
const toolCreds = ctxCreds.__tools[0];
await toolCreds.execute({ path: "img.png" }, execMock);
await ok("prefers the credentials service over the environment", () => {
	assert.equal(capturedRequest.init.headers.authorization, "Bearer sk-from-store");
});
if (oldEnv === void 0) delete process.env.VISION_TEST_KEY;
else process.env.VISION_TEST_KEY = oldEnv;

// ── error paths ─────────────────────────────────────────────────────────────

await ok("missing file -> VISION_IMAGE_NOT_FOUND", async () => {
	const c = mockCtx({
		fs: {
			async resolve(path, options) { return { displayPath: `/workspace/${path}`, targetKey: `/workspace/${path}` }; },
			async stat() { return void 0; }
		}
	});
	plugin.apply(c, config);
	await assert.rejects(
		c.__tools[0].execute({ path: "nope.png" }, execMock),
		(error) => error.code === "VISION_IMAGE_NOT_FOUND"
	);
});

await ok("non-image bytes -> VISION_UNSUPPORTED_IMAGE", async () => {
	const c = mockCtx({
		fs: {
			async resolve(path, options) { return { displayPath: `/workspace/${path}`, targetKey: `/workspace/${path}` }; },
			async stat() { return { type: "file", size: 5 }; },
			async readBytes() { return Buffer.from("hello"); }
		}
	});
	plugin.apply(c, config);
	await assert.rejects(
		c.__tools[0].execute({ path: "a.txt" }, execMock),
		(error) => error.code === "VISION_UNSUPPORTED_IMAGE"
	);
});

await ok("oversized file -> VISION_IMAGE_TOO_LARGE", async () => {
	const c = mockCtx({
		fs: {
			async resolve(path, options) { return { displayPath: `/workspace/${path}`, targetKey: `/workspace/${path}` }; },
			async stat() { return { type: "file", size: 999_999_999 }; }
		}
	});
	plugin.apply(c, config);
	await assert.rejects(
		c.__tools[0].execute({ path: "big.png" }, execMock),
		(error) => error.code === "VISION_IMAGE_TOO_LARGE"
	);
});

await ok("missing credential -> VISION_CREDENTIAL_MISSING", async () => {
	const c = mockCtx({
		fs: {
			async resolve(path, options) { return { displayPath: `/workspace/${path}`, targetKey: `/workspace/${path}` }; },
			async stat() { return { type: "file", size: PNG_1PX.length }; },
			async readBytes() { return PNG_1PX; }
		}
	});
	plugin.apply(c, { ...config, apiKey: "", apiKeyEnv: "VISION_DEFINITELY_UNSET_KEY" });
	await assert.rejects(
		c.__tools[0].execute({ path: "img.png" }, execMock),
		(error) => error.code === "VISION_CREDENTIAL_MISSING"
	);
});

await ok("HTTP error surfaces the API message -> VISION_PROVIDER_ERROR", async () => {
	const c = mockCtx({
		fs: {
			async resolve(path, options) { return { displayPath: `/workspace/${path}`, targetKey: `/workspace/${path}` }; },
			async stat() { return { type: "file", size: PNG_1PX.length }; },
			async readBytes() { return PNG_1PX; }
		}
	});
	const previous = globalThis.fetch;
	globalThis.fetch = async () => ({
		ok: false,
		status: 401,
		async json() { return { error: { message: "Incorrect API key provided." } }; }
	});
	plugin.apply(c, config);
	await assert.rejects(
		c.__tools[0].execute({ path: "img.png" }, execMock),
		(error) => error.code === "VISION_PROVIDER_ERROR" && error.message.includes("Incorrect API key")
	);
	globalThis.fetch = previous;
});

// ── image_generate with the prompt-engineering pass ─────────────────────────

const genDir = await mkdtemp(join(tmpdir(), "dsh-vision-gen-"));
const genExec = {
	agent: {
		session: {
			id: "session-1",
			header: { cwd: genDir },
			// the live fold over request/header events — where provider/model live
			requestHeader() {
				return { config: { provider: "deepseek", model: "deepseek-chat" }, system: "", tools: [] };
			}
		}
	},
	signal: new AbortController().signal
};

const ENHANCED_PROMPT = "ENHANCED: 一只红色卡通猫的详细结构化描述（Goal/Composition/Style/Details）。";
let genCalls = []; // images/generations requests
let llmCalls = []; // prompt-engineering stream calls

/** Stub the llm service (session model) and the images/generations endpoint. */
function installGenMocks(engineerReply, engineerFailure) {
	genCalls = [];
	llmCalls = [];
	globalThis.fetch = async (url, init) => {
		const body = JSON.parse(init.body);
		genCalls.push({ url, init, body });
		return {
			ok: true,
			status: 200,
			async json() {
				return { data: [{ b64_json: PNG_1PX.toString("base64") }] };
			}
		};
	};
	genCtx.services.set("llm", {
		async *stream(options) {
			llmCalls.push(options);
			if (engineerFailure !== void 0) {
				yield { type: "finish", reason: { kind: "error", failure: { message: engineerFailure } } };
				return;
			}
			const text = typeof engineerReply === "function"
				? engineerReply(options)
				: JSON.stringify(engineerReply);
			yield { type: "block-start", index: 0, blockType: "text" };
			yield { type: "text-delta", index: 0, text };
			yield { type: "block-end", index: 0, block: { type: "text", text } };
			yield { type: "finish", reason: { kind: "ok" } };
		}
	});
}

const genCtx = mockCtx({ fs: fsMock });
plugin.apply(genCtx, config);
const genTool = genCtx.__tools.find((t) => t.name === "image_generate");

installGenMocks({ prompt: ENHANCED_PROMPT, size: "1024x1536", reason: "vertical poster" });
const genResult = await genTool.execute({ prompt: "a red cat" }, genExec);

await ok("prompt engineering runs first on the session's own model", () => {
	assert.equal(llmCalls.length, 1);
	const call = llmCalls[0];
	assert.equal(call.provider, "deepseek"); // dsh's own provider/model
	assert.equal(call.model, "deepseek-chat");
	assert.equal(call.purpose, "image-prompt-engineering");
	assert.equal(call.sessionId, "session-1");
	assert.ok(call.system.includes("Image Prompt Engineer"));
	assert.ok(call.system.includes("1. Goal"));
	const userMessage = call.messages[0];
	assert.equal(userMessage.role, "user");
	assert.equal(userMessage.content[0].type, "text");
	assert.equal(userMessage.content[0].text, "用户需求：a red cat");
});

await ok("engineered prompt and picked size reach the generation API", () => {
	assert.equal(genCalls.length, 1);
	const body = genCalls[0].body;
	assert.equal(genCalls[0].url, "https://vision.example.com/v1/images/generations");
	assert.equal(body.model, "gpt-image-1"); // config default
	assert.equal(body.prompt, ENHANCED_PROMPT);
	assert.equal(body.n, 1);
	assert.equal(body.size, "1024x1536"); // picked by the session model
	assert.equal(body.response_format, "b64_json");
});

await ok("image_generate saves a png into the workspace and reports its path", async () => {
	assert.equal(genResult.mediaType, "image/png");
	assert.equal(genResult.bytes, PNG_1PX.length);
	assert.equal(genResult.enhanced, true);
	assert.ok(genResult.path.startsWith(join(genDir, "generated-")), genResult.path);
	assert.equal(genResult.path.endsWith(".png"), true);
	const saved = await readFile(genResult.path);
	assert.equal(saved.equals(PNG_1PX), true);
});

await ok("an explicit size overrides the engineer's pick and is kept in the engineer request", async () => {
	installGenMocks({ prompt: ENHANCED_PROMPT, size: "2048x2048", reason: "square" });
	const r = await genTool.execute({ prompt: "a cat", size: "2048x1152" }, genExec);
	assert.ok(llmCalls[0].messages[0].content[0].text.includes("用户指定尺寸：2048x1152"));
	assert.equal(genCalls[0].body.size, "2048x1152");
	assert.equal((await readFile(r.path)).equals(PNG_1PX), true);
});

await ok("an illegal engineered size falls back to the configured imageSize", async () => {
	installGenMocks({ prompt: ENHANCED_PROMPT, size: "999x999", reason: "oops" });
	const r = await genTool.execute({ prompt: "a cat" }, genExec);
	assert.equal(genCalls[0].body.size, "1024x1024");
	assert.ok(r.promptEngineerError.includes("not an allowed size"), r.promptEngineerError);
	assert.equal(r.enhanced, true); // prompt was still rewritten
});

await ok("a broken engineer degrades gracefully to the original prompt", async () => {
	installGenMocks({ prompt: ENHANCED_PROMPT, size: "2048x2048" }, "boom");
	const r = await genTool.execute({ prompt: "a cat" }, genExec);
	assert.equal(genCalls.length, 1); // generation still ran
	assert.equal(genCalls[0].body.prompt, "a cat");
	assert.equal(genCalls[0].body.size, "1024x1024");
	assert.equal(r.enhanced, false);
	assert.ok(r.promptEngineerError.includes("boom"), r.promptEngineerError);
});

await ok("no active session model -> enhancement skipped, generation still runs", async () => {
	installGenMocks({ prompt: ENHANCED_PROMPT, size: "2048x2048" });
	const plainExec = { agent: { session: { header: { cwd: genDir } } }, signal: new AbortController().signal };
	const r = await genTool.execute({ prompt: "a cat" }, plainExec);
	assert.equal(llmCalls.length, 0);
	assert.equal(genCalls.length, 1);
	assert.equal(genCalls[0].body.prompt, "a cat");
	assert.equal(r.enhanced, false);
	assert.ok(r.promptEngineerError.includes("no active session model"), r.promptEngineerError);
});

await ok("image_generate honors output_path inside the workspace", async () => {
	installGenMocks({ prompt: ENHANCED_PROMPT, size: "1024x1024" });
	const r = await genTool.execute({ prompt: "a cat", output_path: "imgs/cat.png" }, genExec);
	assert.equal(r.path, join(genDir, "imgs", "cat.png"));
	assert.equal((await readFile(r.path)).equals(PNG_1PX), true);
});

await ok("image_generate rejects a path outside the workspace", async () => {
	await assert.rejects(
		genTool.execute({ prompt: "a cat", output_path: "../../escape.png" }, genExec),
		(error) => error.code === "VISION_GENERATE_PATH_OUTSIDE_WORKSPACE"
	);
});

await ok("image_generate rejects an empty prompt", async () => {
	await assert.rejects(
		genTool.execute({ prompt: "  " }, genExec),
		(error) => error.code === "VISION_GENERATE_INVALID_PROMPT"
	);
});

await ok("image_generate requires a credential like image_analyze", async () => {
	const c = mockCtx({ fs: fsMock });
	plugin.apply(c, { ...config, apiKey: "", apiKeyEnv: "VISION_DEFINITELY_UNSET_KEY" });
	const t = c.__tools.find((x) => x.name === "image_generate");
	await assert.rejects(
		t.execute({ prompt: "a cat" }, genExec),
		(error) => error.code === "VISION_CREDENTIAL_MISSING"
	);
});

await ok("promptEnhance=false passes the prompt through untouched", async () => {
	const c = mockCtx({ fs: fsMock });
	plugin.apply(c, { ...config, promptEnhance: false });
	const t = c.__tools.find((x) => x.name === "image_generate");
	installGenMocks({ prompt: ENHANCED_PROMPT, size: "2048x2048" });
	const r = await t.execute({ prompt: "raw prompt" }, genExec);
	assert.equal(llmCalls.length, 0); // engineer never called
	assert.equal(genCalls[0].body.prompt, "raw prompt");
	assert.equal(r.enhanced, false);
});

await rm(genDir, { recursive: true, force: true });

await ok("config validation rejects a bad baseUrl", () => {
	assert.throws(() => plugin.apply(mockCtx(), { ...config, baseUrl: "not a url" }), TypeError);
});

globalThis.fetch = realFetch;
console.log(`\nAll ${passed} checks passed.`);
