/**
 * dsh-plugin-vision — a pluggable DSH (DeepSeek Harness) host-plane plugin.
 *
 * Registers one model-facing tool, `image_analyze`, that reads an image file
 * (through the sandboxed `fs` service, so workspace and permission policy
 * apply) and answers questions about it through an OpenAI-compatible
 * chat-completions endpoint with `image_url` content. The endpoint, model,
 * and credential are all configuration, so any vision-capable model behind
 * an OpenAI-compatible API (official OpenAI, a relay/proxy, or a self-hosted
 * gateway) can be plugged in without code changes.
 *
 * Mount in the profile's `cordis.patch.yml` (see README.md). The tool is
 * registered into the host `tools` registry's global layer, so every agent
 * session sees it regardless of preset.
 */
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { BlockAssembler, HarnessError, createUserMessage } from "@deepseek-ai/dsh-llm";

/** Stable Cordis plugin name (appears in the Plugin list as `vision`). */
const name = "vision";

/** The `tools` registry is a hard dependency; everything else is optional. */
const inject = ["tools"];

/** Schemastery config for the vision tool. */
const Config = z.object({
	/** Literal API key; when empty, the credential store / environment is consulted. */
	apiKey: z.string().default(""),
	/** Environment-variable or credential-store name holding the API key. */
	apiKeyEnv: z.string().default("OPENAI_API_KEY"),
	/** OpenAI-compatible API base URL; `/chat/completions` is appended. */
	baseUrl: z.string().default("https://api.openai.com/v1"),
	/** Vision-capable chat model id (e.g. `gpt-4o`, `gpt-4o-mini`, `gpt-4.1`). */
	model: z.string().default("gpt-4o"),
	/** Image-generation model id (e.g. `gpt-image-1`, `gpt-image-2`). */
	generateModel: z.string().default("gpt-image-1"),
	/** Default output size for generated images. */
	imageSize: z.string().default("1024x1024"),
	/** Run the prompt-engineering pass before generating. The pass is driven by the session's own model (the one dsh is already using, e.g. DeepSeek), which understands the request, rewrites it into a structured image prompt, and picks an official size. */
	promptEnhance: z.boolean().default(true),
	/** `max_tokens` for the prompt-engineering pass. */
	promptEngineerMaxTokens: z.number().min(1).default(1600),
	/** Official sizes the prompt engineer may pick from; anything else falls back to `imageSize`. */
	allowedSizes: z.array(z.string()).default([
		"1024x1024", "1536x1024", "1024x1536", "2048x2048", "2048x1152", "3840x2160", "2160x3840"
	]),
	/** OpenAI `image_url.detail` hint: auto | low | high. */
	detail: z.union([z.const("auto"), z.const("low"), z.const("high")]).default("auto"),
	/** Hard cap on a single tool call, including the model round trip. */
	timeoutMs: z.number().min(1000).default(120000),
	/** Maximum image bytes accepted (OpenAI's API limit is ~20 MiB). */
	maxImageBytes: z.number().min(1).default(15 * 1024 * 1024),
	/** `max_tokens` sent to the vision model. */
	maxTokens: z.number().min(1).default(1024),
	/** Prompt used when the model supplies no specific question. */
	defaultPrompt: z.string().default("Describe this image in detail, including any visible text."),
});

/** Validate config even when apply is called directly outside Loader normalization. */
function resolveConfig(config) {
	const resolved = {
		apiKey: config.apiKey ?? "",
		apiKeyEnv: config.apiKeyEnv ?? "OPENAI_API_KEY",
		baseUrl: config.baseUrl ?? "https://api.openai.com/v1",
		model: config.model ?? "gpt-4o",
		generateModel: config.generateModel ?? "gpt-image-1",
		imageSize: config.imageSize ?? "1024x1024",
		promptEnhance: config.promptEnhance ?? true,
		promptEngineerMaxTokens: config.promptEngineerMaxTokens ?? 1600,
		allowedSizes: Array.isArray(config.allowedSizes) && config.allowedSizes.length > 0
			? config.allowedSizes.map(String)
			: ["1024x1024", "1536x1024", "1024x1536", "2048x2048", "2048x1152", "3840x2160", "2160x3840"],
		detail: config.detail ?? "auto",
		timeoutMs: config.timeoutMs ?? 120000,
		maxImageBytes: config.maxImageBytes ?? 15 * 1024 * 1024,
		maxTokens: config.maxTokens ?? 1024,
		defaultPrompt: config.defaultPrompt ?? "Describe this image in detail, including any visible text."
	};
	if (typeof resolved.apiKeyEnv !== "string" || resolved.apiKeyEnv.length === 0) {
		throw new TypeError("vision: apiKeyEnv must be a non-empty string");
	}
	if (typeof resolved.baseUrl !== "string" || resolved.baseUrl.length === 0 || !URL.canParse(resolved.baseUrl)) {
		throw new TypeError("vision: baseUrl must be a valid URL");
	}
	if (typeof resolved.model !== "string" || resolved.model.length === 0) {
		throw new TypeError("vision: model must be a non-empty string");
	}
	if (typeof resolved.generateModel !== "string" || resolved.generateModel.length === 0) {
		throw new TypeError("vision: generateModel must be a non-empty string");
	}
	if (typeof resolved.imageSize !== "string" || resolved.imageSize.length === 0) {
		throw new TypeError("vision: imageSize must be a non-empty string");
	}
	if (!Number.isSafeInteger(resolved.promptEngineerMaxTokens) || resolved.promptEngineerMaxTokens < 1) {
		throw new TypeError("vision: promptEngineerMaxTokens must be a positive safe integer");
	}
	if (!Array.isArray(resolved.allowedSizes) || resolved.allowedSizes.length === 0 ||
		resolved.allowedSizes.some((size) => typeof size !== "string" || size.length === 0)) {
		throw new TypeError("vision: allowedSizes must be a non-empty array of non-empty strings");
	}
	if (!Number.isSafeInteger(resolved.timeoutMs) || resolved.timeoutMs < 1000) {
		throw new TypeError("vision: timeoutMs must be a number >= 1000");
	}
	if (!Number.isSafeInteger(resolved.maxImageBytes) || resolved.maxImageBytes < 1) {
		throw new TypeError("vision: maxImageBytes must be a positive safe integer");
	}
	if (!Number.isSafeInteger(resolved.maxTokens) || resolved.maxTokens < 1) {
		throw new TypeError("vision: maxTokens must be a positive safe integer");
	}
	if (resolved.detail !== "auto" && resolved.detail !== "low" && resolved.detail !== "high") {
		throw new TypeError("vision: detail must be one of auto, low, high");
	}
	return resolved;
}

// ── image file handling ─────────────────────────────────────────────────────

/** Detect the media type of encoded image bytes from their header. */
function detectMediaType(data) {
	if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) {
		return "image/png";
	}
	if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
		return "image/jpeg";
	}
	if (data.length >= 6 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38) {
		return "image/gif";
	}
	if (data.length >= 12 && data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46 &&
		data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50) {
		return "image/webp";
	}
	return void 0;
}

/**
 * Resolve a model-supplied path against the calling session's workspace and
 * read the file through the sandboxed `fs` service.
 */
async function readImageBytes(ctx, exec, requestedPath, maxImageBytes) {
	const fs = ctx.get("fs");
	if (fs === void 0) {
		throw new HarnessError("image_analyze: the filesystem service is unavailable in this deployment", "VISION_FS_UNAVAILABLE");
	}
	const cwd = exec.agent?.session?.header.cwd;
	const target = await fs.resolve(requestedPath, {
		...cwd !== void 0 ? { cwd } : {},
		...exec.signal !== void 0 ? { signal: exec.signal } : {}
	});
	const info = await fs.stat(target, exec.signal);
	if (info === void 0) {
		throw new HarnessError(`image_analyze: cannot read "${target.displayPath}": file not found`, "VISION_IMAGE_NOT_FOUND");
	}
	if (info.type !== void 0 && info.type !== "file") {
		throw new HarnessError(`image_analyze: cannot read "${target.displayPath}": not a regular file`, "VISION_IMAGE_NOT_FOUND");
	}
	if (info.size !== void 0 && info.size > maxImageBytes) {
		throw new HarnessError(`image_analyze: "${target.displayPath}" is ${info.size} bytes, over the ${maxImageBytes}-byte limit; resize or crop the image first`, "VISION_IMAGE_TOO_LARGE");
	}
	const data = await fs.readBytes(target, exec.signal, maxImageBytes);
	const mediaType = detectMediaType(data);
	if (mediaType === void 0) {
		throw new HarnessError(`image_analyze: "${target.displayPath}" is not a supported image (png, jpeg, gif, webp)`, "VISION_UNSUPPORTED_IMAGE");
	}
	return { data, mediaType, displayPath: target.displayPath };
}

// ── credential resolution ───────────────────────────────────────────────────

/** Resolve the API key: literal config, credential store, then process env. */
async function resolveApiKey(ctx, resolved) {
	if (resolved.apiKey.length > 0) return resolved.apiKey;
	const credentials = ctx.get("credentials");
	if (credentials !== void 0) {
		const stored = await credentials.resolve(resolved.apiKeyEnv);
		if (stored !== void 0 && stored.value !== void 0 && String(stored.value).length > 0) return String(stored.value);
	}
	const ambient = process.env[resolved.apiKeyEnv];
	if (ambient !== void 0 && ambient.length > 0) return ambient;
	throw new HarnessError(
		`image_analyze: no API key for "${resolved.apiKeyEnv}"; export it in the launching environment, store it through the credentials service (the web Models page writes it), or set a literal "apiKey" in the vision plugin config`,
		"VISION_CREDENTIAL_MISSING"
	);
}

// ── vision request ──────────────────────────────────────────────────────────

/** Call the OpenAI-compatible vision endpoint and return the answer text. */
async function analyzeImage(ctx, resolved, args, exec) {
	const { data, mediaType, displayPath } = await readImageBytes(ctx, exec, args.path, resolved.maxImageBytes);
	const apiKey = await resolveApiKey(ctx, resolved);
	const dataUrl = `data:${mediaType};base64,${Buffer.from(data).toString("base64")}`;
	const question = typeof args.question === "string" && args.question.length > 0 ? args.question : resolved.defaultPrompt;
	const endpoint = `${resolved.baseUrl.replace(/\/+$/, "")}/chat/completions`;
	const body = {
		model: resolved.model,
		max_tokens: resolved.maxTokens,
		messages: [{
			role: "user",
			content: [
				{ type: "text", text: question },
				{ type: "image_url", image_url: { url: dataUrl, detail: resolved.detail } }
			]
		}]
	};
	let response;
	try {
		response = await fetch(endpoint, {
			method: "POST",
			redirect: "error",
			headers: {
				authorization: `Bearer ${apiKey}`,
				"content-type": "application/json",
				accept: "application/json",
				"user-agent": "dsh-plugin-vision"
			},
			body: JSON.stringify(body),
			...exec.signal !== void 0 ? { signal: exec.signal } : {}
		});
	} catch (error) {
		if (exec.signal?.aborted === true || (error instanceof Error && error.name === "AbortError")) {
			throw new HarnessError("image_analyze: the vision request was aborted", "VISION_ABORTED", { cause: error });
		}
		throw new HarnessError(`image_analyze: vision request failed: ${String(error)}`, "VISION_PROVIDER_ERROR", { cause: error });
	}
	if (!response.ok) {
		let message = `vision API error (HTTP ${response.status})`;
		try {
			const parsed = await response.json();
			const detail = typeof parsed.error === "string" ? parsed.error : parsed.error?.message ?? parsed.message;
			if (typeof detail === "string" && detail.length > 0) message = detail;
		} catch {
			// keep the status-only message
		}
		throw new HarnessError(`image_analyze: ${message}`, "VISION_PROVIDER_ERROR");
	}
	let parsed;
	try {
		parsed = await response.json();
	} catch (error) {
		throw new HarnessError(`image_analyze: vision API returned an unprocessable response: ${String(error)}`, "VISION_PROVIDER_ERROR", { cause: error });
	}
	const content = parsed?.choices?.[0]?.message?.content;
	let analysis;
	if (typeof content === "string") {
		analysis = content;
	} else if (Array.isArray(content)) {
		analysis = content.map((part) => typeof part?.text === "string" ? part.text : "").filter((text) => text.length > 0).join("\n");
	}
	if (typeof analysis !== "string" || analysis.length === 0) {
		const detail = typeof parsed?.error === "string" ? parsed.error : parsed?.error?.message ?? "empty completion content";
		throw new HarnessError(`image_analyze: vision API returned no answer (${detail})`, "VISION_EMPTY_RESULT");
	}
	return {
		analysis,
		mediaType,
		bytes: data.byteLength,
		sourcePath: displayPath
	};
}

// ── image generation ────────────────────────────────────────────────────────

// ── prompt engineering pass ────────────────────────────────────────────────

/**
 * System instruction for the prompt-engineering pass. The LLM acts as a
 * visual designer / image-prompt engineer: it rewrites the user's request
 * into a structured, submission-ready prompt (Goal / Main subject /
 * Composition / Visual style / Lighting and color / Details / Text /
 * Constraints), picks an official output size, and answers as strict JSON.
 */
const ENHANCE_SYSTEM_PROMPT = `你是一名专业的视觉设计师和 Image Prompt Engineer。
你的任务：把用户需求转换为适合图像生成模型使用的高质量 Prompt，并自动判断画幅尺寸。

核心原则：
1. 忠实理解用户需求：不改变核心主题、人物、物体、文字、品牌、场景和用途；用户明确提出的要求优先级最高；用户描述较简单时可以补充视觉细节，但不得改变主题。
2. 先判断图片用途（写实摄影/人物肖像/产品图/海报/PPT配图/企业宣传图/UI/架构图/流程图/信息图/插画/卡通/图标/游戏美术/电商图/社交媒体配图等），不同用途使用不同的构图和视觉策略。
3. 明确构图：主体位置和大小、前景/中景/背景关系、镜头视角、横竖布局、主次层级、是否需要顶部标题区、文字留白区域、对称/三分法/中心构图等。
4. 明确视觉风格：具体可执行的描述，不要使用模糊形容词（如"高级、好看"）；应转换为可执行的风格描述。
5. 文字内容：保留用户指定文字，不随意改写；明确告诉生图模型文字出现的位置；文字尽量简短；强调文字必须清晰、完整、拼写正确；不得生成额外文字、乱码或装饰性英文。
6. 信息图/架构图类：信息正确性优先于艺术效果，结构清晰优先于装饰，节点关系明确，避免元素重叠，保持足够留白。
7. 写实类：photographic realism、natural lighting、realistic materials、physically plausible shadows、appropriate depth of field、natural proportions。
8. 不要堆砌无意义关键词，Prompt 应结构化、清晰、具体。

最终 Prompt 按以下顺序组织（每段以序号+标题开头）：
1. Goal：这张图片是什么、用于什么。
2. Main subject：核心主体。
3. Composition：布局、主体位置、镜头、空间关系。
4. Visual style：设计语言或艺术风格。
5. Lighting and color：光线、色彩和氛围。
6. Details：材质、环境、小元素和重要细节。
7. Text：必须准确出现的文字及其位置。
8. Constraints：禁止项（no watermark、no extra text、no distorted anatomy、no cluttered layout、no overlapping elements、no meaningless labels 等）。

画幅自动判断（size 必须取自已给列表中的值，禁止输出列表外的值，禁止默认正方形）：
- 普通头像、图标、单主体：1024x1024
- PPT 配图、架构图、流程图、横版宣传图：1536x1024 或 2048x1152 或 3840x2160
- 人物海报、手机壁纸、竖版宣传图：1024x1536 或 2160x3840
- 需要高分辨率大图：2048x2048

只输出一个 JSON 对象，不要输出任何其他文字、不要用 markdown 代码块包裹：
{"prompt": "完整优化后的 Prompt（中文，与用户语言一致）", "size": "所选画幅", "reason": "一句话说明选此画幅的原因"}`;

/** Parse the engineer's JSON answer, tolerating code fences and stray text. */
function parseEngineerJson(content) {
	if (typeof content !== "string" || content.length === 0) return void 0;
	const candidates = [];
	const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fenced !== null) candidates.push(fenced[1]);
	const first = content.indexOf("{");
	const last = content.lastIndexOf("}");
	if (first !== -1 && last > first) candidates.push(content.slice(first, last + 1));
	candidates.push(content);
	for (const candidate of candidates) {
		try {
			const parsed = JSON.parse(candidate);
			if (parsed !== null && typeof parsed === "object") return parsed;
		} catch {
			// try the next candidate
		}
	}
	return void 0;
}

/**
 * Run the prompt-engineering pass: ask the SESSION'S OWN model — the one dsh
 * is already using for this conversation (e.g. DeepSeek) — to rewrite the
 * user's request into a structured image prompt and pick an official size.
 * No separate model is configured or billed: the pass rides the same llm
 * service, provider, model, and credential as the agent itself.
 *
 * NEVER throws for provider/parse problems — the caller falls back to the
 * original prompt and default size, so a broken engineer cannot block
 * generation. Only an aborted signal is rethrown.
 */
async function enhancePrompt(ctx, resolved, exec, originalPrompt, explicitSize) {
	const session = exec.agent?.session;
	// The session's own model comes from the LAST request/header event (the
	// header the agent loop appends before every LLM call) — session.header
	// only carries metadata (id/cwd/...). session.requestHeader() is the
	// documented live fold over those events.
	let provider = void 0;
	let model = void 0;
	if (session !== void 0 && typeof session.requestHeader === "function") {
		const requestHeader = session.requestHeader();
		provider = requestHeader?.config?.provider;
		model = requestHeader?.config?.model;
	}
	const llm = ctx.get("llm");
	if (typeof provider !== "string" || provider.length === 0 || typeof model !== "string" || model.length === 0) {
		return { prompt: originalPrompt, size: void 0, error: "prompt engineering skipped: no active session model to drive the pass" };
	}
	if (llm === void 0 || typeof llm.stream !== "function") {
		return { prompt: originalPrompt, size: void 0, error: "prompt engineering skipped: the llm service is unavailable in this deployment" };
	}
	const userContent = typeof explicitSize === "string" && explicitSize.length > 0
		? `用户需求：${originalPrompt}\n用户指定尺寸：${explicitSize}（必须保留此尺寸，不得更改）`
		: `用户需求：${originalPrompt}`;
	const options = {
		provider,
		model,
		system: ENHANCE_SYSTEM_PROMPT,
		messages: [
			createUserMessage({
				source: { kind: "user" },
				content: [{ type: "text", text: userContent }]
			})
		],
		maxTokens: resolved.promptEngineerMaxTokens,
		sessionId: exec.agent?.session?.id,
		purpose: "image-prompt-engineering",
		...exec.signal !== void 0 ? { signal: exec.signal } : {}
	};
	let content = "";
	try {
		const assembler = new BlockAssembler();
		for await (const chunk of llm.stream(options)) assembler.push(chunk);
		const finish = assembler.finish;
		if (finish !== void 0 && finish.kind !== "ok") {
			const message = finish.kind === "max-tokens"
				? "prompt engineering truncated at the token cap"
				: `prompt engineering failed: ${finish.failure?.message ?? finish.kind}`;
			return { prompt: originalPrompt, size: void 0, error: `prompt engineering skipped: ${message}` };
		}
		content = assembler.blocks()
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("\n");
	} catch (error) {
		if (exec.signal?.aborted === true || (error instanceof Error && error.name === "AbortError")) {
			throw new HarnessError("image_generate: the prompt-engineering request was aborted", "VISION_ABORTED", { cause: error });
		}
		return { prompt: originalPrompt, size: void 0, error: `prompt engineering skipped: ${String(error)}` };
	}
	const engineered = parseEngineerJson(content);
	let prompt = originalPrompt;
	let size = void 0;
	let error = void 0;
	if (engineered === void 0) {
		error = "prompt engineering skipped: model returned no valid JSON";
	} else {
		const candidate = typeof engineered.prompt === "string" ? engineered.prompt.trim() : "";
		if (candidate.length > 0) prompt = candidate;
		else error = "prompt engineering skipped: model returned an empty prompt";
		if (resolved.allowedSizes.includes(engineered.size)) size = String(engineered.size);
		else if (typeof engineered.size === "string" && engineered.size.length > 0) {
			error = `prompt engineering skipped size: "${engineered.size}" is not an allowed size (${resolved.allowedSizes.join(", ")}); using the default`;
		}
	}
	return { prompt, size, error };
}

/** Map detected media type to a file extension. */
function extensionFor(mediaType) {
	switch (mediaType) {
		case "image/png": return "png";
		case "image/jpeg": return "jpg";
		case "image/webp": return "webp";
		case "image/gif": return "gif";
		default: return "png";
	}
}

/**
* Resolve an output path for a generated image. Defaults to a timestamped
* file in the session workspace root. The resolved path must stay INSIDE the
* workspace root: the plugin has no sandbox backend for raw file writes, so
* it enforces the workspace-write containment itself.
*/
function resolveOutputPath(cwd, requested) {
	const workspace = cwd ?? process.cwd();
	if (requested === void 0 || requested.length === 0) return {
		path: resolve(workspace, `generated-${Date.now()}.png`),
		workspace
	};
	const target = isAbsolute(requested) ? requested : resolve(workspace, requested);
	const root = resolve(workspace);
	if (target !== root && !target.startsWith(root + sep)) {
		throw new HarnessError(`image_generate: refusing to write outside the workspace root (${root}); pass a path inside the workspace`, "VISION_GENERATE_PATH_OUTSIDE_WORKSPACE");
	}
	return { path: target, workspace: root };
}

/** Call the OpenAI-compatible images endpoint and save the result. */
async function generateImage(ctx, resolved, args, exec) {
	const apiKey = await resolveApiKey(ctx, resolved);
	const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
	if (prompt.length === 0) {
		throw new HarnessError("image_generate: prompt must be a non-empty string", "VISION_GENERATE_INVALID_PROMPT");
	}
	const explicitSize = typeof args.size === "string" && args.size.length > 0 ? args.size : void 0;
	let size = explicitSize ?? resolved.imageSize;
	let finalPrompt = prompt;
	let enhanced = false;
	let promptEngineerError = void 0;
	if (resolved.promptEnhance) {
		const result = await enhancePrompt(ctx, resolved, exec, prompt, explicitSize);
		if (result.prompt !== prompt) {
			finalPrompt = result.prompt;
			enhanced = true;
		}
		if (result.size !== void 0 && explicitSize === void 0 && result.size !== size) {
			size = result.size;
			enhanced = true;
		}
		if (result.error !== void 0) promptEngineerError = result.error;
	}
	const endpoint = `${resolved.baseUrl.replace(/\/+$/, "")}/images/generations`;
	const body = {
		model: resolved.generateModel,
		prompt: finalPrompt,
		n: 1,
		size,
		response_format: "b64_json"
	};
	let response;
	try {
		response = await fetch(endpoint, {
			method: "POST",
			redirect: "error",
			headers: {
				authorization: `Bearer ${apiKey}`,
				"content-type": "application/json",
				accept: "application/json",
				"user-agent": "dsh-plugin-vision"
			},
			body: JSON.stringify(body),
			...exec.signal !== void 0 ? { signal: exec.signal } : {}
		});
	} catch (error) {
		if (exec.signal?.aborted === true || (error instanceof Error && error.name === "AbortError")) {
			throw new HarnessError("image_generate: the generation request was aborted", "VISION_ABORTED", { cause: error });
		}
		throw new HarnessError(`image_generate: generation request failed: ${String(error)}`, "VISION_PROVIDER_ERROR", { cause: error });
	}
	if (!response.ok) {
		let message = `generation API error (HTTP ${response.status})`;
		try {
			const parsed = await response.json();
			const detail = typeof parsed.error === "string" ? parsed.error : parsed.error?.message ?? parsed.message;
			if (typeof detail === "string" && detail.length > 0) message = detail;
		} catch {
			// keep the status-only message
		}
		throw new HarnessError(`image_generate: ${message}`, "VISION_PROVIDER_ERROR");
	}
	let parsed;
	try {
		parsed = await response.json();
	} catch (error) {
		throw new HarnessError(`image_generate: generation API returned an unprocessable response: ${String(error)}`, "VISION_PROVIDER_ERROR", { cause: error });
	}
	const encoded = parsed?.data?.[0]?.b64_json;
	if (typeof encoded !== "string" || encoded.length === 0) {
		const detail = typeof parsed?.error === "string" ? parsed.error : parsed?.error?.message ?? "empty generation result";
		throw new HarnessError(`image_generate: generation API returned no image (${detail})`, "VISION_GENERATE_EMPTY_RESULT");
	}
	let data;
	try {
		data = Buffer.from(encoded, "base64");
	} catch (error) {
		throw new HarnessError(`image_generate: generation API returned invalid base64: ${String(error)}`, "VISION_GENERATE_EMPTY_RESULT", { cause: error });
	}
	const mediaType = detectMediaType(data);
	if (mediaType === void 0) {
		throw new HarnessError("image_generate: the generated payload is not a supported image (png, jpeg, gif, webp)", "VISION_GENERATE_EMPTY_RESULT");
	}
	const ext = extensionFor(mediaType);
	let outputPath = args.output_path;
	if (outputPath !== void 0 && outputPath.length > 0 && !/\.[a-z0-9]{2,5}$/i.test(outputPath)) outputPath = `${outputPath}.${ext}`;
	const { path: target, workspace } = resolveOutputPath(exec.agent?.session?.header.cwd, outputPath);
	await mkdir(dirname(target), { recursive: true });
	await writeFile(target, data);
	return {
		path: target,
		mediaType,
		bytes: data.byteLength,
		workspace,
		enhanced,
		...promptEngineerError !== void 0 ? { promptEngineerError } : {}
	};
}

/** Output declaration: the analysis plus the image facts the tool saw. */
const OUTPUT = {
	schema: {
		type: "object",
		additionalProperties: false,
		properties: {
			analysis: { type: "string", required: true },
			mediaType: { type: "string" },
			bytes: { type: "number" },
			sourcePath: { type: "string" }
		}
	},
	render: (_args, value) => [{
		type: "text",
		text: JSON.stringify(value)
	}]
};

/** Output declaration for image_generate: the saved file plus image facts. */
const OUTPUT_GENERATE = {
	schema: {
		type: "object",
		additionalProperties: false,
		properties: {
			path: { type: "string", required: true },
			mediaType: { type: "string" },
			bytes: { type: "number" },
			workspace: { type: "string" },
			enhanced: { type: "boolean" },
			promptEngineerError: { type: "string" }
		}
	},
	render: (_args, value) => [{
		type: "text",
		text: JSON.stringify(value)
	}]
};

/** Register the model-facing tools. */
function apply(ctx, config) {
	const resolved = resolveConfig(config);
	ctx.tools.register(defineTool({
		name: "image_analyze",
		description: "Analyze an image file with a vision-capable model and answer questions about its content. Use this when the user asks about an image (a screenshot, photo, diagram, chart, scan, or drawing), or when understanding an image file in the workspace would help the task. Pass the image's file path (absolute, or relative to the workspace root). The image must be a png, jpeg, gif, or webp file. Returns a text description or the answer to the given question; the main agent model never sees the pixels, only this text.",
		parameters: {
			path: {
				type: "string",
				required: true,
				description: "Path to the image file, absolute or relative to the workspace root."
			},
			question: {
				type: "string",
				description: "Optional specific question to answer about the image; when omitted, the image is described in detail."
			}
		},
		output: OUTPUT,
		timeoutMs: resolved.timeoutMs,
		execute(args, exec) {
			return analyzeImage(ctx, resolved, args, exec);
		},
		presentCall: (args) => ({
			card: "generic",
			title: "Analyze image",
			kind: "read",
			rawInput: args.path
		})
	}));
	ctx.tools.register(defineTool({
		name: "image_generate",
		description: "Generate an image from a text description using an image-generation model (e.g. gpt-image-1, gpt-image-2) through an OpenAI-compatible images/generations endpoint, and save the PNG into the workspace. Before generating, a prompt-engineering pass runs automatically using the session's own model (the one dsh is already using, e.g. DeepSeek): it understands the request, rewrites it into a structured image prompt (goal, subject, composition, style, lighting, details, text, constraints), and picks an official output size unless the caller overrides 'size'. Use when the user asks to create, draw, design, or generate an image. Returns the saved file path and image facts; the generated pixels are not shown to the model, only the path.",
		parameters: {
			prompt: {
				type: "string",
				required: true,
				description: "The user's image request in natural language. It is rewritten into a structured prompt by the prompt-engineering pass before being sent to the generation model."
			},
			output_path: {
				type: "string",
				description: "Optional file path to save the image to, relative to the workspace root (must stay inside the workspace). Defaults to generated-<timestamp>.png in the workspace root."
			},
			size: {
				type: "string",
				description: "Optional output size, e.g. 1024x1024, 1536x1024, 1024x1536, 2048x2048, 2048x1152, 3840x2160, 2160x3840. When omitted, the prompt-engineering pass picks one of the configured allowedSizes automatically; falls back to the configured imageSize."
			}
		},
		output: OUTPUT_GENERATE,
		timeoutMs: resolved.timeoutMs,
		execute(args, exec) {
			return generateImage(ctx, resolved, args, exec);
		},
		presentCall: (args) => ({
			card: "generic",
			title: "Generate image",
			kind: "other",
			rawInput: args.prompt
		})
	}));
}

export { Config, apply, inject, name };
