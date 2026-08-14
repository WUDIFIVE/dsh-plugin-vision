# dsh-plugin-vision（dsh 识图插件）

[English](README.en.md) | **中文**

让 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）拥有**识图能力**的可插拔插件。

插件注册一个模型工具 `image_analyze`：通过 dsh 的沙箱 `fs` 服务读取图片文件（遵循工作区与权限策略），发送到 **OpenAI 兼容的视觉接口**（`chat/completions` + `image_url` 内容块），返回文字描述或回答。接口地址、模型、密钥全部可配置——官方 OpenAI、各类中转/代理、自建 OpenAI 兼容网关都可以用。

> **为什么需要这个插件**：dsh 自带的 DeepSeek 适配器不支持图片内容（会报 `UNSUPPORTED_CONTENT`）。本插件把「图片 → 文字」交给一个视觉模型完成，所以你的主 agent 模型完全不需要支持识图。

## 特性

- 完全可插拔：出现在「设置 → 插件 → 插件列表」里，配置修改可热更新
- 通过沙箱文件系统读图，工作区与权限策略照常生效
- OpenAI 兼容：`baseUrl`、`model`、密钥随意配置
- 支持 png / jpeg / gif / webp，带大小上限和超时保护

## 环境要求

- 已安装并运行 DeepSeek Harness Web 版（先装 Node.js，然后 `npx -y @deepseek-ai/dsh web`）
- 一个 **OpenAI 兼容接口背后的视觉对话模型**，例如 `gpt-4o`、`gpt-4o-mini`、`gpt-4.1`
- ⚠️ **文生图模型不能识图**（如 `gpt-image-1` / "ChatGPT Image" 系列只会画图、不会读图）。如果你的 "ChatGPT Image 2" 是生成模型，识图不会工作——需要一个能接受图片输入的对话模型，或确认你的中转把它以可读图 chat 模型的方式暴露

---

## 🚀 不想自己动手？让 dsh 的 agent 帮你装（推荐）

**直接把下面整段话复制给你的 agent**（就是你现在正在聊天的这个），它会自己完成安装：

> 请帮我安装 dsh-plugin-vision 识图插件：
>
> 1. 执行 `git clone https://github.com/WUDIFIVE/dsh-plugin-vision.git`（克隆到临时目录）
> 2. 把克隆下来的 `dsh-plugin-vision` 文件夹整个复制到 `~/.dsh/profiles/web/dsh-plugin-vision`（如果目标已存在，先删除旧的再复制）
> 3. 在 `~/.dsh/profiles/web/cordis.patch.yml` 末尾追加以下内容：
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
> 4. 检查「设置 → 插件 → 插件列表」里出现 `vision` 且状态为启用
> 5. 如果写入 `~/.dsh` 需要权限批准，提示我点允许即可

> 💡 提示：如果 agent 提示需要权限，点「允许」即可；配置改完通常会自动热更新，如果没生效就重启 `dsh web`。

**或者**，如果你的电脑已经配好 pnpm，可以直接给 agent 这一条命令：

```
dsh plugin --profile web add github:WUDIFIVE/dsh-plugin-vision
```

装完后让 agent 在 `~/.dsh/profiles/web/cordis.patch.yml` 追加 `name: dsh-plugin-vision`（短名）的条目（见下文「正式安装」）。

---

## 安装（手动）

### macOS / Linux

**1. 把插件装进 profile（正式方式，需要 pnpm）：**

```bash
dsh plugin --profile web add github:WUDIFIVE/dsh-plugin-vision
```

> 发布到 npm 后也可用：`dsh plugin --profile web add dsh-plugin-vision`。
> 启用 pnpm：`corepack enable`，或 `npm install -g pnpm`。

**2. 在 profile 补丁里加条目** —— 追加到 `~/.dsh/profiles/web/cordis.patch.yml`：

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

**3. 重启 Web UI（或等配置热更新生效）：**

```bash
dsh web
```

打开「设置 → 插件 → 插件列表」，应能看到 `vision` 处于启用状态。

### Windows（PowerShell）

同样三步，路径换成 Windows 写法：

```powershell
# 1. 安装（需要 pnpm：corepack enable，或 npm install -g pnpm）
dsh plugin --profile web add github:WUDIFIVE/dsh-plugin-vision

# 2. 把上面的条目追加到：
#    $HOME\.dsh\profiles\web\cordis.patch.yml

# 3. 重启
dsh web
```

### 免 pnpm 的拷贝方式（macOS / Linux / Windows 通用）

没有 pnpm 时，把插件文件夹复制进 profile 目录，用相对路径引用：

```bash
# macOS / Linux
cp -R dsh-plugin-vision ~/.dsh/profiles/web/

# Windows PowerShell
Copy-Item dsh-plugin-vision -Recurse $HOME\.dsh\profiles\web\dsh-plugin-vision
```

然后条目里的 `name` 写成 `'./dsh-plugin-vision/lib/index.js'`（相对路径，不要写短名）。插件依赖会从 profile 的 hoisted `node_modules` 向上解析，无需额外安装。

## 配置项

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `apiKey` | `""` | 字面量密钥；留空则走凭据/环境变量 |
| `apiKeyEnv` | `OPENAI_API_KEY` | 环境变量名或凭据名 |
| `baseUrl` | `https://api.openai.com/v1` | OpenAI 兼容 API 根地址（自动拼接 `/chat/completions`） |
| `model` | `gpt-4o` | 视觉对话模型 id |
| `detail` | `auto` | `auto` / `low` / `high`，图片采样精细度 |
| `timeoutMs` | `120000` | 单次调用超时（含图片上传） |
| `maxImageBytes` | `15728640` (15 MiB) | 图片大小上限 |
| `maxTokens` | `1024` | 返回文字上限 |
| `defaultPrompt` | `Describe this image in detail...` | 未给问题时使用的提示词 |

密钥解析优先级：配置 `apiKey` → 凭据服务（Web「设置 → 模型」页写入的）→ 环境变量 `apiKeyEnv`。

## 使用方法

agent 需要识图时会自动调用 `image_analyze`，参数：

- `path`（必填）：图片路径——绝对路径，或相对工作区根目录；支持 png / jpeg / gif / webp
- `question`（可选）：针对图片的具体问题；省略时默认详细描述图片

示例对话：

> 看一下工作区里的 `docs/架构图.png`，用中文总结里面的模块关系
>
> 看看 `screenshots/login-bug.png`，报了什么错？表单字段是什么状态？
>
> 读取 `scans/receipt.jpg`，提取总金额和日期

注意：聊天里直接上传的图片对工具不可见（dsh 的 DeepSeek 适配器本身也拒绝图片上传）。先把图片存到磁盘，再给它路径。

## 工作原理

```
image_analyze(path, question?)
   │
   ├─ ctx.fs.resolve/stat/readBytes   （沙箱策略生效）
   ├─ 识别图片类型（png/jpeg/gif/webp 魔数）
   ├─ data:image/...;base64
   └─ POST {baseUrl}/chat/completions
        messages: [{role:user, content:[
          {type:text, text:question},
          {type:image_url, image_url:{url:dataUrl, detail}}
        ]}]
        → choices[0].message.content
```

## 本地测试

```bash
git clone https://github.com/WUDIFIVE/dsh-plugin-vision.git
cd dsh-plugin-vision
npm install        # 安装本地测试用的 @deepseek-ai/* 依赖
node test/smoke.mjs
```

冒烟测试共 13 项：模块导出、工具注册、请求体（base64 data URL、模型、问题）、密钥解析顺序、各类错误路径。`fetch` 已 mock，不需要真实密钥。

## 故障排查

| 错误码 | 含义 |
| --- | --- |
| `VISION_FS_UNAVAILABLE` | 部署中没有 fs 服务 |
| `VISION_IMAGE_NOT_FOUND` | 文件不存在或不是普通文件 |
| `VISION_IMAGE_TOO_LARGE` | 超过 `maxImageBytes`，请先压缩/裁剪 |
| `VISION_UNSUPPORTED_IMAGE` | 不是 png/jpeg/gif/webp |
| `VISION_CREDENTIAL_MISSING` | `apiKeyEnv` 对应的密钥未配置 |
| `VISION_PROVIDER_ERROR` | 接口错误——包含上游返回的原始信息（密钥错、模型不存在等） |
| `VISION_EMPTY_RESULT` | 模型返回了空内容 |
| `VISION_ABORTED` | 工具调用被取消 |

## License

[MIT](LICENSE)
