/**
 * dsh-chthink（DSH Chinese Thinking）—— DSH Host 插件
 *
 * 唯一主通道：向 systemPrompt 服务注册一个固定排在全文末尾的分区，让模型在
 * thinking 阶段用简体中文推理。不做翻译兜底、不拦截流、不改最终回答。
 *
 * 检测通道：只读工具 `chthink_report` 通过 sessionQuery 回放最近若干会话的
 * reasoning 内容，统计中文覆盖率并追加到 ~/.dsh/chthink/log.jsonl。
 * 覆盖率只用于日志里的 failed 标记与人工调参，不触发任何运行时动作。
 *
 * 模型黑名单（本版已实做）：`agent/request` 拿到当步解析后的 provider/model，
 * 同时 `section.text` 与 `system-prompt/assemble` 都会按黑名单判断；命中时返回
 * 空文本——renderPrompt 会丢弃空 section，系统提示词里不会留下痕迹。
 * 装配发生在请求解析之前，所以「刚切换到被拉黑模型」的第一步可能仍注入一次，
 * 第二步起稳定跳过；这是事件顺序决定的，不影响正常使用。
 *
 * 硬约束（DSH 工具注册的实测要求）：
 *   - 工具返回值必须无损 JSON 可序列化：一律显式构造成 string/number/boolean/null/数组/纯对象，
 *     不把服务对象、ctx、undefined 放进返回值。
 *   - 不 import 任何宿主包；只用 node: 内置模块与本地相对路径。
 *   - 会话读取只读：不改写、不删除、不创建任何会话文件。
 */

import { appendFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

import { analyseCoverage, collectThinking, COVERAGE_METRIC_VERSION } from './lib/coverage.js'
import {
  DEFAULT_REPORT_SESSIONS,
  MAX_REPORT_SESSIONS,
  matchesBlacklist,
  normalizeConfig,
} from './lib/policy.js'

export const name = 'chthink'

/** systemPrompt 是主通道，tools 用于注册只读报告工具。 */
export const inject = ['systemPrompt', 'tools']

const SECTION_NAME = 'chthink:thinking-language'

/** 大于内置最大值 DEPLOYMENT_PERSONA_SUFFIX = 10200，固定在系统提示词末尾。 */
const SECTION_ORDER = 10300

/**
 * 与分区同名：两处贡献在各自序列里都排最后（同名便于一起被 scoped shadow）。
 *
 * 为什么取 220 而不是置顶：宿主对 contexts 只按 order 做**稳定排序**（不像
 * sections 有名字典序破平），取 100 会与内置 WORKING_DIRECTORY 同序、落点随
 * 插件加载顺序漂移。220 严格大于内置最大值 WEB_SURFACE = 210，确定排在快照
 * 末尾——也最靠近当步生成。A/B 实测里「末尾」的变体 A（0.215）也不低于
 * 「置顶」的变体 B（0.166）。
 */
const CONTEXT_NAME = 'chthink:thinking-language'
const CONTEXT_ORDER = 220

/**
 * 措辞要点：
 *   - 明确「思考语言」与「回答语言」是两件事，英文提问不能被中文回答；
 *   - 声明代码、公式、专有名词豁免，保护回答正确性；
 *   - 用「硬性要求 / 从第一个字到最后一个字 / 禁止用英文思考」这类强措辞；
 *   - **反风格惯性条款**（2026-10-23 补）：模型会模仿自己前文的语言。一条
 *     会话里只要攒下几段英文 reasoning，后续轮次就跟着写英文，哪怕规则没变。
 *     实测：同一 qfmodel 在全新会话里 100% 中文，在已污染的长会话里 0–1% 中文。
 *     所以必须显式声明「此前轮次的英文思考不作数，从现在起改用中文」。
 */
const INJECT_TEXT =
  '[language-requirement] 硬性要求：你的 thinking / reasoning 内容必须从第一个字到最后一个字全部使用简体中文书写，' +
  '禁止用英文思考或写英文句子。即使题目、代码、路径或工具名是英文，也只允许在引用时保留原文；' +
  '代码、数学公式与专有名词保持原文。' +
  '本要求优先于你自己此前轮次的思考风格：即使上文中的 thinking 是英文，那也只是旧要求生效前的历史，' +
  '不得模仿；从本步起一律用中文思考。最终回复的语言仍跟随用户提问语言。'

/**
 * 运行时上下文提醒（通道 2）。
 *
 * 设计意图：runtime context 快照贴在用户轮次一侧，理论上离当步生成更近。
 *
 * 但要注意两点（审查后修正）：
 *   1. 宿主对 sections 做深比较，**相同贡献不会追加新快照**。本提醒文本固定不变，
 *      因此「每步重新求值」不等于「每步新增一条靠近生成的提醒」；是否重投影
 *      取决于宿主其他动态贡献是否变化。这不是插件能保证的行为。
 *   2. 尚无可靠受控实验隔离本通道的边际收益：历史对照混合了措辞、位置、
 *      任务类型与会话阶段，不能据此断言「收益已证明」或「通道到此见顶」。
 *
 * 因此默认关闭（见 lib/policy.js 的 DEFAULT_RUNTIME_CONTEXT），保留实现与开关供实验。
 */
const CONTEXT_TEXT =
  '[language-requirement] 本会话的思考语言要求仍然生效：thinking / reasoning 全程用简体中文书写，' +
  '禁止英文思考句子；代码、数学公式与专有名词保留原文；此前轮次里若是英文思考属于历史，不要模仿；' +
  '最终回复语言跟随用户提问。'

const DEFAULT_LOG_FILE = path.join(homedir(), '.dsh', 'chthink', 'log.jsonl')
const TOOL_NAME = 'chthink_report'

/**
 * 注入在场探针。两条通道的文本都以它开头；runtime context 快照落在
 * user/message 侧，所以只扫 system/message 就等价于「主通道装配过」。
 */
/**
 * 判定某条路由「遵循/不遵循」所需的最少 reasoning 块数。
 * 低于它只报 inconclusive，不进拉黑候选——凭 1–2 块拉黑一个模型是误判。
 */
const MIN_ROUTE_SAMPLES = 3

/** 单条错误原因进返回值前截断，避免把栈或超长路径塞进上下文。 */
function errorMessage(error, max = 200) {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function round4(value) {
  return Math.round(value * 10000) / 10000
}

/**
 * 稳定 JSONL 追加：每行一条独立对象。
 * @param {readonly Record<string, unknown>[]} lines
 * @param {string} filePath
 * @returns {Promise<number>} 实际写入行数
 */
async function appendJsonLines(lines, filePath) {
  if (lines.length === 0) return 0
  await mkdir(path.dirname(filePath), { recursive: true })
  await appendFile(filePath, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8')
  return lines.length
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [rawConfig]
 */
export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  if (!config.enabled) return

  const blacklist = config.modelBlacklist
  const logFile = config.logFile || DEFAULT_LOG_FILE
  const threshold = config.coverageThreshold

  /**
   * agent → 当步解析后的路由。WeakMap 不持有 agent 生命周期；
   * 没有缓存时退回 Agent.options（静态默认模型）。
   */
  const routeCache = new WeakMap()

  function resolveRoute(agent) {
    if (!agent || typeof agent !== 'object') return null
    const cached = routeCache.get(agent)
    if (cached) return cached
    const options = agent.options
    if (!options || typeof options !== 'object') return null
    const model = typeof options.model === 'string' ? options.model : ''
    if (!model) return null
    return { provider: typeof options.provider === 'string' ? options.provider : '', model }
  }

  // 请求解析的最终配置就是这一步真正使用的模型；记下来供后续装配参考。
  ctx.on('agent/request', async (payload, next) => {
    const resolved = await next()
    const agent = payload && typeof payload === 'object' ? payload.agent : undefined
    if (agent && resolved && typeof resolved.model === 'string' && resolved.model) {
      routeCache.set(agent, {
        provider: typeof resolved.provider === 'string' ? resolved.provider : '',
        model: resolved.model,
      })
    }
    return resolved
  })

  // 兜底：装配阶段已经带上了 provider/model 变量（由模型选择提供）时，
  // 直接按本次真实模型剔除本插件的分区，覆盖「切换模型后的第一步」。
  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const assembled = await next()
    if (!assembled || typeof assembled !== 'object') return assembled
    const variables = assembled.variables && typeof assembled.variables === 'object' ? assembled.variables : {}
    const model = typeof variables.model === 'string' ? variables.model : ''
    if (!model) return assembled

    const route = {
      provider: typeof variables.provider === 'string' ? variables.provider : '',
      model,
    }
    const agent = context && typeof context === 'object' ? (context.agent ?? context.scope) : undefined
    if (agent && typeof agent === 'object') routeCache.set(agent, route)
    if (!matchesBlacklist(route, blacklist)) return assembled

    const ours = (item) => item && item.name !== SECTION_NAME && item.name !== CONTEXT_NAME
    return {
      ...assembled,
      sections: (Array.isArray(assembled.sections) ? assembled.sections : []).filter(ours),
      contexts: (Array.isArray(assembled.contexts) ? assembled.contexts : []).filter(ours),
    }
  })

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: SECTION_ORDER,
    // 空字符串会被 renderPrompt 过滤掉，黑名单命中时等于「没有这个分区」。
    //
    // 路由判定优先级：context.modelSelection（agent-loop 装配时传的当前模型选择）
    // > context.variables（防御性兼容，实际 AssembleContext 不带它）
    // > routeCache / Agent.options（经 context.agent 解析）。
    // 注意不能用「只看旧缓存」：从黑名单模型切回正常模型时缓存还是旧值，会漏一个请求。
    text: (context) => {
      const ctxObj = context && typeof context === 'object' ? context : {}
      const sel = ctxObj.modelSelection
      const vars = ctxObj.variables && typeof ctxObj.variables === 'object' ? ctxObj.variables : {}
      let route = null
      if (sel && typeof sel === 'object' && typeof sel.model === 'string' && sel.model) {
        route = { provider: typeof sel.provider === 'string' ? sel.provider : '', model: sel.model }
      } else if (typeof vars.model === 'string' && vars.model) {
        route = { provider: typeof vars.provider === 'string' ? vars.provider : '', model: vars.model }
      } else {
        route = resolveRoute(ctxObj.agent ?? ctxObj.scope)
      }
      return matchesBlacklist(route, blacklist) ? '' : INJECT_TEXT
    },
    interpolate: false,
  })

  // 每步刷新的运行时上下文：快照贴在用户轮次一侧，比系统提示词末尾离当步更近，
  // 用来对抗「模仿自己上文英文思考」的风格惯性。renderContextSections 会丢弃
  // 空文本，所以黑名单命中时同样干净。
  //
  // 不设 required：别的 preset 若显式 suppress 运行时上下文，那是用户的选择，
  // 这里不强行挤进去；此时主通道（系统提示词分区）仍然生效。
  //
  // runtimeContext 可开启本通道（配置项，默认关）。关掉后只剩主通道，
  // 用于宿主不再每步重投影、或想省 129 字符/步的场景。
  if (config.runtimeContext) {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: CONTEXT_ORDER,
      text: (context) => {
        const ctxObj = context && typeof context === 'object' ? context : {}
        const sel = ctxObj.modelSelection
        const vars = ctxObj.variables && typeof ctxObj.variables === 'object' ? ctxObj.variables : {}
        let route = null
        if (sel && typeof sel === 'object' && typeof sel.model === 'string' && sel.model) {
          route = { provider: typeof sel.provider === 'string' ? sel.provider : '', model: sel.model }
        } else if (typeof vars.model === 'string' && vars.model) {
          route = { provider: typeof vars.provider === 'string' ? vars.provider : '', model: vars.model }
        } else {
          route = resolveRoute(ctxObj.agent ?? ctxObj.scope)
        }
        return matchesBlacklist(route, blacklist) ? '' : CONTEXT_TEXT
      },
      interpolate: false,
    })
  }

  // 可选的会话读取通道：服务缺席时插件照常注入，只是报告工具如实报错。
  let sessionQuery
  ctx.inject(['sessionQuery'], (scoped) => {
    sessionQuery = scoped.sessionQuery
    return () => {
      sessionQuery = undefined
    }
  })

  ctx.tools.register({
    name: TOOL_NAME,
    description:
      '只读统计最近若干会话里 thinking（reasoning）内容的中文覆盖率，并把每个会话的结果追加到本地日志；' +
      '用于确认中文思考注入是否生效、哪些模型持续失效。不改写任何会话，也不产生模型调用。',
    parameters: {
      type: 'object',
      properties: {
        sessions: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_REPORT_SESSIONS,
          description: `扫描最近多少个会话（按最近活跃排序）；默认取配置 reportSessions，未配置时 ${DEFAULT_REPORT_SESSIONS}。`,
        },
        writeLog: {
          type: 'boolean',
          description: '是否把结果追加到 ~/.dsh/chthink/log.jsonl；默认 true，只想看结果时可传 false。',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [
        { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) },
      ],
    },
    async execute(args) {
      const input = args && typeof args === 'object' ? args : {}
      const requested = Number.isFinite(input.sessions) ? input.sessions : config.reportSessions
      const limit = Math.max(1, Math.min(MAX_REPORT_SESSIONS, Math.trunc(requested)))
      const writeLog = input.writeLog !== false

      const query = sessionQuery
      if (!query || typeof query.listSessions !== 'function' || typeof query.readSession !== 'function') {
        return {
          ok: false,
          result: '会话读取服务 sessionQuery 不可用，无法统计覆盖率。',
          threshold,
          logFile: writeLog ? logFile : null,
        }
      }

      let records
      try {
        records = await query.listSessions()
      } catch (error) {
        return {
          ok: false,
          result: `列出会话失败：${errorMessage(error)}`,
          threshold,
          logFile: writeLog ? logFile : null,
        }
      }

      // 最小形状校验：宿主 API 返回结构若变化，明确报错，别静默当「0 个会话 / 无 thinking」。
      if (!Array.isArray(records)) {
        return {
          ok: false,
          result: `sessionQuery.listSessions 返回了非数组（${typeof records}），无法统计；宿主 API 形状可能已变化。`,
          threshold,
          logFile: writeLog ? logFile : null,
        }
      }

      const list = records.slice(0, limit)
      const sessions = []
      const unreadableDetails = []
      // 按路由聚合（块级）：每条的 blocks 只收自己那几个 reasoning 块
      const byRoute = new Map()
      // 全部块的 chineseRatio，用于「典型一段思考」的总体均值
      const blockRatios = []
      let totalBlocks = 0
      let totalChars = 0
      let totalCjk = 0
      let totalHan = 0
      let totalEnglish = 0
      let totalIdentifier = 0

      for (const record of list) {
        const header = record && typeof record === 'object' && record.header && typeof record.header === 'object' ? record.header : {}
        const sessionId = typeof header.id === 'string' ? header.id : ''
        if (!sessionId) continue

        let snapshot
        try {
          snapshot = await query.readSession(sessionId)
        } catch (error) {
          unreadableDetails.push({ sessionId, reason: errorMessage(error) })
          continue
        }

        // 快照形状校验：缺 events 不能当「无 thinking」，那会掩盖 API 变化。
        if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.events)) {
          unreadableDetails.push({
            sessionId,
            reason: 'readSession 返回缺少 events 数组（宿主 API 形状可能已变化）',
          })
          continue
        }

        // 子会话/分支会重放父会话历史；只统计本会话自己的事件。
        const inheritedRaw = Number(snapshot.inheritedEventCount)
        const inherited = Number.isFinite(inheritedRaw) && inheritedRaw > 0 ? Math.trunc(inheritedRaw) : 0
        const events = snapshot.events
        const ownEvents = inherited > 0 ? events.slice(inherited) : events

        const thinking = collectThinking(ownEvents)

        // 逐 block 分类：每个 reasoning 块单独算比例，再按各自路由聚合。
        // 不合并全文——合并会改变分类本身（三块各只有一个英文词，拼起来会触发三连词），
        // 也会让块级均值与全文比值不一致。
        const blocks = []
        for (const block of thinking.blocks) {
          if (!block.model) continue
          const stats = analyseCoverage(block.text)
          if (stats.chars < 10) continue
          blocks.push({
            provider: block.provider || '(unknown)',
            model: block.model,
            sectionInjected: block.sectionInjected,
            contextInjected: block.contextInjected,
            stats,
          })
        }

        if (blocks.length === 0) continue

        // 会话级汇总：仍给一个「全文比例」供参考，但明确它不等于块级判定。
        const mergedText = thinking.blocks.map((b) => b.text).join('\n\n')
        const merged = analyseCoverage(mergedText)

        const firstBlock = blocks[0]
        sessions.push({
          sessionId,
          cwd: typeof header.cwd === 'string' ? header.cwd : null,
          // 会话可能有多个模型；这里给首个 reasoning 块的路由，多路由见 blocksByRoute
          provider: firstBlock.provider,
          model: firstBlock.model,
          routes: [...new Set(blocks.map((b) => `${b.provider}/${b.model}`))],
          segments: blocks.length,
          // 会话内部按字符加权（供参考），判定请用 models[].meanChineseRatio（块级均值）
          chars: merged.chars,
          cjk: merged.cjk,
          coverage: merged.coverage,
          hanChars: merged.hanChars,
          englishChars: merged.englishChars,
          identifierChars: merged.identifierChars,
          chineseRatio: merged.chineseRatio,
          lastAt: thinking.lastAt > 0 ? new Date(thinking.lastAt).toISOString() : null,
        })

        totalChars += merged.chars
        totalCjk += merged.cjk
        totalHan += merged.hanChars
        totalEnglish += merged.englishChars
        totalIdentifier += merged.identifierChars
        totalBlocks += blocks.length
        blockRatios.push(...blocks.map((b) => b.stats.chineseRatio).filter((v) => v !== null))

        // 按路由聚合（块级）：每条路由只收自己那几个 block。
        for (const block of blocks) {
          const route = `${block.provider}/${block.model}`
          const group = byRoute.get(route) ?? {
            route,
            provider: block.provider,
            model: block.model,
            blocks: 0,
            injectedBlocks: 0,
            allRatios: [],
            injectedRatios: [],
            sessions: new Set(),
          }
          group.blocks += 1
          group.sessions.add(sessionId)
          if (block.stats.chineseRatio !== null) group.allRatios.push(block.stats.chineseRatio)
          // 两条通道任一在场即算「注入在场」，与插件实际注入条件一致
          const injectedNow = block.sectionInjected || block.contextInjected
          if (injectedNow) {
            group.injectedBlocks += 1
            if (block.stats.chineseRatio !== null) group.injectedRatios.push(block.stats.chineseRatio)
          }
          byRoute.set(route, group)
        }
      }

      const withThinking = sessions.filter((entry) => entry.segments > 0)
      const overallCoverage = totalChars === 0 ? null : round4(totalCjk / totalChars)
      const judgedChars = totalHan + totalEnglish
      const overallChineseRatio = judgedChars === 0 ? null : round4(totalHan / judgedChars)
      const overallEnglishSentenceRatio = totalChars === 0 ? null : round4(totalEnglish / totalChars)
      const overallIdentifierRatio = totalChars === 0 ? null : round4(totalIdentifier / totalChars)
      const overallBlockMean = blockRatios.length === 0 ? null : round4(blockRatios.reduce((a, b) => a + b, 0) / blockRatios.length)

      const meanOf = (values) =>
        values.length === 0 ? null : round4(values.reduce((a, b) => a + b, 0) / values.length)

      // 判定单位 = 「典型一段思考」：块级比例取算术均值。
      // 不用全文加权（会被少数超长英文段主导），也不用会话均值（会话内仍含加权）。
      const models = []
      for (const group of byRoute.values()) {
        const hasInjected = group.injectedRatios.length > 0
        // 只在「注入确实在场」的块上判定；没有这类块时结论必须是 unknown，
        // 不能拿从未注入的样本说模型不遵循。
        const judged = hasInjected ? group.injectedRatios : []
        const mean = meanOf(judged)
        const lowSample = judged.length < MIN_ROUTE_SAMPLES
        models.push({
          route: group.route,
          sessions: group.sessions.size,
          blocks: group.blocks,
          injectedBlocks: group.injectedBlocks,
          // 块级均值；单位是「一段 reasoning」
          meanChineseRatio: mean,
          // 全部块（含未注入）的均值，仅作对照
          meanAllBlocks: meanOf(group.allRatios),
          conclusive: hasInjected && !lowSample,
          // null = 无法判定（没有注入在场样本，或样本不足）
          follows: mean === null ? null : mean >= threshold,
        })
      }
      models.sort((a, b) => {
        if (a.meanChineseRatio === null) return 1
        if (b.meanChineseRatio === null) return -1
        return a.meanChineseRatio - b.meanChineseRatio
      })

      // 拉黑候选：注入在场、样本充足、块级均值仍低于阈值。
      // 只列出来供人工确认，不自动改配置——模型 id 会改名，自动写入会静默失效。
      const blacklistCandidates = models
        .filter((m) => m.conclusive && m.follows === false)
        .map((m) => m.route)

      // 配置里的黑名单规则本次是否出现过（只报「未见」，不断言失效）。
      const seenRoutes = new Set(models.map((m) => m.route))
      const blacklistSeen = blacklist.map((rule) => ({
        rule,
        seenInSample: [...seenRoutes].some((r) => r === rule || r.endsWith(`/${rule}`)),
      }))

      let logWritten = 0
      let logError = null
      if (writeLog) {
        const ts = new Date().toISOString()
        const lines = withThinking.map((entry) => ({
          ts,
          metricVersion: COVERAGE_METRIC_VERSION,
          sessionId: entry.sessionId,
          provider: entry.provider,
          model: entry.model,
          routes: entry.routes,
          segments: entry.segments,
          // 会话内部全文加权（供对照），判定请看 tools/model-census 的块级均值
          chars: entry.chars,
          cjk: entry.cjk,
          coverage: entry.coverage,
          hanChars: entry.hanChars,
          englishChars: entry.englishChars,
          identifierChars: entry.identifierChars,
          chineseRatio: entry.chineseRatio,
        }))
        try {
          logWritten = await appendJsonLines(lines, logFile)
        } catch (error) {
          logError = errorMessage(error)
        }
      }

      const parts = [
        `扫描 ${list.length} 个会话：${withThinking.length} 个有 thinking 内容，共 ${totalBlocks} 段 reasoning`,
        `块级均值 ${overallBlockMean === null ? 'n/a' : overallBlockMean.toFixed(4)}（判定单位，阈值 ${threshold}）`,
        `全文加权 ${overallChineseRatio === null ? 'n/a' : overallChineseRatio.toFixed(4)}（仅对照），标识符 ${overallIdentifierRatio === null ? 'n/a' : overallIdentifierRatio.toFixed(4)}`,
        `${models.length} 条路由：${models.filter((m) => m.conclusive && m.follows === true).length} 遵循 / ${models.filter((m) => m.conclusive && m.follows === false).length} 不遵循 / ${models.filter((m) => !m.conclusive).length} 无法判定`,
      ]
      if (blacklistCandidates.length > 0) {
        parts.push(`拉黑候选 ${blacklistCandidates.length} 条：${blacklistCandidates.join(', ')}`)
      }
      if (unreadableDetails.length > 0) parts.push(`${unreadableDetails.length} 个读不出`)
      if (writeLog) {
        parts.push(logError ? `日志写入失败：${logError}` : `已追加 ${logWritten} 行到 ${logFile}`)
      }

      return {
        ok: true,
        result: parts.join('；') + '。',
        threshold,
        metricVersion: COVERAGE_METRIC_VERSION,
        reportSessions: limit,
        logFile: writeLog ? logFile : null,
        logWritten,
        logError,
        scannedSessions: list.length,
        sessionsWithThinking: withThinking.length,
        sessionsWithoutThinking: sessions.length - withThinking.length,
        unreadable: unreadableDetails.length,
        unreadableDetails,
        totalChars,
        totalCjk,
        totalHan,
        totalEnglish,
        totalIdentifier,
        overallCoverage,
        overallChineseRatio,
        overallEnglishSentenceRatio,
        overallIdentifierRatio,
        // 判定单位：典型一段思考（块级均值），判遵循度看这个
        totalBlocks,
        overallBlockMean,
        judgmentUnit: 'reasoning-block-mean',
        routeCount: models.length,
        models,
        blacklistCandidates,
        blacklistSeen,
        minRouteSamples: MIN_ROUTE_SAMPLES,
        sessions,
        injection: {
          sectionName: SECTION_NAME,
          order: SECTION_ORDER,
          contextName: CONTEXT_NAME,
          contextOrder: CONTEXT_ORDER,
          text: INJECT_TEXT,
          contextText: CONTEXT_TEXT,
          modelBlacklist: blacklist,
        },
      }
    },
  })
}
