import type { Context } from '@deepseek-ai/cordis'
import type { SessionBinding, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { CommandUiContract } from '@deepseek-ai/dsh-client-ui-commands/client'
import type { DraftSnapshot, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { canSaveDraft, directCommandPrefix, stripTrailingCommand, type ClosingNote } from '../lib/notes.js'
import { composerOpen, resolveComposer } from './composer.js'
import type { labels } from './labels.js'
import type { ClosingNoteSaver } from './save.js'

export const CLOSING_NOTE_COMMAND = 'closing-note'
export const CLOSING_NOTE_TOKEN = `/${CLOSING_NOTE_COMMAND}`

type LabelKey = keyof (typeof labels)['en']
type Translate = (key: LabelKey) => string
type CommandIcon = NonNullable<Parameters<CommandUiContract['register']>[0]['icon']>
type NoteStore = ReturnType<typeof import('../lib/notes.js').createNoteStore>
type Composer = NonNullable<ReturnType<typeof resolveComposer>>
type SessionId = SessionSnapshot['sessionId']

const WHITESPACE = /\s/u

interface ChatViewLike {
  readonly timeline?: {
    readonly turnOrder?: readonly number[]
    readonly turns?: ReadonlyMap<number, { readonly end?: { readonly seq?: number } }>
  }
}

interface UiConversationLike {
  binding(source: SessionBinding | string): {
    readonly snapshot: {
      getSnapshot(): { readonly views?: { get?(key: string): unknown } }
    }
  }
}

interface RemoteAccessLike {
  source(kind: string, id: string, action: string): { getSnapshot(): boolean }
}

interface Ready {
  readonly ok: true
  readonly composer: Composer
  readonly snapshot: InputState
  readonly existing: ClosingNote | null
  readonly append: boolean
  readonly targetSeq: number
}

interface Refused {
  readonly ok: false
  readonly reason: 'empty' | 'unavailable'
}

export interface ClosingNoteCommandDeps {
  readonly ctx: Context
  readonly notes: NoteStore
  readonly saver: ClosingNoteSaver
  readonly signal: AbortSignal
  readonly t: Translate
  readonly icon?: CommandIcon
}

/** DSH opens triggers only at a word boundary. A command appended directly after
 * text still acts on Enter; space and punctuation boundaries use the native menu. */
export function directClosingNotePrefix(draft: string): string | undefined {
  return directCommandPrefix(draft, CLOSING_NOTE_TOKEN)
}

function trailingCommandPrefix(draft: string): string | undefined {
  const slash = draft.lastIndexOf('/')
  if (slash < 0) return undefined
  const token = draft.slice(slash)
  if (token === '' || WHITESPACE.test(token)) return undefined
  return draft.slice(0, slash)
}

function stripCommandDraft(draft: DraftSnapshot, token: string): DraftSnapshot | undefined {
  return stripTrailingCommand(draft, token)
}

function composerComposing(): boolean {
  return typeof document !== 'undefined' && document.querySelector('[data-composer-composing]') !== null
}

export function createClosingNoteCommand({ ctx, notes, saver, signal, t, icon }: ClosingNoteCommandDeps) {
  const timers = new Set<ReturnType<typeof setTimeout>>()

  function chatEndSeq(sessionId: SessionId): number | undefined {
    const ui = ctx.get('uiConversation') as UiConversationLike | undefined
    if (ui === undefined) return undefined
    try {
      const snapshot = ui.binding(sessionId).snapshot.getSnapshot()
      const chat = snapshot.views?.get?.('chat') as ChatViewLike | undefined
      const lastTurn = chat?.timeline?.turnOrder?.at(-1)
      return lastTurn === undefined ? undefined : chat?.timeline?.turns?.get(lastTurn)?.end?.seq
    } catch {
      return undefined
    }
  }

  function canPrompt(sessionId: SessionId): boolean {
    const access = ctx.get('remoteAccess') as RemoteAccessLike | undefined
    if (access === undefined) return true
    try {
      return access.source('session', sessionId, 'session/prompt').getSnapshot() === true
    } catch {
      return false
    }
  }

  function inspect(sessionId: SessionId, composerOverride?: Composer): Ready | Refused {
    const binding = ctx.sessions.binding(sessionId)
    if (binding === undefined) return { ok: false, reason: 'unavailable' }
    const session = binding.session.getSnapshot()
    if (session.openState !== 'open' || session.removed || session.pendingSubmissions.length > 0
      || session.subagent !== null) return { ok: false, reason: 'unavailable' }
    const composer = composerOverride ?? resolveComposer(ctx, sessionId)
    if (composer === undefined || !composerOpen(ctx, composer)) return { ok: false, reason: 'unavailable' }
    if (ctx.conversation.blocks.storeFor(sessionId).getSnapshot() !== undefined) {
      return { ok: false, reason: 'unavailable' }
    }
    if (!canPrompt(sessionId)) return { ok: false, reason: 'unavailable' }
    const snapshot = composer.input.state.getSnapshot()
    if (!canSaveDraft(snapshot)) {
      const empty = snapshot.draft.trim() === '' && snapshot.attachmentIds.length === 0
      return { ok: false, reason: empty ? 'empty' : 'unavailable' }
    }
    const existing = notes.decode(notes.read(sessionId))
    const append = existing !== null
    if (!append && (session.running || snapshot.queue.length > 0)) {
      return { ok: false, reason: 'unavailable' }
    }
    const targetSeq = chatEndSeq(sessionId) ?? existing?.endSeq
    if (targetSeq === undefined) return { ok: false, reason: 'unavailable' }
    return { ok: true, composer, snapshot, existing, append, targetSeq }
  }

  function refuse(input: Composer['input'], reason: 'empty' | 'unavailable'): void {
    input.notify('error', t(reason === 'empty' ? 'commandEmpty' : 'commandUnavailable'))
  }

  async function execute(sessionId: SessionId, composer: Composer, draftOverride?: DraftSnapshot): Promise<void> {
    const check = inspect(sessionId, composer)
    if (!check.ok) {
      refuse(composer.input, check.reason)
      return
    }
    try {
      const saved = await saver.save({
        sessionId,
        before: check.snapshot,
        draft: draftOverride,
        append: check.append,
        targetSeq: check.targetSeq,
      })
      if (saved) composer.input.notify('info', t('saved'))
      else refuse(composer.input, 'unavailable')
    } catch {
      composer.input.notify('error', t('saveFailed'))
    }
  }

  function looksLikeCommandSuffix(prefix: string, draft: string): boolean {
    const suffix = draft.slice(prefix.length)
    return suffix.length > 1 && CLOSING_NOTE_TOKEN.startsWith(suffix)
  }

  function run(sessionId: SessionId): void {
    if (signal.aborted) return
    const composer = resolveComposer(ctx, sessionId)
    if (composer === undefined) return
    const input = composer.input
    const initial = input.state.getSnapshot()
    const prefix = trailingCommandPrefix(initial.draft)
    const expected = prefix ?? initial.draft
    const executeIfReady = () => {
      if (signal.aborted) return
      if (resolveComposer(ctx, sessionId)?.input.state !== input.state) return
      const current = input.state.getSnapshot()
      if (current.phase !== 'plain' || composerComposing()) return
      if (current.draft !== expected) {
        const consumedBody = prefix !== undefined && current.draft === initial.draft
          && !looksLikeCommandSuffix(prefix, initial.draft)
        if (!consumedBody) return
      }
      void execute(sessionId, composer)
    }
    if (initial.draft === expected && initial.phase === 'plain') executeIfReady()
    else {
      const timer = setTimeout(() => {
        timers.delete(timer)
        executeIfReady()
      }, 0)
      timers.add(timer)
    }
  }

  function takeDirect(sessionId: SessionId): boolean {
    if (signal.aborted) return false
    const composer = resolveComposer(ctx, sessionId)
    if (composer === undefined) return false
    const before = composer.input.state.getSnapshot()
    if (before.phase !== 'plain' || directClosingNotePrefix(before.draft) === undefined) return false
    if (saver.busy(sessionId)) return true
    const semantic = stripCommandDraft(composer.input.draftSnapshot, CLOSING_NOTE_TOKEN)
    if (semantic === undefined) return false
    if (semantic.text.trim() === '' && before.attachmentIds.length === 0) {
      refuse(composer.input, 'empty')
      return true
    }
    void execute(sessionId, composer, semantic)
    return true
  }

  function register(commands: CommandUiContract): () => void {
    const unregister = commands.register({
      name: CLOSING_NOTE_COMMAND,
      label: () => t('commandLabel'),
      description: () => t('commandDescription'),
      icon,
      available: ({ sessionId }) => {
        if (signal.aborted) return false
        const composer = resolveComposer(ctx, sessionId)
        if (composer === undefined) return false
        const snapshot = composer.input.state.getSnapshot()
        if (snapshot.phase === 'adjudicating') return snapshot.draft.trim() === CLOSING_NOTE_TOKEN
        if (snapshot.phase !== 'plain') return false
        return snapshot.draft === '' || trailingCommandPrefix(snapshot.draft) !== undefined
      },
      ui: { kind: 'action', run: ({ sessionId }) => run(sessionId) },
    })
    return () => {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      unregister()
    }
  }

  return { register, takeDirect }
}

export type ClosingNoteCommand = ReturnType<typeof createClosingNoteCommand>
