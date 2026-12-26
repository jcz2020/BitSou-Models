# BitSou Models

公开模型目录、供应商和参考价。每六小时获取两个上游的固定提交。订阅套餐、零价、缺字段及暂不支持的规则不会被标为可自动导入的按量价格。参考数据不代表任何运营方实际售价。

读取 `site/latest.json`，在同一版本目录下使用 `catalog.pub` 验证原始 `manifest.json` 字节的 Ed25519 签名（`manifest.sig` 为标准 Base64），再核对各文件长度及 SHA-256。信任公钥应预先随客户端分发。版本为毫秒时间戳。Cloudflare Pages 使用 main 分支的 site 作为输出目录，无构建命令。

Node.js 22+。使用 `node --test` 测试，`node catalog.mjs --check` 只校验数据。签名私钥仅从受保护的 catalog 环境读取。人工补充放入 curated.json，记录来源依据。价格 cost 中输入输出、缓存单价按百万 Token 统一；raw 和 modes 保留上游原始单位与字段，仅供核对。未能表达的报价不应直接用于计费。

## 上游与许可

以下数据经字段筛选、重命名、单位转换、分组及合并。具体提交、原文件路径和摘要见各版清单。

- [basellm/llm-metadata](https://github.com/basellm/llm-metadata) · [Apache 2.0](licenses/llm-metadata.txt)
- [Wei-Shaw/model-price-repo](https://github.com/Wei-Shaw/model-price-repo) · [MIT](licenses/model-price-repo.txt)

所有商标、模型名称和产品标识均归原权利方所有。
