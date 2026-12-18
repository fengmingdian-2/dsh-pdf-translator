# 本地小模型 Qwen 翻译：经验整理

> 本文是反面教材项目开发过程中整理的笔记，作为存档保留。整理日期：2026-12-18。
> 适用范围：用 Ollama / llama.cpp / LM Studio 运行 Qwen2.5 / Qwen3 / Qwen3.5 4B 级模型做英译中，尤其是 8GB 显存、学术文献场景。具体参数默认值和效果请以自己环境的 `ollama show` / 实测为准。

## 一句话结论

4B 本地模型适合做**离线初稿和阅读辅助**，不等于商业级定稿。稳定性主要来自工程约束：**显式关闭思考、按段翻译、纯文本处理、结构交给确定性代码、程序化校验**。不要把整篇论文、格式标签和结构判断一起丢给小模型。

## 1. 运行与思考模式

- **不要靠提示词关闭思考**（包括 `/no_think` 一类写法）；以 API 参数为准，并检查实际响应。
- Ollama 原生 `/api/chat` 使用 `"think": false`；CLI 用 `--think=false`。
- Ollama 的 OpenAI 兼容 `/v1/chat/completions` 使用 `"reasoning_effort": "none"`（或对应的 `reasoning.effort` 字段）。**`think:false` 在 `/v1` 路径会被忽略**；这是实测和社区都确认过的坑。
- 模型默认上下文可能偏小；显式设置 `num_ctx`（4B 在 8GB 卡上建议先试 8K，而不是盲目 16K），并给足输出上限。检查 `done_reason == "length"` 识别截断。
- 翻译通常用低温：约 0–0.3、top_p 0.8 左右，不要让重复惩罚过高，否则术语、公式和专名可能被破坏。厂商推荐的 0.7 等温度是通用聊天默认值，不是翻译最佳值。
- 单遍翻译优先关闭思考：延迟更低、输出更稳定。高价值材料可再用更强模型或人工审校；强制延长思考并不保证质量更好。

## 2. 提示词与切分

- 目标中文时用简短中文指令：明确"英译中"、保留术语/数字/引用编号、"只输出译文，不要解释"。
- **一次只翻 1 段，或 3–8 句**；按自然段和完整句边界切分，不按字符硬切。不要把整篇论文或十几、二十个段落塞进一次请求。
- 只带少量相邻上下文；全篇长前缀对 4B 往往是噪声，还会拖慢预填充。
- 术语表用少量"英文→中文"示例注入；术语表要短，只放本文高频术语。
- Qwen-MT 的官方经验也适用：明确源/目标语种、单轮请求、按段落或完整句切分、支持术语干预。Qwen-MT 目前主要是官方 API 模型；本地可做 A/B 的开源替代可看 **HY-MT1.5-1.8B**，但要拿自己的论文实测，不能只看厂商宣传。

## 3. 格式、表格与超链接

- **不要让通用 4B 在翻译同时输出或保留 `<f>` / HTML / XML 标签**。这很容易造成标签污染、改字和整段串位。
- 格式交给确定性流程：解析器拆纯文本，把公式、URL、引用编号、行内样式替换为占位符；只翻自然语言；最后按原结构回填。
- 表格需要单独解析成行、列或单元格；数字、单位、表头由代码对齐和校验。复杂的无边框表格、扫描表格、损坏字体 PDF 的表格结构通常识别不可靠。
- 超链接只能恢复解析器实际读到的链接注释；不能指望模型从纯文本"猜出"链接。先把链接锚点或占位符独立处理最稳妥。

## 4. 校验与工作流

- 每个段落或单元格唯一编号，检查：缺项、空译文、重复、长度异常、数字/单位/引用编号/URL 是否保留。
- 失败只重试缺失/异常的小项，不要把整批重新发给模型；最终仍失败的保留原文并标记。
- 不要用"译文非空"当成功标准；要为"过短、过长、重复、合并"设异常检测，并记录警告。
- 缓存按文本内容+策略版本保存；改了提示策略或批次策略时换缓存命名空间，防止旧坏译文继续复用。
- 4B 常见失败：漏句、术语漂移、数字/单位错误、表面流畅但内容错；正式引用前要复核关键结论、数字和文献出处。

## 主要来源

- [Ollama — OpenAI compatibility](https://docs.ollama.com/api/openai-compatibility)
- [Ollama — Chat API](https://docs.ollama.com/api/chat)
- [Ollama — Thinking models](https://ollama.com/blog/thinking)
- [Ollama issue #14820：/v1 关闭思考的兼容问题](https://github.com/ollama/ollama/issues/14820)
- [Qwen3 官方 README（上下文/输出参数提醒）](https://github.com/QwenLM/Qwen3/blob/main/README.md)
- [阿里云 Model Studio — Qwen-MT 机器翻译](https://www.alibabacloud.com/help/en/model-studio/machine-translation)
- [腾讯 HY-MT 官方仓库（1.8B 本地翻译模型与提示模板）](https://github.com/Tencent-Hunyuan/HY-MT)
- [Test-Time Scaling of Reasoning Models for Machine Translation（arXiv:2510.06471）](https://arxiv.org/abs/2510.06471)
- [STAR：文档翻译的句子遗漏/对齐问题，EMNLP Findings 2026](https://aclanthology.org/2026.findings-emnlp.699/)
- [HtmTxTrans：拆解→翻纯文本→确定性回填的案例](https://github.com/overdoingism/HtmTxTrans)

> 来源有官方文档、公开研究和社区经验。多数 4B 翻译基准来自通用 Qwen 小模型；具体到 Qwen3.5-4B，参数默认值和效果请以自己的 `ollama show` / 实测为准。这些链接与结论整理于 2026-12-18，后续可能变化。
