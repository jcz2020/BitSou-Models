# BitSou Models

公开模型目录、供应商和参考价。每六小时获取两个上游的固定提交。GitHub Raw 传输失败时通过 GitHub Contents API 读取同一提交，校验失败会中止发布。订阅套餐、零价、缺字段及暂不支持的规则不会被标为可自动导入的按量价格。参考数据不代表任何运营方实际售价。

读取 `site/latest.json`，在同一版本目录下使用 `catalog.pub` 验证原始 `manifest.json` 字节的 Ed25519 签名（`manifest.sig` 为标准 Base64），再核对各文件长度及 SHA-256。信任公钥应预先随客户端分发。版本为毫秒时间戳。Cloudflare Pages 使用 main 分支的 site 作为输出目录，无构建命令。

Node.js 22+。使用 `node --test` 测试，`node catalog.mjs --check` 只校验数据。签名私钥仅从受保护的 catalog 环境读取。人工补充放入 curated.json，记录来源依据。价格 cost 中输入输出、缓存单价按百万 Token 统一；raw 和 modes 保留上游原始单位与字段，仅供核对。未能表达的报价不应直接用于计费。

## 独立的模型资料包

`site/profiles/latest.json` 指向同目录下的 `<version>.json`。旧版价格目录的入口、文件和签名保持原格式。只修改 `profiles-reviewed.json` 中的简介或链接会生成新资料版本，价格文件内容不变时只刷新原价格版本的巡检时间。两份内容都由受保护的发布工作流复核，通过后再一次性提交。

- 资料仅包含展示字段，按精确请求 ID 保存各来源的候选值。厂商、地区和数据来源的差异保留在 `claims[].source` 中。不能由托管商推断开发商。能力值 `false` 表示明确不支持，缺字段表示未知。最大输入、最大输出和上下文长度分别记录。
- `profile-vendors.mjs` 只在来源标识和已核对的产品系列同时匹配时补充 `claims[].fields.vendor`。例如 `metadata/anthropic` 下的 Claude 可以提供第三方开发商候选。托管平台、相似来源、带路径的标识和微调别名不能直接提供这种依据。原始 `source` 保留，站点的「仅采纳官方资料」可排除这些候选。
- 新增系列时同时补充来源正例、跨厂商托管反例和名称边界测试。官方开发商声明需要核对开发商文档域名及对应型号。版本沿用原有 schema，不加入本站的数字厂商 ID、私有别名或渠道清单。修改后运行 `node --test`、`node catalog.mjs --verify-release`，并使用临时签名样本与 BitSou 联调。先验证新网关可读取旧包，再发布新增候选的签名包。
- 维护者按模型核对官方文档，在 `profiles-reviewed.json` 中填写准确的 ID、官方 HTTPS 链接和自行概括的中文说明或可核实的参数。现有条目只适用于对应 ID，不延伸到同系列别名、其他地区或渠道。模型可只有资料，没有报价。请勿提交站点配置、客户数据、渠道密钥、采购成本或售价。
- 合并顺序为模型官方资料、经校订的补充、第三方数据。同一级别冲突时，保留候选由本站核对。构建日志按字段输出有候选的模型数及最高优先级冲突数。资料不包含任何自动调价指令。
- 指针的 `signature` 为标准 Base64 编码的 Ed25519 签名。使用预置 `catalog.pub` 校验以下 UTF-8 内容，每行以 LF 结束，末行也有 LF。

```text
BitSou-Profiles/v1
<version>
<checked>
<size>
<sha256>
```

版本和巡检时间以毫秒为单位。校验指针时限、版本、长度上限 8 MiB、文件字节数和 SHA-256，再解析正文和来源证据。版本回退、同版内容不一致或异常缩量时保留上次有效资料。`node catalog.mjs --verify-release` 复核当前待发布的两份产物，需要它们都已签名且在时效内。

### 在本地与 BitSou 联调

在本仓库根目录执行，假设 BitSou 位于相邻目录。脚本使用固定历史样本 `1798514636465` 和一次性密钥，生成的文件仅供测试，私钥留在内存中。此步骤不访问在线数据源或正式签名环境。

```sh
node --test
fixture_root="$(mktemp -d)"
node profile-fixture.mjs "$fixture_root/feed"
(cd ../BitSou && BITSOU_PROFILE_TEST_DIR="$fixture_root/feed" go test ./model -run TestProfilePublisherCompatibility -count=1 -v)
```

## 上游与许可

以下数据经字段筛选、重命名、单位转换、分组及合并。具体提交、原文件路径和摘要见各版清单。

- [basellm/llm-metadata](https://github.com/basellm/llm-metadata) · [Apache 2.0](licenses/llm-metadata.txt)
- [Wei-Shaw/model-price-repo](https://github.com/Wei-Shaw/model-price-repo) · [MIT](licenses/model-price-repo.txt)

所有商标、模型名称和产品标识均归原权利方所有。

## 数据校验

上游文件、人工补充和发布文件都按 UTF-8 严格读取。同一对象内重复字段（包括转义后重名）、无效字符、超出读端限制的数字，以及解析或换算成每百万 Token 时会改变十进制数值的费率，都会中止本次更新。小数末尾的零和等值的科学计数法不影响判断。

每条报价的 `unit` 表示计量单位。`million_tokens` 为每百万 Token，`per_image` 为每图，`per_10k_chars` 为每万字符，`per_character` 为每字符，`per_second` 为每秒，`per_text_message` 为每条文本消息，`per_query` 为每次查询。不同分辨率可有不同费率。多种单位共存时标记为 `mixed`，无法确定时标记为 `unknown`。`raw` 和 `modes` 中的数值始终按原字段的单位解读。历史签名版本保持原样，版本 `1798319777057` 及以前的非 Token 和混合报价请按具体字段核对。

音频、图像、视频和推理 Token 以及相应的缓存单价按 Token 维度识别。若还包含按秒等其他费用，单位为 `mixed`。这些专用费率保留原字段，不自动用作普通文本价格。

搜索查询费 `raw.search_context_cost_per_query` 按上下文档位保留，地图查询费 `raw.google_maps_grounding_cost_per_query` 保留单价。任一档位有正数查询费且同时按 Token 计价时，单位为 `mixed`。全零查询费不增加收费单位，含此类字段的报价仍须人工核对。只有 `million_tokens` 报价可以参与自动导入，且必须同时满足下列条件。

- `eligible` 只标识普通美元按量报价。输入和输出费率都必须为正，缓存费率允许为零。供应商币种、订阅标记以及模型和报价层声明一起参与判断，币种冲突按不可自动导入处理。
- 供应商和模型记录中明确提供的 `id` 必须与索引键一致。仅接受未声明状态或状态为 `active`、`beta` 的模型，空字符串、`null`、布尔值及废弃日期均转人工核对。
- `metadata` 供应商的 `billing` 可包含非空字符串 `owner`、安全整数 `priority` 和 `thinkingToggle`。后者仅接受非空字符串 `param` 与布尔值 `value`。其他计费规则或字段类型需人工核对。
- 未识别的计费维度、分时或分档规则、套餐、未来生效和未发布模型均需复核。仅有发布月份时等到该月结束。加入上游新字段前应补充测试并确认不会影响计费。人工补充须提供公开 HTTPS 证据链接。
- `node catalog.mjs --check` 下载上游数据，检查字段、费率、重复报价、模型引用、别名与体积限制，校验现有版本签名和各文件摘要，全程不写入。未变化的成功采集也会留下工作流运行记录。
- 工作流生成新版本后、推送前执行 `node catalog.mjs --verify-release`，无需签名私钥。该命令只检查待发布目录，从磁盘复读最新指针与签名、时间、各文件摘要、引用、逐条报价与清单计数。历史签名数据用测试中的 `verifySnapshot` 核对原始签名和文件完整性。任一来源异常、数量大幅缩减、文件超限或验证失败都会停止更新，保留上次成功版本。

## 巡检时间

`latest.json` 的 `checked` 是最近一次成功核对两个来源的 UTC Unix 毫秒数。`signature` 是对 UTF-8 字符串 `BitSou-Models/v1\n{version}\n{checked}\n` 的 Ed25519 签名，采用标准 Base64 编码。这里的 `\n` 为单个换行字节，两个占位符用十进制数字替换。无数据变化时只刷新此文件。读端应拒绝无效、过期及来自未来的巡检记录，继续使用上次有效快照。
