/**
 * System prompt assembly (`ctx.systemPrompt`): ordered, plugin-owned sections
 * plus the step's admitted tool schemas. Prompt text is a composition concern,
 * never a hard-coded template in the loop.
 * @module @coridis/system-prompt
 */

import { Service, type Context } from 'cordis'
import z from 'schemastery'
import { notImplemented } from '@coridis/util'
import type { Agent } from '@coridis/agent'
import type { SystemMessage, ToolSchema } from '@coridis/llm'

declare module 'cordis' {
  interface Context {
    systemPrompt: SystemPromptRuntime
  }

  interface Events {
    /** One section is about to be rendered; listeners may rewrite it. @mode waterfall */
    'system-prompt/render'(section: PromptSection, next: () => Promise<string>): Promise<string>
  }
}

/** One prompt fragment contributed by a plugin. */
export interface PromptSection {
  /** Stable id, unique per context. */
  readonly id: string
  /** Lower renders first; equal orders keep registration order. */
  readonly order?: number
  /**
   * Render the section for one agent.
   * @param agent - the agent whose step is being prepared.
   * @param tools - the step's admitted tool schemas.
   */
  render(agent: Agent, tools: readonly ToolSchema[]): string | Promise<string>
}

/** Assembly inputs captured once per step. */
export interface AssembleContext {
  readonly agent: Agent
  readonly tools: readonly ToolSchema[]
}

/** Config. */
export interface Config {
  /** Text prepended to every assembled prompt. Empty by default. */
  personaPrefix?: string
}

export const ConfigSchema = z.object({
  personaPrefix: z.string().default(''),
})

/**
 * Prompt assembly service registered as `ctx.systemPrompt`.
 */
export class SystemPromptRuntime extends Service {
  static Config = ConfigSchema

  private readonly sections = new Map<string, PromptSection>()

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'systemPrompt')
  }

  /**
   * Register one prompt section.
   * @param section - the fragment.
   * @returns the disposer that removes it.
   */
  section(section: PromptSection): () => void {
    notImplemented(`SystemPromptRuntime.section(${section.id})`)
  }

  /**
   * Assemble the system message for one step.
   * @param context - the preparing agent and admitted tool schemas.
   */
  async assemble(context: AssembleContext): Promise<SystemMessage> {
    notImplemented('SystemPromptRuntime.assemble()')
  }
}

export default SystemPromptRuntime
