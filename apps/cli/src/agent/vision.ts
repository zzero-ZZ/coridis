/**
 * Native-image capability is a property of the exact model route, not of the
 * provider dialect: DeepSeek's text models and OpenAI's vision models can share
 * one wire protocol. The CLI resolves it once per source and passes the answer
 * to both adapters, which substitute a stable text placeholder instead of
 * sending bytes a text-only endpoint would reject.
 * @module @zz-agent/cli/agent/vision
 */

/** How `ZZ_AGENT_LLM_VISION` was set. */
export type VisionSetting = 'auto' | 'on' | 'off'

/** Models that reject image parts on their documented chat endpoint. */
const TEXT_ONLY = [
  /(?:^|[/:_-])deepseek-(?:chat|reasoner|coder)(?:$|[/:_-])/i,
  /(?:^|[/:_-])gpt-3\.5(?:$|[/:_-])/i,
  /(?:^|[/:_-])o1-(?:mini|preview)(?:$|[/:_-])/i,
  /(?:^|[/:_-])text-davinci(?:$|[/:_-])/i,
  /(?:^|[/:_-])llama-?[23](?:$|[/:_-])/i,
  /(?:^|[/:_-])mixtral(?:$|[/:_-])/i,
  /(?:^|[/:_-])qwen-(?:turbo|plus|max)(?:$|[/:_-])/i,
]

/** Model-name fragments that advertise image input. */
const VISION = [
  /gpt-4o/i,
  /gpt-4\.1/i,
  /gpt-4-turbo/i,
  /gpt-5/i,
  /claude/i,
  /gemini/i,
  /qwen.*vl/i,
  /qwen-vl/i,
  /llava/i,
  /pixtral/i,
  /deepseek-vl/i,
  /internvl/i,
  /minicpm-v/i,
  /glm-4v/i,
  /vision/i,
  /kimi.*vl/i,
  /step-1v/i,
  /yi-vl/i,
]

/** Read the explicit setting, defaulting to automatic detection. */
export function visionSetting(): VisionSetting {
  const raw = process.env.ZZ_AGENT_LLM_VISION?.trim().toLowerCase()
  if (raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes') return 'on'
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return 'off'
  return 'auto'
}

/**
 * Whether one exact model accepts native image blocks. An explicit source
 * option wins over the environment; a known text-only name wins over a known
 * vision fragment; unknown models default to `true` so a new multimodal route
 * keeps working without a name list update.
 * @param model - exact model id sent on the wire.
 * @param explicit - caller override from `LlmSourceOptions.vision`.
 */
export function modelSupportsImages(model: string, explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit
  const setting = visionSetting()
  if (setting === 'on') return true
  if (setting === 'off') return false
  if (TEXT_ONLY.some(pattern => pattern.test(model))) return false
  if (VISION.some(pattern => pattern.test(model))) return true
  return true
}