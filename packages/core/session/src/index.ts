/**
 * The session log (`ctx.sessions`): an append-only `SessionEvent` stream and
 * the projection that derives the model-visible message history. The log is
 * the source of truth — anything the model saw must be reconstructable from it.
 * @module @coridis/session
 */

import { Service, type Context } from 'cordis'
import z from 'schemastery'
import type { ToolCallId, JsonValue, SessionId } from '@coridis/util'
import { notImplemented } from '@coridis/util'
import type { AssistantMessage, ContentBlock, ModelSelection, SystemMessage, Usage, UserMessage } from '@coridis/llm'

declare module 'cordis' {
  interface Context {
    sessions: SessionStore
  }

  interface Events {
    /** A session handle was created and its log opened. @mode emit */
    'session/created'(session: Session): void
    /** One durable event was appended and is now readable. @mode emit */
    'session/event'(session: Session, event: SessionEvent): void
  }
}

/**
 * Durable facts. Extend this map, not the envelope, when a new fact must
 * survive a reload.
 */
export interface SessionEventMap {
  'session/created': { readonly model: ModelSelection }
  'turn/start': { readonly turn: number }
  'turn/end': { readonly turn: number; readonly reason: 'complete' | 'aborted' | 'error' }
  'step/start': { readonly step: number }
  'step/end': { readonly step: number }
  'system/message': { readonly message: SystemMessage }
  'user/message': { readonly message: UserMessage }
  'assistant/message': { readonly message: AssistantMessage; readonly usage?: Usage }
  'tool/call': {
    readonly callId: ToolCallId
    readonly name: string
    readonly arguments: JsonValue
  }
  'tool/result': {
    readonly callId: ToolCallId
    readonly name: string
    readonly content: readonly ContentBlock[]
    readonly isError: boolean
  }
}

/** Every durable event type. */
export type SessionEventType = keyof SessionEventMap

/** Envelope common to every durable event. */
export interface SessionEventEnvelope<T extends SessionEventType> {
  /** Monotonic position within this session's log. */
  readonly seq: number
  /** Unix epoch milliseconds. */
  readonly time: number
  readonly type: T
  readonly data: SessionEventMap[T]
}

/** Discriminated union of all durable events. */
export type SessionEvent = {
  [T in SessionEventType]: SessionEventEnvelope<T>
}[SessionEventType]

/** One handle over a session log. */
export class Session {
  /** @param id - session identity. @param events - already replayed events. */
  constructor(readonly id: SessionId, readonly events: readonly SessionEvent[]) {}

  /**
   * Append one event after `seq` validation, then publish `session/event`.
   * @returns the stored envelope, including its assigned sequence number.
   */
  append<T extends SessionEventType>(type: T, data: SessionEventMap[T]): SessionEventEnvelope<T> {
    notImplemented('Session.append()')
  }

  /**
   * Project the model-visible history from this log. Pure over `events`.
   * @returns system, user, and assistant messages in model order.
   */
  deriveMessages(): readonly (SystemMessage | UserMessage | AssistantMessage)[] {
    notImplemented('Session.deriveMessages()')
  }
}

/** Inputs for creating a fresh session. */
export interface CreateSessionOptions {
  readonly model: ModelSelection
}

/** Persistence backend metadata, used by `list` and `stat`. */
export interface SessionSummary {
  readonly id: SessionId
  readonly createdAt: number
  readonly updatedAt: number
  readonly eventCount: number
}

/** Service config: where the log is persisted. */
export interface Config {
  /** Directory for session files. Empty string keeps sessions in memory. */
  root?: string
}

export const ConfigSchema = z.object({
  root: z.string().default(''),
})

/**
 * The session service registered as `ctx.sessions`. Persistence is a provider
 * concern behind this interface; open/create/append are the only write paths.
 */
export class SessionStore extends Service {
  static Config = ConfigSchema

  private readonly sessions = new Map<SessionId, Session>()

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'sessions')
  }

  /**
   * Create a new session and append its `session/created` event.
   * @param options - the model selection frozen at creation.
   */
  async create(options: CreateSessionOptions): Promise<Session> {
    notImplemented('SessionStore.create()')
  }

  /**
   * Open an existing session, replaying its log.
   * @param id - session identity.
   */
  async open(id: SessionId): Promise<Session> {
    notImplemented('SessionStore.open()')
  }

  /** Resolve a session already held in memory. */
  get(id: SessionId): Session | undefined {
    return this.sessions.get(id)
  }

  /** List persisted sessions without replaying their logs. */
  async list(): Promise<readonly SessionSummary[]> {
    notImplemented('SessionStore.list()')
  }
}

export default SessionStore
