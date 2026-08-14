# dsh-plugin-vision

[**English**](README.en.md) | [中文](README.md)

Give [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) the ability to **see images**.

A pluggable, host-plane Cordis plugin that registers one model-facing tool, `image_analyze`: it reads an image file through dsh's sandboxed `fs` service (so workspace and permission policy apply), sends it to an **OpenAI-compatible vision endpoint** (`chat/completions` with `image_url` content), and returns a text description or answer. The endpoint, model, and credential are all configuration — official OpenAI, relay/proxy services, or self-hosted OpenAI-compatible gateways all work.

> **Why this plugin exists:** dsh's built-in DeepSeek adapter rejects image content (`UNSUPPORTED_CONTENT`). This plugin delegates "image → text" to a vision-capable model, so your main agent model does not need vision support at all.

## Features

- Pluggable like every dsh plugin: appears in the Settings → Plugins → Plugin list, config changes hot-reload
- Reads images through the sandboxed filesystem — workspace and permission policy apply
- OpenAI-compatible: configure `baseUrl`, `model`, and API key freely
- Supports png / jpeg / gif / webp, with configurable size limits and timeouts

## Requirements

- A running [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) Web profile (install Node.js first, then `npx -y @deepseek-ai/dsh web`)
- A **vision-capable chat model** behind an OpenAI-compatible API — e.g. `gpt-4o`, `gpt-4o-mini`, `gpt-4.1`
- ⚠️ Image-**generation** models (like `gpt-image-1` / "ChatGPT Image") **cannot read images** — they only draw them. If your "ChatGPT Image 2" is a generation model, recognition will not work; you need a vision chat model, or a relay that exposes one as an image-input chat model

---

## 🚀 Don't want to do it yourself? Let your dsh agent install it

**Copy the whole block below to your agent** (the one you are chatting with right now) — it will do the installation for you:

> Please install the dsh-plugin-vision vision plugin for me:
>
> 1. Run `git clone https://github.com/WUDIFIVE/dsh-plugin-vision.git` (clone into a temp directory)
> 2. Copy the whole `dsh-plugin-vision` folder into `~/.dsh/profiles/web/dsh-plugin-vision` (if the target exists, remove the old copy first)
> 3. Append the following to `~/.dsh/profiles/web/cordis.patch.yml`:
>
>    ```yaml
>    - insert:
>        - id: vision
>          name: './dsh-plugin-vision/lib/index.js'
>          config:
>            apiKeyEnv: OPENAI_API_KEY
>            baseUrl: https://api.openai.com/v1
>            model: gpt-4o
>            detail: auto
>            timeoutMs: 120000
>            maxImageBytes: 15728640
>            maxTokens: 1024
>    ```
>
> 4. Check Settings → Plugins → Plugin list shows `vision` enabled
> 5. If writing to `~/.dsh` needs permission approval, prompt me to allow it

> 💡 The agent may ask for permission to write outside the workspace — just approve it. Config changes usually hot-apply; if not, restart `dsh web`.

**Or**, if pnpm is already set up, give your agent this one-liner:

```
dsh plugin --profile web add github:WUDIFIVE/dsh-plugin-vision
```

Then have the agent append an entry with the short name `name: dsh-plugin-vision` to `~/.dsh/profiles/web/cordis.patch.yml` (see "Standard install" below).

---

## Installation (manual)

### macOS / Linux

**1. Install the plugin package into the profile (standard path, requires pnpm):**

```bash
dsh plugin --profile web add github:WUDIFIVE/dsh-plugin-vision
```

> Once published to npm: `dsh plugin --profile web add dsh-plugin-vision`.
> Enable pnpm with `corepack enable`, or `npm install -g pnpm`.

**2. Add the entry to your profile patch** — append to `~/.dsh/profiles/web/cordis.patch.yml`:

```yaml
- insert:
    - id: vision
      name: dsh-plugin-vision
      config:
        apiKeyEnv: OPENAI_API_KEY
        baseUrl: https://api.openai.com/v1
        model: gpt-4o
        detail: auto
        timeoutMs: 120000
        maxImageBytes: 15728640
        maxTokens: 1024
```

**3. Restart the Web UI** (or let config hot-reload apply):

```bash
dsh web
```

Open Settings → Plugins → Plugin list: you should see `vision` as an enabled entry.

### Windows (PowerShell)

Same three steps, with Windows paths:

```powershell
# 1. install (requires pnpm: corepack enable, or npm install -g pnpm)
dsh plugin --profile web add github:WUDIFIVE/dsh-plugin-vision

# 2. append the entry above to:
#    $HOME\.dsh\profiles\web\cordis.patch.yml

# 3. restart
dsh web
```

### No-pnpm alternative (manual copy)

If you cannot install pnpm, copy the plugin folder into the profile directory and reference it by relative path:

```bash
# macOS / Linux
cp -R dsh-plugin-vision ~/.dsh/profiles/web/

# Windows PowerShell
Copy-Item dsh-plugin-vision -Recurse $HOME\.dsh\profiles\web\dsh-plugin-vision
```

Then use `name: './dsh-plugin-vision/lib/index.js'` in the patch entry above instead of `dsh-plugin-vision`. The plugin's dependencies resolve from the profile's hoisted `node_modules`, so no extra install is needed.

## Configuration

| Field | Default | Description |
| --- | --- | --- |
| `apiKey` | `""` | Literal API key. When empty, the credential store / environment is consulted. |
| `apiKeyEnv` | `OPENAI_API_KEY` | Environment-variable or credential-store name holding the key. |
| `baseUrl` | `https://api.openai.com/v1` | OpenAI-compatible API base URL (`/chat/completions` is appended). |
| `model` | `gpt-4o` | Vision-capable chat model id. |
| `detail` | `auto` | `auto` \| `low` \| `high` — image sampling detail hint. |
| `timeoutMs` | `120000` | Hard cap for one tool call, including the model round trip. |
| `maxImageBytes` | `15728640` (15 MiB) | Maximum accepted image size. |
| `maxTokens` | `1024` | `max_tokens` sent to the vision model. |
| `defaultPrompt` | `Describe this image in detail...` | Prompt used when no `question` is given. |

API key resolution order: `apiKey` config → credential service (what the web Models page writes) → `apiKeyEnv` environment variable.

## Usage

The agent automatically calls `image_analyze` when it needs to understand an image. Tool arguments:

- `path` (required): image file path — absolute, or relative to the workspace root. Supported formats: png, jpeg, gif, webp.
- `question` (optional): a specific question about the image; when omitted, the image is described in detail.

Example prompts for your agent:

> Look at `screenshots/login-bug.png` — what error is shown, and what is the state of the form fields?
>
> Read `scans/receipt.jpg` and extract the total amount and date.
>
> 看一下工作区里的 `docs/架构图.png`，用中文总结里面的模块关系

Note: images uploaded directly in chat are not visible to the tool (and dsh's DeepSeek adapter rejects image uploads anyway). Save the image to disk first, then pass its path.

## How it works

```
image_analyze(path, question?)
   │
   ├─ ctx.fs.resolve/stat/readBytes   (sandbox policy applies)
   ├─ detect media type (png/jpeg/gif/webp magic bytes)
   ├─ data:image/...;base64
   └─ POST {baseUrl}/chat/completions
        messages: [{role:user, content:[
          {type:text, text:question},
          {type:image_url, image_url:{url:dataUrl, detail}}
        ]}]
        → choices[0].message.content
```

## Development & testing

```bash
git clone https://github.com/WUDIFIVE/dsh-plugin-vision.git
cd dsh-plugin-vision
npm install        # installs the @deepseek-ai/* dependencies for local testing
node test/smoke.mjs
```

The smoke test runs 13 checks — module shape, tool registration, request body (base64 data URL, model, question), credential resolution order, and error paths — with a stubbed `fetch`, so no real API key is needed.

## Troubleshooting

| Error code | Meaning |
| --- | --- |
| `VISION_FS_UNAVAILABLE` | The deployment has no `fs` service. |
| `VISION_IMAGE_NOT_FOUND` | File does not exist or is not a regular file. |
| `VISION_IMAGE_TOO_LARGE` | Exceeds `maxImageBytes`; resize or crop first. |
| `VISION_UNSUPPORTED_IMAGE` | Not a png/jpeg/gif/webp file. |
| `VISION_CREDENTIAL_MISSING` | No API key found for `apiKeyEnv`. |
| `VISION_PROVIDER_ERROR` | Endpoint error — includes the upstream message (bad key, unknown model, etc.). |
| `VISION_EMPTY_RESULT` | The model returned no usable content. |
| `VISION_ABORTED` | The tool call was cancelled. |

## License

[MIT](LICENSE)
