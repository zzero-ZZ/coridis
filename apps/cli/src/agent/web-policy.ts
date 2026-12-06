/**
 * The only module that knows what `web_search` and `web_fetch` mean. It owns
 * the hard search budget, dry-search stop, URL dedupe, and focus injection;
 * the generic loop only sees "run or skip".
 * @module @zz-agent/cli/agent/web-policy
 */

import type { ToolCallBlock } from '@zz-agent/core/llm'
import type { ToolExecutionResult } from '@zz-agent/core/tools'
import { canonicalUrl } from '@zz-agent/web/search/shared'
import { extractUrls } from '../shared/urls.ts'
import { contentText } from './executor.ts'
import type { ChatMessage, ToolDecision, ToolResultPatch, TurnPolicy } from './types.ts'

/** Default hard stop for one turn's searches; the prompt does not repeat it. */
export const DEFAULT_SEARCH_BUDGET = 8
/** Two dry searches in a row mean the query space is exhausted. */
export const DRY_SEARCH_LIMIT = 2

export interface WebPolicyOptions {
  /** Latest user question, injected into a fetch that supplied no focus. */
  focus: string
  /** Hard cap on executed web_search calls in this turn. */
  budget?: number
  /** Cross-turn canonical URLs. The same set is updated when the turn ends. */
  seenUrls?: Set<string>
  /** Tests can pin the dry-stop threshold; production uses the constant. */
  dryLimit?: number
}

/**
 * Per-turn web guardrails. State is rebuilt each user turn; the caller owns the
 * cross-turn `seenUrls` set so compaction cannot resurrect a URL.
 */
export class WebTurnPolicy implements TurnPolicy {
  readonly focus: string
  readonly budget: number
  readonly dryLimit: number
  private readonly crossTurnUrls: Set<string>
  private readonly seenBefore: Set<string>
  private readonly seenNow = new Set<string>()
  private readonly fetchedPages = new Map<string, string>()
  private readonly failedPages = new Map<string, string>()
  private searchCalls = 0
  private drySearches = 0

  constructor(options: WebPolicyOptions) {
    this.focus = options.focus
    this.budget = options.budget ?? DEFAULT_SEARCH_BUDGET
    this.dryLimit = options.dryLimit ?? DRY_SEARCH_LIMIT
    this.crossTurnUrls = options.seenUrls ?? new Set()
    this.seenBefore = new Set(this.crossTurnUrls)
  }

  /** Seed dedupe from prior turns, including tool calls that are still stored. */
  hydrate(messages: readonly ChatMessage[]): void {
    for (const message of messages) {
      if (message.role !== 'assistant') continue
      for (const call of message.toolCalls ?? []) {
        if (call.name !== 'web_fetch') continue
        const read = fetchReadKey(call)
        if (read === undefined) continue
        const key = canonicalUrl(read.url)
        this.crossTurnUrls.add(key)
        this.seenBefore.add(key)
      }
    }
  }

  plan(call: ToolCallBlock): ToolDecision {
    if (call.name === 'web_search') {
      if (this.searchCalls >= this.budget) {
        return {
          executed: call,
          skip: {
            text: `本轮 web_search 已达 ${this.budget} 次上限，请基于已有结果作答；缺什么就直说。`,
            detail: `本轮 web_search 已达 ${this.budget} 次上限`,
          },
        }
      }
      if (this.drySearches >= this.dryLimit) {
        return {
          executed: call,
          skip: {
            text: `连续 ${this.dryLimit} 次搜索都没有带来新来源，已停止继续检索。请基于已有证据作答；缺什么就直说。`,
            detail: `连续 ${this.dryLimit} 次无新来源，停止检索`,
          },
        }
      }
      this.searchCalls++
      return { executed: call }
    }

    if (call.name === 'web_fetch') {
      const executed = withFetchFocus(call, this.focus)
      const read = fetchReadKey(executed)
      if (read !== undefined) {
        // A failed read has no text to re-select, so a different `focus` is
        // not a reason to retry: the page will fail the same way and only
        // burns another request and another tool round.
        const failed = this.failedPages.get(canonicalUrl(read.url))
        if (failed !== undefined) {
          return { executed, skip: failedFetchOutcome(failed) }
        }
        const withinTurn = this.fetchedPages.has(read.key)
        // A URL read in an earlier turn stays skipped even if its full text
        // was compacted away; the model can cite the existing source instead.
        const earlierTurn = this.seenBefore.has(canonicalUrl(read.url))
        if (withinTurn || earlierTurn) {
          return {
            executed,
            skip: duplicateFetchOutcome(withinTurn ? this.fetchedPages.get(read.key) : undefined),
          }
        }
      }
      return { executed }
    }

    return { executed: call }
  }

  after(call: ToolCallBlock, executed: ToolCallBlock, result: ToolExecutionResult): ToolResultPatch {
    if (result.isError) {
      if (call.name === 'web_fetch') {
        const read = fetchReadKey(executed)
        if (read !== undefined) {
          this.failedPages.set(
            canonicalUrl(read.url),
            clipDetail(contentText(result.content)),
          )
        }
      }
      return {}
    }
    const text = contentText(result.content)
    if (call.name === 'web_search') {
      const keys = [...new Set(extractUrls(text).map(url => canonicalUrl(url)))]
      const fresh = keys.filter(key => !this.crossTurnUrls.has(key))
      for (const key of keys) this.crossTurnUrls.add(key)
      if (fresh.length === 0) {
        this.drySearches++
        return { text: `${drySearchNotice(keys.length)}\n\n${text}` }
      }
      this.drySearches = 0
      return {}
    }

    if (call.name === 'web_fetch') {
      const read = fetchReadKey(executed)
      if (read !== undefined) {
        const failed = failedFetchReason(text)
        if (failed !== undefined) this.failedPages.set(canonicalUrl(read.url), failed)
        this.fetchedPages.set(read.key, text)
        this.seenNow.add(canonicalUrl(read.url))
      }
    }
    return {}
  }

  /** Merge the pages read this turn into the caller's cross-turn set. */
  finish(): void {
    for (const url of this.seenNow) this.crossTurnUrls.add(url)
  }
}

/**
 * Add the user's question to a `web_fetch` call unless the model supplied its
 * own focus. The rewritten call is only executed; the recorded call stays as
 * the model wrote it, so replaying the transcript remains faithful.
 */
export function withFetchFocus(call: ToolCallBlock, focus: string): ToolCallBlock {
  if (call.name !== 'web_fetch' || focus === '') return call
  const args = parseArguments(call.arguments)
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return call
  const record = args as Record<string, unknown>
  if (typeof record.focus === 'string' && record.focus.trim() !== '') return call
  return { ...call, arguments: JSON.stringify({ ...record, focus }) }
}

/**
 * A page read is identified by canonical URL plus the focus used to extract
 * passages. Repeating it adds no evidence; a different focus still may.
 */
export function fetchReadKey(call: ToolCallBlock): { key: string; url: string } | undefined {
  if (call.name !== 'web_fetch') return undefined
  const args = parseArguments(call.arguments)
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined
  const record = args as { url?: unknown; focus?: unknown }
  if (typeof record.url !== 'string') return undefined
  const focus = typeof record.focus === 'string' ? record.focus : ''
  return { key: `${canonicalUrl(record.url)}\u0000${focus}`, url: record.url }
}

/** The model already has this page in the transcript; do not bill it twice. */
function duplicateFetchOutcome(text: string | undefined): NonNullable<ToolDecision['skip']> {
  const status = text === undefined ? undefined : /^\[HTTP (\d+)/.exec(text)?.[1]
  const summary = text === undefined
    ? '结果见上文'
    : status === undefined
      ? `${text.length} 字符正文见上文`
      : `HTTP ${status}，${text.length} 字符正文见上文`
  return {
    text: `该 URL 此前已抓取过（${summary}），不再重复请求。信息不足请换来源，不要重复抓同一页。`,
    detail: '已抓取过，跳过',
  }
}

/**
 * A response that cannot be used as article text: non-2xx, an anti-bot
 * challenge, or an empty/JS shell. The header is produced by `web_fetch`, so
 * the same rule that warns the model also drives the retry guard. A missing
 * header (an older provider or a malformed result) is not treated as failure.
 */
function failedFetchReason(text: string): string | undefined {
  const notice = /^\[HTTP (\d+)(?: · ([^\]]*))?\]/.exec(text)
  if (notice === null) return undefined
  const status = Number(notice[1])
  if (status >= 200 && status < 300 && notice[2] === undefined) return undefined
  return clipDetail(notice[2] === undefined ? `HTTP ${status}` : `HTTP ${status} · ${notice[2]}`)
}

/** One-line reason for a skipped retry; bounded so it cannot flood the log. */
function failedFetchOutcome(reason: string): NonNullable<ToolDecision['skip']> {
  return {
    text: `该 URL 此前抓取失败（${reason}），本轮不再重试。请换来源，或基于搜索摘要作答。`,
    detail: '此前抓取失败，跳过',
  }
}

function clipDetail(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= 80 ? flat : `${flat.slice(0, 80)}…`
}

/** Turn a search that discovered nothing new into an explicit stop signal. */
function drySearchNotice(resultCount: number): string {
  const detail = resultCount === 0 ? '没有返回结果' : `${resultCount} 条结果此前都已出现`
  return `本次搜索没有带来新来源（${detail}）。不要再用相同或近义关键词重搜；`
    + '请基于已有证据作答，缺什么就直说。'
}

/** Parsed arguments; malformed JSON has none. */
export function parseArguments(argumentsText: string): unknown {
  try {
    return JSON.parse(argumentsText)
  } catch {
    return undefined
  }
}
