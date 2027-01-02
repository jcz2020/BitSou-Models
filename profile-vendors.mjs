// 来源标识描述供应方，不能直接当作开发商。只在核对过的来源与产品系列同时命中时
// 提供第三方候选；不解析命名空间和微调后缀，不把该候选提升为官方证据。
const reviewedFamilies = [
  ['OpenAI', ['metadata/openai','sub2api/openai'], /^(?:gpt-(?:\d+(?:\.\d+)?o?|image-\d+(?:\.\d+)?|oss-\d+b)(?:-|$)|o[134](?:-|$)|chatgpt-|codex-(?:auto-review$|mini(?:-|$)|max(?:-|$))|text-embedding-|dall-e-|whisper-|tts-|sora-)/],
  ['Anthropic', ['metadata/anthropic','sub2api/anthropic'], /^claude-(?:(?:opus|sonnet|haiku|fable)-(?:\d+|latest)|\d+)(?:[.-]|$)/],
  ['Google Gemini', ['metadata/google','sub2api/gemini'], /^gemini-(?:\d+(?:\.\d+)?-|pro-|flash-|helium(?:-|$)|nano-banana-|embedding-|live-|omni-|robotics-|transcribe-)/],
  ['Deepseek', ['metadata/deepseek','sub2api/deepseek'], /^deepseek-(?:[rv]\d+(?:\.\d+)?|reasoner|chat|flash)(?:-|$)/],
  ['Qwen', ['metadata/alibaba','metadata/alibaba-cn','metadata/alibaba-token-plan','metadata/alibaba-token-plan-cn'], /^qwen\d*(?:\.\d+)?-/],
  ['Zhipu', ['metadata/zhipuai','metadata/zai','metadata/zai-coding-plan','sub2api/zai'], /^glm-\d/],
  ['MiniMax', ['metadata/minimax','metadata/minimax-cn','metadata/minimax-coding-plan','metadata/minimax-cn-coding-plan','sub2api/minimax'], /^(?:MiniMax|minimax)-[MmHh]\d/],
  ['Moonshot', ['metadata/moonshotai','metadata/moonshotai-cn','metadata/kimi-code-plan-cn','metadata/kimi-code-plan-global','sub2api/moonshot'], /^(?:kimi-|moonshot-)/],
  ['Mistral', ['metadata/mistral'], /^(?:mistral|magistral|ministral|pixtral|codestral|devstral|voxtral)-/],
  ['Cohere', ['metadata/cohere'], /^(?:command|embed|rerank)-/],
  ['xAI', ['metadata/xai','sub2api/xai'], /^grok-/],
  ['Meta', ['metadata/meta'], /^(?:llama|Llama)-?\d/]
]

export function developerCandidate(source,id) {
  if (!/^[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*$/.test(id) ||
      /(?:^|-)(?:ft|peft|fine-?tune[d]?|distill|proxy|custom|private|compatible|router|hosted|mirror)(?:-|$)/i.test(id)) return
  return reviewedFamilies.find(([,sources,family])=>sources.includes(source) && family.test(id))?.[0]
}

// 人工审校条目必须引用该开发商的文档，不能用重定向、相似域名或托管方的页面冒充。
const officialHosts = new Map([
  ['OpenAI', ['developers.openai.com','platform.openai.com']],
  ['Anthropic', ['docs.anthropic.com','platform.claude.com']],
  ['Google Gemini', ['ai.google.dev','cloud.google.com']]
])
export function validVendorClaim(source,id,vendor) {
  if (!source.startsWith('official/')) return developerCandidate(source,id) === vendor
  const url = new URL(source.slice('official/'.length))
  if (vendor === 'OpenAI' && url.hostname === 'developers.openai.com' &&
      url.pathname.startsWith('/api/docs/models/') && url.pathname.split('/').filter(Boolean).at(-1) !== id) return false
  return url.protocol==='https:' && !url.username && !url.password && !url.port &&
    !!officialHosts.get(vendor)?.includes(url.hostname) && url.pathname.length>1
}
