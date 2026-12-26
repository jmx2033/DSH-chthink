# dsh-chthink（DSH Chinese Thinking）

让 DSH 的**思考内容（思维链 / CoT）以简体中文产出**；最终回答的语言仍跟随用户提问语言。

- **零额外调用、零时延**：只向系统提示词追加一个分区，不做后端/前端翻译。
- **失效静默**：模型不遵循时不打断、不插提示行，只把覆盖率写进本地日志。
- **可回退**：`enabled: false` 或卸载后，行为与未安装一致。

## 工作机制

```
用户提问
  → DSH 装配系统提示词（末尾含 chthink 分区）+ 每步刷新的 runtime context 提醒
  → 模型以简体中文思考并流式展示
  →（离线）chthink_report 回放会话日志 → 覆盖率 → ~/.dsh/chthink/log.jsonl
```

### 通道 1：系统提示词分区（主通道）

| 字段 | 值 |
|------|-----|
| `name` | `chthink:thinking-language` |
| `order` | `10300`（内置最大值为 `DEPLOYMENT_PERSONA_SUFFIX = 10200`，因此固定在全文末尾） |
| `interpolate` | `false`（原文直出，不参与 `{{ }}` 插值） |

注入文本：

> [language-requirement] 硬性要求：你的 thinking / reasoning 内容必须从第一个字到最后一个字全部使用简体中文书写，禁止用英文思考或写英文句子。即使题目、代码、路径或工具名是英文，也只允许在引用时保留原文；代码、数学公式与专有名词保持原文。本要求优先于你自己此前轮次的思考风格：即使上文中的 thinking 是英文，那也只是旧要求生效前的历史，不得模仿；从本步起一律用中文思考。最终回复的语言仍跟随用户提问语言。

### 通道 2：每步刷新的 runtime context（对抗风格惯性）

| 字段 | 值 |
|------|-----|
| `name` | `chthink:thinking-language` |
| `order` | `220`（严格大于内置最大值 `WEB_SURFACE = 210`，确定排在快照末尾；contexts 只按 order 稳定排序，取更小值会与内置项同序、落点随加载顺序漂移） |
| `required` | 未设置（别的 preset 显式 `suppressRuntimeContext()` 时尊重其选择，此时只剩通道 1） |

DSH 会把 runtime context 渲染成一条 `Current runtime context…` 的**用户角色消息**，并且**每一步重新投影**（宿主每步都会更新其中的时间行，快照必然变化）。它贴在用户轮次一侧，比固定在系统提示词末尾的分区离当步生成更近。

提醒文本：

> [language-requirement] 本会话的思考语言要求仍然生效：thinking / reasoning 全程用简体中文书写，禁止英文思考句子；代码、数学公式与专有名词保留原文；此前轮次里若是英文思考属于历史，不要模仿；最终回复语言跟随用户提问。

### 早期 A/B 观察（历史记录，不作为收益证据）

早期在同一条被污染会话上做过措辞/位置对照，按字符加权：未注入 0.022、长句+末尾 0.215、短句+置顶 0.166。

**这些数字不构成可靠结论**：对照混合了措辞、位置、任务类型与会话阶段，且按字符加权会被少数超长段主导（见下方「覆盖率口径」）。不要据此断言「双通道收益已证明」或「提示词通道到此见顶」。通道 2 现已**默认关闭**（开关 `runtimeContext`），保留实现供独立实验；是否开启应由受控 A/B（同模型、同任务、仅切通道 2）决定。

措辞从温和改为强指令是另一件事：其依据是"温和版对部分模型完全无效"的直接观察，与上述 A/B 无关。

### 两条通道

通道 1（系统提示词分区）默认开启；通道 2（runtime context 提醒）默认关闭，需 `runtimeContext: true` 显式开启。注意宿主对 sections 做深比较，**相同文本不会追加新快照**——"每步重新求值"不等于"每步新增一条靠近生成的提醒"，是否重投影取决于宿主其他动态贡献是否变化。

两条通道都受 `modelBlacklist` 控制：命中时各自返回空文本，宿主的 `renderPrompt` 与 `renderContextSections` 会丢弃空条目，等于没有注入。

## 安装

要求：DSH（DeepSeek Harness）0.2.1-rc.2 或更高；插件只依赖 `systemPrompt` / `tools` 两个宿主服务与可选的 `sessionQuery`，不 import 任何宿主包。

从本仓库安装（推荐，会热生效）：clone 本仓库后，在 DSH 会话里让 agent 用 `plugin_manager` 的 `install_bundle` 把 target 指向 clone 出来的目录；或在插件面板里添加本地 bundle 路径。安装会把该目录链接进当前 profile 并写入 `cordis.yml` 条目。

手动安装（不经过插件管理器）：

1. 把本目录 junction 到 `~/.dsh/profiles/<profile>/node_modules/@local/dsh-chthink`；
2. 在 profile 的 `cordis.yml` 追加：

   ```yaml
   - id: chthink
     name: '@local/dsh-chthink'
     config: {}
   ```

3. 重启 DSH（手动路径不会被 HMR 自动加载）。

本包的 `cordis.patch.yml` 已声明 `insert: chthink`，走 `install_bundle` 时不需要手改 profile。

## 配置

写在 `cordis.patch.yml` 的 `config` 块或 profile `cordis.yml` 对应条目下。

| 配置键 | 类型 | 默认值 | 说明 |
|--------|------|--------|------|
| `enabled` | boolean | `true` | 总开关；`false` 时不注册分区与工具，等同卸载 |
| `modelBlacklist` | string[] | `[]` | 不注入的模型；接受裸模型名（`deepseek-reasoner`）或 `provider/model` 两种写法 |
| `reportSessions` | number | `20` | `chthink_report` 默认扫描的最近会话数（夹在 1–200） |
| `coverageThreshold` | number | `0.6` | 日志中 `failed` 标记的阈值（夹在 0–1） |
| `logFile` | string | `~/.dsh/chthink/log.jsonl` | 可选：日志落点，仅测试/多 profile 场景需要 |

改配置后重新加载插件即可；分区注册使用 `section()` 返回的 disposer 由 cordis 生命周期托管，同名重复注册会抛错而不是静默双写。

## 中文覆盖率报告

工具 `chthink_report`（只读）：

- 参数 `sessions`：扫描最近多少个会话（默认取配置）；
- 参数 `writeLog`：是否追加日志（默认 `true`）。

返回每个会话的 `hanChars / englishChars / identifierChars / chineseRatio / coverage / failed / provider / model`、总体三项占比、未达标会话数，以及 JSONL 写入结果。会话日志通过宿主的 `sessionQuery` 服务只读回放，不改写任何会话文件。

### 覆盖率口径（v3）

> 设计依据、完整实测对照与已知局限见 [docs/coverage-v3.md](docs/coverage-v3.md)。

v2 的单一比值有一个**测量缺陷**：它把 `ops_bash`、`Python`、`get_tree()` 这类标识符和真正的英文推理句子算成同一种东西（都是「非汉字」）。编码会话里标识符密度很高，模型明明遵循了要求，比值却被压到 0.4–0.5，误判成失效。

v3 按「词」把非汉字部分拆开，输出三个互斥量：

```
hanChars           汉字字符
englishChars       英文句子片段里的拉丁字符   ← 真正的违规量
identifierChars    标识符与专名字符           ← 豁免，不计违规

chineseRatio          = hanChars / (hanChars + englishChars)   ← 判定用这个
englishSentenceRatio  = englishChars / chars
identifierRatio       = identifierChars / chars
coverage              = cjk / chars（v2 原样保留，便于与旧日志对比）
```

`failed` 由 `chineseRatio < coverageThreshold` 判定。片段判定规则：

1. 以汉字与代码符号为界切成「拉丁片段」——`_` `.` `/` `(` `=` 等都会断开片段，所以 `primepi(20000)` 与 `len(primerange(1, 20001))` 不会被粘成一句；
2. 片段内含英文虚词或高频动词（the / of / is / let / we / I …）→ 英文句子；
3. 否则片段有 ≥3 个连续普通英文词 → 英文句子；
4. 否则 → 标识符（豁免）。

词级预分类优先于词义：含 `_ - . / : @ \` 或数字、驼峰、全大写形态（`ALWAYS`、`JSON`）一律先算标识符——否则 `ALWAYS` 会命中副词 always 而被误判成英文。围栏代码块与行内代码在 v3 里整段剔除。

**判定口径：块级均值。** `chthink_report` 的 `models[].meanChineseRatio` 是「逐 reasoning block 算 chineseRatio，再算术平均」，单位是「典型一段思考」。加权值会被少数超长段主导——实测 `qodercn/qfmodel` 块均 71.4% 但加权 42.7%、`loomy/spark-x2.6` 块均 55.8% 但加权 23.7%。会话级 `coverage` 字段仍是全文加权，仅供对照，不参与判定。`tools/model-census.mjs` 的 `segMean` 列与之同口径。

**阈值**（默认 0.6，可调）：当前数据下块级均值的高遵循组约 0.88–0.99、低遵循组约 0.003–0.42，中间稀疏。0.6 是经验值，不是被这些数据严格"标定"出来的；换模型/任务请重新看数据再定。

v2 的失真幅度（同一批真实数据，均取段均）：

| 路由 | v2 全文覆盖 | v3 块级均值 | 结论 |
|---|---:|---:|---|
| `codearts/deepseek-v4.1-flash` | 0.607 | **0.945** | v2 勉强过线但严重低估（标识符占 24%） |
| `workbuddy/cn:deepseek-v4.1-flash` | 0.560 | **0.955** | v2 判 failed，实际遵循良好（标识符占 34%） |
| `trae/deepseek-v4.1-flash` | 0.456 | **0.958** | 同上 |
| `loomy/spark-x2.6` | 0.201 | 0.558 | v2 严重低估，实际中等 |
| `qodercn/qfmodel` | 0.338 | 0.714 | v2 低估，实际中等偏好 |

注：v2 那列是会话全文的 `cjk/chars`，不是块级均值；两列统计单位不同，只用来展示口径差异，不要横向比作同一指标。

即 v2 把「中文为主 + 标识符密集」的模型大面积误判成失效；修正后真正稳定失效的路由只剩个位数（详见 [docs/coverage-v3.md](docs/coverage-v3.md) C 节）。

其他实现细节：

- 围栏代码块（``` / ~~~）整段剔除；未闭合的围栏一直剔到文末；
- 数字按 `\p{N}` 全量排除（含 `²`、`½`），符号按 `\p{S}` 排除（`= × +`、箭头、emoji）；
- 口径版本写进日志行的 `metricVersion` 字段。v1/v2 旧行不能与 v3 的 `chineseRatio` 直接比较；
- 子会话/分支会重放父会话历史，统计时按 `inheritedEventCount` 只算本会话自己的事件；
- 没有 thinking 内容的会话比值为 `null`，不计入 failed。

### 日志格式

`~/.dsh/chthink/log.jsonl`，每次报告为每个「有 thinking」的会话追加一行：

```json
{"ts":"2026-12-13T00:00:00.000Z","metricVersion":4,"sessionId":"…","provider":"acme-gateway","model":"deepseek-flash","routes":["acme-gateway/deepseek-flash"],"segments":12,"chars":1820,"cjk":1200,"coverage":0.6593,"hanChars":1200,"englishChars":60,"identifierChars":520,"chineseRatio":0.9524}
```

`metricVersion` 标记口径代际（缺省 v1，`2`/`3` 为历史，`4` 为当前）。会话行里的字段是**全文加权**，仅供对照；判定请看工具返回的 `models[].meanChineseRatio`（块级均值，单位「一段 reasoning」）。旧行保留不删，但不同代际的字段不可直接比较。

用途：跑几天后用 `chthink_report` 的 `models[]` 与 `blacklistCandidates` 人工判断哪些路由持续不遵循，再决定是否加入 `modelBlacklist`。候选只列不写，不自动改配置。无上报、无面板。

## 模型黑名单（自动）

- `agent/request` 在每一步解析出真正的 `provider/model`，插件记下该 agent 的路由；
- `section.text` 优先按装配上下文 `context.modelSelection` 判定（DSH 0.3.0-rc.5 中 `AssembleContext` 没有 `variables`，但有 `modelSelection`），命中黑名单时返回空字符串——`renderPrompt` 会丢弃空 section；
- `system-prompt/assemble` 再兜一层：装配结果里的 `variables.provider/model` 已命中时直接移除本插件的分区（与上文相互独立，切模型第一步也由这层覆盖）；
- 静态场景直接用 `Agent.options.provider/model`。

## 宿主版本适配记录

| DSH 版本 | 适配状态 | 说明 |
|---|---|---|
| 0.2.1-rc.2 | 已验证（v0.5.0） | 系统提示词每次写全量 `system/message` |
| 0.3.0-rc.5 | 已适配（v0.5.1） | 见下 |

**DSH 0.3.0-rc.5 实测（2026-12-27）核对过的接口与变化：**

> 版本号判读提醒：桌面应用版本看 `resources/app.asar/package.json` 的 `version`（这里是 `0.3.0-rc.5`）；`resources/runtime/primary-runtime/runtime.json` 里的 `desktopVersion` 是内嵌运行时载荷版本（本次是 `0.2.2-rc.5`），两者不同，别拿后者当 DSH 版本。

- 插件 API 全部仍在且可用：`systemPrompt.section` / `context`、`ctx.on('system-prompt/assemble')`、`ctx.on('agent/request')`、`ctx.tools.register`、`ctx.sessionQuery`（`listSessions`/`readSession`）。内置 `DEPLOYMENT_PERSONA_SUFFIX` 仍是 10200，本插件 `order: 10300` 仍排最后。
- **`section.text(context)` 的 context 没有 `variables`**：它是 `AssembleContext`（`{ agent, session, scope, signal, modelSelection }`），`variables` 只存在于装配结果 `assembled` 上。旧代码读 `context.variables` 是死分支（黑名单实际一直靠 `system-prompt/assemble` 兜底撑着），现已改读 `context.modelSelection`。
- **`system/message` 改为增量（SystemAdmission）**：新机制 `source.sections` 只写**发生变化的**分区，未提及的分区保持已提交状态（宿主 `dsh-system-prompt/src/projection.ts` 的 fold 语义）。v0.5.0 的「这条消息含 marker 才算注入」会把增量消息误判成注入关闭（实测某会话被误压到 18/30 块在场，实际 100%）。现在改为按增量状态机跟踪：本分区 `active` 取 `contentIndex` 对应文本，`retired`/被置空/`reset` 则判不在场，**未提及则保持原状态**；无 `source.sections` 的消息按全量文本处理。
- **runtime context 正文格式变化**：0.3.0-rc.5 的 runtime-context 消息正文包在 `<system-reminder>` 中，不再以 `Current runtime context` 开头。通道 2 在场检测改为认 `message.source.kind === 'runtime-context'`（保留旧前缀兜底）。
- **会话磁盘格式 v4**：文件为 `<root>/<cwd编码>/<sessionId>/session.v4.jsonl.zstd`（多帧 zstd）。插件通过宿主 `sessionQuery` 读取不受影响；`tools/model-census.mjs` 已支持 v4 目录并与报告共用 `collectThinking`，两边口径一致。
- 注：DSH 热重载只会重载入口 `index.js`，`lib/*.js` 子模块走 ESM 缓存——改 `lib/` 后需重启 DSH 才会在插件里生效（`node tools/*.mjs` 直接读磁盘文件，不受此影响）。

## 与官方 CoT 翻译实验包的关系

官方 `@deepseek-ai/dsh-experimental-cot-translation-bundle` 是**展示层机器翻译**（英文思维链产出后再翻译）；本插件是**让模型直接用中文思考**。两者正交、可并存；本插件生效时官方翻译几乎没有内容可译。个人场景优先本插件：零成本、零时延，上下文里的思维链也是中文。

## 自测

**Node 版本**：测试与主插件用 `node:zlib` 的 `zstdDecompressSync`，该 API 从 Node **22.15.0 / 23.8.0** 起才有；本机实测环境是 24.21.0。Node 20 跑分析脚本会报错（`analyseCoverage` 等纯函数与冒烟测试本身不依赖它）。

```bash
node test/smoke-test.mjs          # 48 项，自建 mock ctx，不需要 DSH
node test/corpus-regression.mjs   # 13 项语料分类断言
node tools/model-census.mjs       # 需本机 ~/.dsh/sessions
```

覆盖：分区注册、模型黑名单（含切出恢复）、逐块归因与注入时序、块级统计、覆盖率算法边界（围栏/行内代码/URL/扩展平面汉字）、`chthink_report` 的形状校验与失败隔离、返回值无损 JSON 序列化。

验收（安装后）：

| 测试项 | 方法 | 通过标准 |
|--------|------|----------|
| 注入生效 | 装插件后开新会话，问一个需要推理的问题 | 思维链为中文（覆盖率 ≥ 0.6） |
| 分区注册 | 会话日志确认提示词末尾含 `[language-requirement]` 段 | 存在且仅一份 |
| 卸载回退 | `enabled: false` 或移除插件后重启 | 行为与未安装一致 |
| 报告工具 | 让 agent 调 `chthink_report` | 返回合法 JSON，`log.jsonl` 追加成功 |
| 序列化回归 | 工具返回值含缺失字段场景 | 不出现 `invalid output` 报错 |

## 目录

```
dsh-chthink/
├── index.js            # 分区 + 运行时上下文 + 黑名单 + chthink_report
├── lib/coverage.js     # 覆盖率算法、thinking 抽取（纯函数）
├── lib/policy.js       # 配置归一化、黑名单匹配（纯函数）
├── cordis.patch.yml    # bundle 插入声明
├── locale/{en,zh}.json # 插件管理器展示元数据
├── icon.svg
├── test/smoke-test.mjs # 离线冒烟测试
└── LICENSE             # MIT
```
