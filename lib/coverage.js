/**
 * 覆盖率算法（纯函数，无 IO）。
 *
 * ## v2（保留，向后兼容）
 *
 *   coverage = count(汉字) / count(自然语言字符)
 *   自然语言字符 = 全部字符 − 代码块 − 数字 − 标点 − 空白 − 符号
 *
 * ## v3 新增：把「英文句子」和「被豁免的标识符」拆开
 *
 * v2 有一个测量缺陷：它把 `ops_bash`、`Python`、`sympy`、`get_tree()` 这类
 * 标识符和真正的英文推理句子算成同一种东西（都是「非汉字」）。编码类会话里
 * 标识符密度很高，于是模型明明遵循了要求，coverage 却只有 0.4–0.5，被误判成
 * 失效。实测对照：同一模型同一任务，受控新会话的 26% 非汉字几乎全是标识符。
 *
 * v3 按「词」分类，输出三个互斥量：
 *
 *   hanChars          汉字字符
 *   englishChars      英文句子片段里的拉丁字符（真正的违规量）
 *   identifierChars   标识符与专名字符（豁免，不算违规）
 *
 *   chineseRatio        = hanChars / (hanChars + englishChars)   ← 判定用这个
 *   englishSentenceRatio = englishChars / chars
 *   identifierRatio      = identifierChars / chars
 *
 * `coverage` 仍按 v2 计算，字段含义不变，便于与旧日志对比；`failed` 在 v3
 * 改由 `chineseRatio` 判定。日志行的 `metricVersion` 升到 3。
 *
 * ## 片段判定规则（写死在这里，不散落）
 *
 * 以汉字与非拉丁字符为界，把文本切成「拉丁片段」，逐片段判定：
 *   1. 片段含 FUNCTION_WORDS 里的词（虚词、高频动词、句首感叹词）→ 英文句子；
 *   2. 否则片段有 ≥3 个连续纯字母词（长度 ≥2）→ 英文句子；
 *   3. 否则 → 标识符/专名（豁免）。
 * 词级预分类：含 `_` `-` `.` `/` `\` `:` `@` 或数字、全大写短词、驼峰混合大小写
 * 一律先算标识符，不参与规则 1 的匹配（所以 `run_in_background` 不会因 `run` 命中）。
 *
 * 行内代码（`...`）在 v3 里整段剔除，不计入任何分子分母；v2 的 chars 口径不变。
 */

export const COVERAGE_METRIC_VERSION = 4

/** 注入标记：两条通道的文本都以它开头，用来判断某条 reasoning 生成时注入是否在场。 */
export const INJECT_MARKER = '[language-requirement]'

/** 主通道分区名（须与 index.js 的 SECTION_NAME 一致），用于在 source.sections 里定位本插件。 */
export const SECTION_NAME = 'chthink:thinking-language'

const HAN = /\p{Script=Han}/u
const NUMBER = /\p{N}/u
const PUNCTUATION = /\p{P}/u
const SYMBOL = /\p{S}/u
const WHITESPACE = /\s/u
const LATIN = /\p{L}/u

/**
 * 围栏代码块：开标记可带语言名；闭标记须单独成行，且同类、长度 >= 开标记
 * （Markdown 允许四反引号开、三反引号内容、四反引号闭；用 \1 精确等长会漏闭）。
 * 未闭合则一直剔到文末。
 */
const FENCED_CODE = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*$|(?![\s\S]))/gm
/** 行内代码：按相同长度的反引号游程配对，内部可含较短游程与边缘空格，不跨行。 */
const INLINE_CODE = /(`+)(?!`)([\s\S]*?[^`]|)\1(?!`)/g

/**
 * 英文行文信号词。刻意只收「中文思考里不会单独出现、但在英文句子里高频」的词，
 * 宁可漏判成标识符（保守，不会冤枉模型）也不把工具名误判成英文句子。
 * 全部小写；匹配时对词做小写化。
 */
const FUNCTION_WORDS = new Set(
  (
    // 限定词 / 指示词 / 数量
    'a an the this that these those there here such every each other one two three four five ' +
    'first second third next last same different all any both few many much more most some no none ' +
    // 代词
    'i you he she it we they me him her us them my your his its our their mine yours hers ours theirs ' +
    'myself yourself himself herself itself ourselves themselves somebody anyone nothing something anything ' +
    // be / have / do
    'is are was were be been being am do does did doing have has had having ' +
    // 助动词
    'can could will would shall should may might must need neednt ' +
    // 介词 / 连词
    'of in on at to for with from by as into onto over under about above below between during since ' +
    'and or but nor so yet because while if then than though although however therefore thus hence ' +
    'within without against toward towards per via plus minus ' +
    // 高频动词
    'let make makes made making take takes took taking give gives gave giving get gets got getting ' +
    'know knew known think thinks thought want wants wanted needing needs use uses used using ' +
    'see sees saw seen seem seems seemed find finds found try tries tried keeping keeps kept ' +
    'start starts started stop stops stopped check checks checked run runs ran write writes wrote ' +
    'read reads send sends sent call calls called add adds added remove removes removed ' +
    'move moves moved build builds built test tests tested fix fixes fixed work works works ' +
    'go goes went go come comes came come look looks looked look tell tells told ask asks asked ' +
    'put puts set sets sit say says said see mean means meant allow allows allowed ' +
    // 副词 / 句首感叹词
    'just very also again now here wait hmm ok okay actually finally maybe probably instead ' +
    'rather otherwise simply still already yet never always often rarely quickly slowly ' +
    'directly basically certainly obviously unfortunately importantly note ' +
    // 疑问词
    'what when where who whom whose which why how'
  )
    .split(/\s+/)
    .filter(Boolean),
)

/** 含这些字符即视为标识符形态，不做词义匹配。 */
const IDENTIFIER_MARK = /[_\-./\\:@#]/
/** 驼峰或内部大写（opsBash / getTree / JSONParse）。 */
const CAMEL = /[a-z][A-Z]|[A-Z]{2,}[a-z]/

function round4(value) {
  return Math.round(value * 10000) / 10000
}

/**
 * 词级形态分类。
 * @returns {'identifier' | 'function' | 'plain'}
 */
function classifyWord(word) {
  if (IDENTIFIER_MARK.test(word)) return 'identifier'
  if (/\d/.test(word)) return 'identifier'
  if (CAMEL.test(word)) return 'identifier'
  // 全大写形态（ALWAYS / NULL / JSON / TRUE）一律算标识符，且**优先于词义**：
  // 否则 `ALWAYS` 会命中副词 always 而被当成英文句子。不限长度，只要求 ≥2 字母，
  // 好让英文句里的 `I` 仍走词义判定。
  if (word.length >= 2 && word === word.toUpperCase() && /[A-Z]/.test(word)) return 'identifier'
  if (FUNCTION_WORDS.has(word.toLowerCase())) return 'function'
  return 'plain'
}

/**
 * 词间允许的分隔符：这些字符说明两个拉丁词仍在同一句行文里。
 * 刻意**不含** `.` `/` `\` `=` `+` `-` `*` `<` `>` `|` `&` `$` 等代码符号——
 * 否则 `sympy primepi(20000) 与 len(primerange(1, 20001))` 这类连续函数调用
 * 会被粘成一段并误判成英文句子。
 */
const PROSE_GAP = /[ \t\r\n,;:!?"'()[\]{}]/u

/**
 * 把文本切成拉丁片段，并统计汉字字符。
 *
 * 逐字符状态机（不用「词 + 贪婪 gap」的写法，因为 gap 会把汉字一起吞掉，
 * 导致汉字漏计、跨汉字的词被粘进同一段）：
 *   - 汉字 → 计数并结束当前片段；
 *   - 拉丁词 → 形态分类后入段；
 *   - PROSE_GAP 字符 → 片段延续；
 *   - 其他字符（代码符号、全角标点等）→ 结束片段。
 */
function splitSegments(body) {
  const segments = []
  let hanChars = 0
  let current = null
  let plainRun = 0

  const close = () => {
    if (current && current.tokens.length > 0) segments.push(current)
    current = null
    plainRun = 0
  }
  const open = () => {
    if (!current) current = { tokens: [], englishByRun: false }
    return current
  }

  // 扩展平面汉字（如 𠀀）是 2 个 UTF-16 单元，必须按匹配串长度推进，否则重复计数。
  const wordRe = /[_A-Za-z][A-Za-z0-9_']*/y
  // 一个「标识符词」把紧邻其后的 : / . - 及后续词一起吞掉：node:test、Array.from、
  // http://x/y 整体算标识符，不拆成 node/test、Array/from 再让虚词命中。
  const compoundRe = /[_A-Za-z][A-Za-z0-9_]*(?:[.:/-][A-Za-z0-9_]+)+/y
  // 必须带 u：\p{Script=Han} 在无 u 标志时退化成字面量，汉字永远匹配不上
  const hanRe = /\p{Script=Han}/yu

  let pos = 0
  while (pos < body.length) {
    hanRe.lastIndex = pos
    const han = hanRe.exec(body)
    if (han) {
      hanChars += 1
      close()
      pos += han[0].length
      continue
    }

    // 优先匹配复合标识符（含分隔符），整体算 identifier
    compoundRe.lastIndex = pos
    const compound = compoundRe.exec(body)
    if (compound && compound.index === pos) {
      const segment = open()
      segment.tokens.push({ word: compound[0], kind: 'identifier' })
      plainRun = 0
      pos += compound[0].length
      continue
    }

    wordRe.lastIndex = pos
    const word = wordRe.exec(body)
    if (word && word.index === pos) {
      const kind = classifyWord(word[0])
      const segment = open()
      segment.tokens.push({ word: word[0], kind })
      if (kind === 'plain' && word[0].length >= 2) {
        // 三连词要求每个词长 >= 2，避免 `x y z` 触发英文判定
        plainRun += 1
        if (plainRun >= 3) segment.englishByRun = true
      } else {
        plainRun = 0
      }
      pos += word[0].length
      continue
    }

    if (PROSE_GAP.test(body[pos])) {
      pos += 1
      continue
    }
    close()
    pos += 1
  }
  close()
  return { segments, hanChars }
}

/**
 * @param {unknown} text 一段 reasoning 全文
 * @returns 见文件头 v2 + v3 字段说明
 */
export function analyseCoverage(text) {
  const source = typeof text === 'string' ? text : ''
  const fenced = source.replace(FENCED_CODE, ' ')

  // v2 口径：不含行内代码剔除，与历史日志保持可比
  let chars = 0
  let cjk = 0
  for (const ch of fenced) {
    if (NUMBER.test(ch) || PUNCTUATION.test(ch) || SYMBOL.test(ch) || WHITESPACE.test(ch)) continue
    chars += 1
    if (HAN.test(ch)) cjk += 1
  }

  // v3 口径：先剔行内代码，再按片段分类
  const body = fenced.replace(INLINE_CODE, ' ')
  const { segments, hanChars } = splitSegments(body)

  let englishChars = 0
  let identifierChars = 0
  let englishSegments = 0

  for (const segment of segments) {
    const hasFunction = segment.tokens.some((token) => token.kind === 'function')
    const isEnglish = hasFunction || segment.englishByRun === true
    // 只数**字母**：`_` 在 v2 的 chars 里算标点被剔除，若这里按词长统计，
    // identifierChars 会超过 chars 的对应部分，三个占比就不再自洽（可能 >1）。
    const latin = segment.tokens.reduce(
      (sum, token) => sum + [...token.word].filter((ch) => LATIN.test(ch)).length,
      0,
    )
    if (isEnglish) {
      englishChars += latin
      englishSegments += 1
    } else {
      identifierChars += latin
    }
  }

  const judged = hanChars + englishChars

  return {
    // v2（不变）
    chars,
    cjk,
    coverage: chars === 0 ? null : round4(cjk / chars),
    // v3
    hanChars,
    englishChars,
    identifierChars,
    englishSegments,
    chineseRatio: judged === 0 ? null : round4(hanChars / judged),
    englishSentenceRatio: chars === 0 ? null : round4(englishChars / chars),
    identifierRatio: chars === 0 ? null : round4(identifierChars / chars),
  }
}

/**
 * 从 DSH 的 assistant/message 事件流里抽出 reasoning，**逐块**保留其归属与注入状态。
 *
 * 为什么逐块：旧实现把整条会话的 reasoning 合并成全文，再用最后一条消息的
 * source 当整条会话的模型。实测后果是「旧模型写长英文 + 新模型写短中文」整条
 * 被记到新模型头上，进而把好模型列进拉黑候选。归因必须跟着文本走，不能事后补标签。
 *
 * 注入状态也按事件顺序推进：每条 reasoning 记下它生成**那一刻**两条通道各自是否在场。
 *
 * @param {readonly unknown[]} events
 * @returns {{
 *   blocks: Array<{
 *     text: string,
 *     provider: string | null,
 *     model: string | null,
 *     sectionInjected: boolean,
 *     contextInjected: boolean,
 *     time: number,
 *   }>,
 *   segments: number,
 *   lastAt: number,
 * }}
 */
export function collectThinking(events) {
  const blocks = []
  let lastAt = 0

  // 注入状态按事件顺序推进：每条 reasoning 记录它生成**那一刻**通道是否在场。
  // 只记「本会话曾出现过注入」不够——注入之前的历史样本会被算进注入组成绩。
  //
  // 主通道跟踪「当前生效的分区文本」而非布尔量：
  //   - DSH 0.3.0-rc.5 中有 source.sections 增量机制：一条 system/message 只写**变化**的分区，
  //     未提及的分区保持原状态（不再写 ≠ 不再生效）。用布尔赋值会把增量误判成关闭。
  //   - 分区被置空（黑名单命中）时也会以 active 出现在列表里、文本为 '' → 判为不在场；
  //     被移除时 state='retired' → 判为不在场。
  //   - 无 source.sections 的消息是整份提示词（旧格式/迁移/部分第三方写入），按文本判定。
  let sectionText = null
  let sectionInjected = false
  let contextInjected = false

  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object') continue

    if (event.type === 'system/message') {
      const data = event.data && typeof event.data === 'object' ? event.data : {}
      const message = data.message && typeof data.message === 'object' ? data.message : {}
      const content = Array.isArray(message.content) ? message.content : []
      const source = message.source && typeof message.source === 'object' ? message.source : {}
      if (Array.isArray(source.sections)) {
        if (source.reset === true) {
          sectionText = null
        }
        for (const s of source.sections) {
          if (!s || s.name !== SECTION_NAME) continue
          if (s.state === 'retired') {
            sectionText = null
            continue
          }
          const block = content[s.contentIndex]
          const txt = block && typeof block.text === 'string' ? block.text : ''
          sectionText = txt.includes(INJECT_MARKER) ? txt : null
        }
      } else {
        const text = content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('')
        sectionText = text.includes(INJECT_MARKER) ? text : null
      }
      sectionInjected = sectionText !== null
      continue
    }

    if (event.type === 'user/message') {
      // runtime context 快照：出现 marker 记为在场，后续无 marker 快照即关闭。
      // 新版（0.3.0-rc.5）快照正文包在 <system-reminder> 里、不再以 "Current runtime context" 开头，
      // 因此优先用 source.kind === 'runtime-context' 识别，保留旧前缀判断作兜底。
      const data = event.data && typeof event.data === 'object' ? event.data : {}
      const message = data.message && typeof data.message === 'object' ? data.message : data
      const source = message.source && typeof message.source === 'object' ? message.source : {}
      const text = Array.isArray(message.content)
        ? message.content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('')
        : ''
      const isRuntimeContext = source.kind === 'runtime-context' || text.startsWith('Current runtime context')
      if (isRuntimeContext) contextInjected = text.includes(INJECT_MARKER)
      continue
    }

    if (event.type !== 'assistant/message') continue
    const data = event.data && typeof event.data === 'object' ? event.data : {}
    const message = data.message && typeof data.message === 'object' ? data.message : {}
    const source = message.source && typeof message.source === 'object' ? message.source : {}

    // 路由只取本条消息自己的 source，绝不沿用上一条——否则整条会话会被记到最后那个模型头上。
    const provider = typeof source.provider === 'string' && source.provider ? source.provider : null
    const model = typeof source.model === 'string' && source.model ? source.model : null

    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (!block || block.type !== 'reasoning') continue
      if (typeof block.text !== 'string' || !block.text.trim()) continue
      blocks.push({
        text: block.text,
        provider,
        model,
        sectionInjected,
        contextInjected,
        time: typeof event.time === 'number' ? event.time : 0,
      })
      if (typeof event.time === 'number' && event.time > lastAt) lastAt = event.time
    }
  }

  return { blocks, segments: blocks.length, lastAt }
}
