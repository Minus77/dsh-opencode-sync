# OpenCode Go 模型同步 · OpenCode Go Sync

[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE) [![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-plugin-3a42d6)](https://github.com/deepseek-ai/deepseek-harness)

**中文** · [English](./README_en.md)

一个 DeepSeek Harness 插件：用**一条路由**提供 OpenCode Go 的全部模型，模型列表直接来自 OpenCode 官方网关，而不是 `pi-ai` 打包时的静态快照。启动时同步一次，之后每小时同步；新增的模型自动可用，官方下线的模型自动消失，全程只有一个 "OpenCode Go" 分组。

## 它解决什么问题

`pi-ai` 里的 `opencode-go` 模型表是**构建时快照**（随包发布的 `opencode-go.json`，本仓库对照的版本生成于 2026-10-15）。官方网关一上新模型、一下线旧模型，DSH 里的列表就和 [opencode.ai/go](https://opencode.ai/go) 对不上：既有官网早就没有的模型，也没有官网刚上的模型。

同时，`llm-pi-ai` 的配置 schema 表达不了这件事：`models` 条目不能单独声明 wire 协议，而 OpenCode Go 网关是四协议混合（Chat Completions / Responses / Anthropic Messages / Gemini）。想补上新模型，只能每种协议拆一条路由，界面上就会冒出好几个分组。

这个插件接管 `opencode-go` 这一条路由，复用 `pi-ai` 自带的 OpenCode Go provider（四套协议流、网关要求的 `x-opencode-session` 请求头都在里面），只替换它的模型列表：

- **一个分组**：全部 chat 模型都在 "OpenCode Go" 下，不再按协议拆开。
- **跟着官方走**：模型表来自 `GET https://opencode.ai/inference/go/v1/models`，增删即时生效。
- **不丢精调参数**：仍在线的模型沿用 `pi-ai` 内置条目（协议、兼容开关、思考档位、定价原样保留）。
- **失败不致命**：同步失败重试并退回上次成功的列表，不会因为一次网络抖动退回 2026-10 的旧快照。

## 功能

| 能力 | 说明 |
| --- | --- |
| 单一模型分组 | 官方全部 chat 模型挂在 `opencode-go` 一条路由下 |
| 官方目录同步 | 启动即同步，成功后每小时刷新一次 |
| 合并策略 | 内置目录仍描述的模型保留其精调对象；只有官方列表知道的模型按官方元数据构建 |
| 严格跟随官方 | 官方列表里没有的模型从路由移除；`keepShippedModels: true` 可改成保留内置目录、只要列表稳定 |
| 接管不打断 | `llm-pi-ai` 仍占用 `opencode-go` 时，插件先让旧路由继续服务，对方释放后在同一轮事件里无缝接管：不重启、不空窗 |
| 接管后设置页仍有它 | 内置的 OpenCode Go 行在接管后不再渲染（DSH 模型页只列设置文档里配置的提供商），模型页底部改由本插件的卡片接手：路由归属提示、密钥状态、保存密钥 |
| 失败退避重试 | 2s → 5s → 15s → 45s → 2min → 5min → 每 15 分钟，直到成功 |
| 上次成功列表落盘 | 离线或受阻时用缓存列表提供服务，而不是过期快照 |
| 状态文件 | 每次尝试写 `~/.cache/dsh-opencode-sync/status.json`，一眼定位"列表为什么不对" |
| 实时刷新界面 | 同步到变化后广播 `llm/models-updated`，打开着的模型选择器无需重启即更新 |
| 协议自适应 | 新模型的协议取自官方 `recommended_api`，端点取自该协议的 `base_url` |
| 凭据沿用 | 仍然读 `OPENCODE_GO_API_KEY`，逐请求解析，不落盘明文 |

## 安装

要求：DeepSeek Harness `>= 0.2.2-rc.5`（需要导出 `PiAiAdapter` 的 `@deepseek-ai/dsh-llm-pi-ai`），`@earendil-works/pi-ai` `1.3.x`。

### 1. 添加本目录为插件（推荐）

在 DSH 里打开 **插件 → 添加插件**，选择本仓库所在目录（含 `package.json` 与 `cordis.patch.yml`）。安装动作会把它链接进 profile 并加入 `dsh.profile.bundles`，随后立即生效。

### 2. 确认 profile 已加载它

安装后，`~/.dsh/profiles/<profile>/package.json` 应当形如：

```json
{
  "dependencies": {
    "dsh-opencode-sync": "link:/absolute/path/to/dsh-opencode-sync"
  },
  "dsh": {
    "profile": {
      "bundles": ["…", "dsh-opencode-sync"]
    }
  }
}
```

**接管顺序：先装插件，再清空 `llm-pi-ai`（顺序反了也没关系）。** 插件装好后，如果 `llm-pi-ai` 还声明着 `opencode-go`，插件不会报错、也不会抢：原路由继续服务，`status.json` 记一条 `route-busy`，每 10 秒重试一次。把那段配置清空：

```yaml
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config: {}
```

`llm-pi-ai` 释放路由的那一刻（热加载或下次启动），插件在同一轮 `llm/adapters-updated` 事件里接管，选择器不会出现空窗，正在跑的任务也不会因为路由换主而中断。

交接后 **设置 → 模型** 里的内置 OpenCode Go 行会消失，这是渲染规则而不是配置被删：模型页只列设置文档里仍配置的提供商，而 `llm-pi-ai.providers` 已按约定清空。同一个页面底部会出现本插件的 **OpenCode Go** 卡片，显示实时服务状态与密钥状态，也可以在那里保存密钥。卡片只写凭据，不会把 provider 配置写回 `llm-pi-ai`。同步路径从不写设置，之后的每次刷新也不会动 `cordis.patch.yml` 或凭据。

> **注意：交接时只删配置，不要用“删除提供商”。** 只移除 `cordis.patch.yml` 里 `llm-pi-ai` 的 `providers.opencode-go` 段，`$DSH_HOME/.credentials.yaml` 里的 `OPENCODE_GO_API_KEY` 会原样保留，插件继续用同一引用请求。若在 **设置 → 模型** 里点 **删除提供商**，DSH 会同时删除该凭据；那不是插件安装造成的，而是删除提供商的正常行为（界面有提示）。凭据已被删时，插件会在 `status.json` 的 `error` 里报 `MISSING_CREDENTIAL`；在模型页底部的插件卡片里保存一次密钥即可写回，卡片只写凭据，不会重新声明 provider。

### 本地开发

改完 `index.js`、`client.js` 或 `lib/` 下的文件后需要重启 DSH：链接安装的本地包必须重启才能换到新的模块代，HMR 不会热加载它。只改了浏览器半时，重启后再刷新页面。

## 使用

### 打开

模型选择器里只会多出一个 **OpenCode Go** 分组，展开即是官方当前的全部模型；不需要任何额外开关。

### 切换模型

选中任意模型即可对话。仍在 `pi-ai` 内置目录里的模型（如 `glm-5.3`、`deepseek-v4.1-flash`）保留原有思考档位与定价；新模型（如 `glm-5.4`、`qwen4-max`）的思考档位来自官方 `capabilities.reasoning.effort`。

### 刷新

无需手动操作。启动同步一次，成功后每小时一次；失败按退避阶梯重试。想立刻确认状态，读状态文件：

```bash
cat ~/.cache/dsh-opencode-sync/status.json
```

`ok: true` 加 `source: "live"` 表示正在用官方实时列表；`source: "cache"` 表示用了上次成功的缓存；`source: "shipped"` 表示连缓存都没有，正在用内置快照。

## 配置

插件行（`opencode-go-sync`）的全部字段都是可选的：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `apiKeyEnv` | `OPENCODE_GO_API_KEY` | 请求与同步使用的凭据引用；volatile 字段，模型页卡片直接读当前引用，改动下一次请求即生效，不必重启 |
| `displayName` | `OpenCode Go` | 选择器里的分组名；路由键固定为 `opencode-go`，不要改 |
| `modelsUrl` | `https://opencode.ai/inference/go/v1/models` | 模型列表端点 |
| `refreshHours` | `1` | 成功后的刷新间隔（小时）；`0` 表示每次启动只同步一次 |
| `attempts` | `3` | 单次同步的请求尝试次数，之后交给退避阶梯 |
| `keepShippedModels` | `false` | 是否保留官方列表里没有的内置模型；`true` 表示列表稳定优先、已下线模型仍可选 |

## 同步机制

### 合并规则

按官方列表顺序逐条处理：

1. **内置目录仍描述该 id** → 直接沿用 `pi-ai` 的模型对象，协议、端点、`compat`、思考档位、定价一个不改；
2. **只有官方列表知道该 id** → 按官方元数据构建：协议取 `recommended_api`，端点取该协议的 `base_url`（Anthropic SDK 自己补 `/v1`，因此规范化掉尾部 `/v1`），上下文与输出上限取 `limit`，模态取 `modalities.input`，思考档位取 `capabilities.reasoning.effort`，`compat` 按各协议在内置目录里的既有写法镜像；
3. **内置目录有、官方列表没有** → 从路由移除（`keepShippedModels: true` 时改为保留）。

### 失败与恢复

首次同步可能早于凭据服务就绪，网络也可能抖动，因此单次失败**不是**最终结论：

- 每次尝试重新解析凭据引用；
- 失败进入退避阶梯（2s → 5s → 15s → 45s → 2min → 5min → 每 15 分钟）直到成功；
- 上次成功的官方列表缓存到 `~/.cache/dsh-opencode-sync/models.json`，离线启动也显示真实目录；
- 每次尝试写 `status.json`（时间、来源、模型数、增删、错误）；
- 同步到变化后广播 `llm/models-updated`，界面即时刷新。

## 已知边界

- **接管式插件**：`llm-pi-ai` 或 Models 设置页不要再配置 `opencode-go`。占用期间插件会等待而不是报错，但只有对方释放后它才会接管（`status.json` 的 `phase` 为 `route-busy` 即此状态）。
- **接管后内置行消失是预期行为**：`llm-pi-ai.providers.opencode-go` 为空，DSH 模型页就画不出那一行，但路由照常服务。这条路由在设置页的入口是模型页底部的插件卡片（状态与密钥），卡片只在“插件正在服务该路由且 `llm-pi-ai` 不再配置它”时出现，两个条件缺一个都会隐藏，以免同一路由出现两个入口；卡片可写凭据，不可写 `llm-pi-ai` 配置。
- **区域限制模型**：部分模型（如 `muse-ember-1.1-free`）带官方 `limited_regions` 标记，网关对不支持的地区返回 `403 RegionError`。插件会把它改写为“当前地区不可用”，不再误报成 API Key / 认证错误。
- **保留模式下的模型可能已下线**：开启 `keepShippedModels` 后，官方不再提供的模型仍会出现在列表里，选中它会在请求时报上游错误；默认关闭即严格跟随官方。
- **思考档位是推断**：官方若未公布 `effort` 词汇，新模型使用保守的 `low` / `medium` / `high` 阶梯；某档位被网关拒绝时，改该条目的 `reasoningEfforts` 即可。
- **未知协议会被跳过**：官方若上线本 provider 不支持的协议，该模型跳过并在日志与 `status.json` 的 `skipped` 中说明，不会拖垮整条路由。
- **缓存写价记账为 0**：新模型的 `cacheWrite` 记为 0，输入 / 输出 / 缓存读价照常。
- **列表变化才广播**：内容未变化时不重复通知界面。
- **只在 macOS 桌面 profile 上验证过**；其他组合（无凭据桥、无附件服务）未逐一测试。

## 开发

```text
index.js           插件入口：路由注册、凭据解析、同步调度、状态文件
client.js          浏览器半：模型页底部的 OpenCode Go 卡片（路由归属提示、密钥状态、保存密钥），只写凭据
lib/models.js      纯函数：官方列表 × 内置目录 → 模型列表（无 harness 依赖，可离线测试）
lib/store.js       纯函数：列表缓存与状态读写
cordis.patch.yml   插入 opencode-go-sync 插件行
locale/            插件页标题与描述（zh / en）
docs/DETAIL.md     插件详情页正文
icon.svg           插件图标
```

设计要点：

- **复用而非重写**：`stream` / `streamSimple` 委托给 `pi-ai` 的 `opencodeGoProvider()`，因此四种协议与 `x-opencode-session` 头不必在本项目里实现一遍；本项目只替换 `getModels()`。
- **缺失的是入口，不是数据**：同步只改内存里的模型列表和 `~/.cache/dsh-opencode-sync/` 下的缓存，从不写设置文档；接管后设置页少了一行，用底部卡片补上，而不是去写 `llm-pi-ai` 配置。
- **可离线验证**：`lib/` 下的模块不 import 任何 harness 服务。先 `npm install`（运行时包列为 devDependencies），再 `npm test`；`node:test` 覆盖合并、缓存、区域错误、卡片状态、Remote 拼装、密钥校验、`settings.models.footer` 注册与真实 Host 入口启动。
- **状态可观测**：任何"列表不对"的问题，先看 `status.json`，再看日志里的 `opencode-go-sync:` 前缀。

## 隐私

插件只做一件事对外的请求：带着你的 API key 向 `https://opencode.ai/inference/go/v1/models` 取模型列表。它不发送任何会话内容、提示词或文件路径。本地只落两类数据：模型列表缓存与同步状态，均在 `~/.cache/dsh-opencode-sync/` 下，**不含 API key**。

## 许可证

[MIT](./LICENSE) © 2026 Lewis Wu
