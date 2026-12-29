# AGENTS.md

本文件给在 `pi-agent-acp` 仓库中工作的 agent。这里的规则优先于个人习惯。

## 仓库定位

`@wujiaming88/pi-agent-acp` 是 Pi coding agent 的 ACP (Agent Client Protocol) 适配器，通过 Pi 原生 `--mode rpc` JSONL 协议通信。它不是 `pi-acp` 的包装层，使用 `@agentclientprotocol/sdk@2.16.1` 同时提供 ACP v1 和 ACP v2 预览入口（后者为 `@agentclientprotocol/sdk/experimental/v2`），通过 SDK 的 `AgentProtocolRouter` 在同一 stdio 端点按 `initialize.protocolVersion` 协商。面向 Pi 1.6.1+，当前按 Pi 1.12.0 验证。

## 硬性规则：分支、PR 与 tag

1. **禁止向 `main` 分支提交。** 不要在 `main` 上直接 `git commit`、直接 push 或本地合并后推送。`main` 只用于同步已合并的发布提交和打 tag。
2. **默认使用分支开发模式。** 每个任务都从最新 `origin/main` 起一个短命分支，例如：

   ```bash
   git fetch origin --tags
   git switch main
   git pull --ff-only origin main
   git switch -c feat/<name> origin/main
   ```

   分支名使用 `feat/…`、`fix/…`、`docs/…` 或 `chore/…`。同一时间不要在本机堆叠多个未合并的特性分支。
3. **开发完成走 PR + tag。** 推送分支、对 `main` 开 PR，通过 PR 合并；合并后切回 `main` 快进，在合并后的 `main` 提交上创建 annotated tag 并推送。tag 使用 `v<package.json version>`，不要从未合并的分支打发布 tag。合并后删除本地和远端特性分支。
4. **不要在 PR 合并前发布。** 不要把特性分支构建当作正式版本发布，也不要复用已经存在的 tag。需要发版时同步更新 `package.json` 的 `version`，并确保 tag 与该版本一致。

## 开发流程

- 开始前先确认工作树干净，并从最新的 `origin/main` 起分支。
- 只改与当前任务相关的文件；不要把无关的重构、格式化或依赖升级混进同一个 PR。
- 提交信息使用英文和常见前缀：`feat:`、`fix:`、`docs:`、`chore:`、`perf:`（可带 scope，例如 `fix(session): …`）。
- PR 的 base 始终是 `main`。PR 描述写清改动、验证结果和未验证的部分。
- 行为变化同步更新 `README.md`、`e2e/README.md` 或相关注释；发布前检查 `package.json` 的 `files` 是否仍覆盖需要发布的文件。

## 测试与验证

在仓库根目录运行：

```bash
npm test
npm run coverage
npm run lint
```

- 新增或修复行为必须补对应单测；`npm run coverage` 当前要求行覆盖率不低于 95%，不要通过排除文件或跳过测试来达标。
- `npm run lint` 目前检查入口和适配器文件的语法；提交前至少保证 `node --check` 对改动文件通过。
- `npm run e2e` 会启动真实 Pi 并消耗模型 token，不是默认的离线测试。需要已配置好的 Pi 1.6.1+（已验证 1.12.0）和 `e2e/pi-acp-e2e.ts` 扩展夹具；运行方式、临时 agent 目录和压缩阈值见 `e2e/README.md`。不要把 `auth.json`、`models.json` 或任何凭据复制进仓库或提交。
- `npm run e2e:v2` 是 ACP v2 预览的真实 Pi 测试，同样消耗 token；它不依赖扩展夹具，但需要 `PI_CODING_AGENT_DIR` 或 Pi 的默认 agent 目录。
- 涉及协议、会话、事件映射或 Pi 版本兼容性的改动，要说明是否跑过真实 E2E；没跑过就如实写“未跑真实 E2E”，不要用单测代替结论。

## 代码约束

- 使用 ESM（`"type": "module"`）和 Node.js 22+（`engines` 当前为 `>=22.19.0`）。
- `stdout` 只用于 ACP JSONL 协议输出；诊断信息写 `stderr`，不要在 `stdout` 打印日志。
- 保持 Pi 1.6.1+ 兼容：Pi 新版本才有的 RPC 命令或能力要探测/回退，不要假设远端一定有；涉及 ACP 新能力时按客户端声明的 capability 决定是否发送。
- ACP v2 目前是 Preview，协议与 SDK API 可能变化。v1 和 v2 的实现要保持独立分支（v1 走默认入口，v2 走 `experimental/v2/unstable`），不要混用两个入口的 app 类；新增 v2 能力前先核对客户端 capability 和 v2 规范。v2 的 `replayFrom` 暂不支持，必须明确以 `-32602` 拒绝，不能静默忽略；`session/fork` 使用 v2 unstable 入口，必须同时广告 `session.fork` 能力。
- 不要把客户端/适配器未声明或未上报的数据合成出来；未知能力应省略或明确降级。
- 不要提交 `node_modules/`、`coverage/`、日志、临时 agent 目录或密钥文件。

## 目录速览

- `src/index.js`：CLI 入口（stdio ACP server）。
- `src/adapter.js`：ACP agent 初始化、会话创建/加载/恢复/关闭、标题等请求处理。
- `src/session.js`：单个 Pi 会话的状态、事件与 ACP 映射。
- `src/pi-rpc.js`：Pi `--mode rpc` 子进程与 JSONL RPC 客户端。
- `src/mapping.js`：Pi 消息/工具调用/用量到 ACP 结构的映射。
- `src/v2-adapter.js` / `src/v2-mapping.js`：ACP v2 预览的协议处理与映射。
- `src/pi-sessions.js`：ACP v2 `session/list` 读取 Pi 会话文件。
- `tests/`：离线单测（fake Pi RPC 与进程内 ACP 客户端）。
- `e2e/`：真实 Pi 端到端测试与扩展夹具；运行前阅读 `e2e/README.md`。

## 发布清单

1. 在特性分支完成实现与测试。
2. 如行为或版本变化，更新 `package.json` 的 `version`（以及需要同步的文档）。
3. 提交、推送分支并开 PR；确认 PR 通过后合并到 `main`。
4. 切回 `main` 并 `git pull --ff-only origin main`，在合并提交上打 annotated tag：

   ```bash
   git tag -a v<version> -m "v<version> — <summary>"
   git push origin v<version>
   ```

5. 核对 tag 指向合并后的 `main` 提交，工作树干净。
