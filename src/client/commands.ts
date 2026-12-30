import type { SessionBinding, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  InputTriggerCandidate,
  InputTriggerServiceContract,
  InputTriggerSource,
} from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { DraftSnapshot, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  createSlashCommandSource,
  matchLeadingCommand,
  stripLeadingCommand,
  type SlashCommandOutcome,
} from '@miorin/dsh-client-micro-ui/slash-command'
import { canSaveDraft, type ClosingNote } from '../lib/notes.js'
import { composerOpen, resolveComposer } from './composer.js'
import type { PluginContext } from './index.js'
import type { labels } from './labels.js'
import type { ClosingNoteSaver } from './save.js'

export const CLOSING_NOTE_COMMAND = 'closing-note'
export const CLOSING_NOTE_TOKEN = `/${CLOSING_NOTE_COMMAND}`

type LabelKey = keyof (typeof labels)['en']
type Translate = (key: LabelKey) => string
type NoteStore = ReturnType<typeof import('../lib/notes.js').createNoteStore>
type Composer = NonNullable<ReturnType<typeof resolveComposer>>
type SessionId = SessionSnapshot['sessionId']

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

interface ReadyTarget {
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
  readonly ctx: PluginContext
  readonly notes: NoteStore
  readonly saver: ClosingNoteSaver
  readonly signal: AbortSignal
  readonly t: Translate
  readonly icon?: InputTriggerCandidate['icon']
}

export function createClosingNoteCommand({ ctx, notes, saver, signal, t, icon }: ClosingNoteCommandDeps) {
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

  function inspectTarget(sessionId: SessionId, composerOverride?: Composer): ReadyTarget | Refused {
    const composer = composerOverride ?? resolveComposer(ctx, sessionId)
    if (composer === undefined || !composerOpen(ctx, composer)) return { ok: false, reason: 'unavailable' }
    const session = composer.binding.session.getSnapshot()
    const snapshot = composer.input.state.getSnapshot()
    const existing = notes.decode(notes.read(sessionId))
    const append = existing !== null
    if (!append && (session.running || snapshot.queue.length > 0)) {
      return { ok: false, reason: 'unavailable' }
    }
    const targetSeq = chatEndSeq(sessionId) ?? existing?.endSeq
    if (targetSeq === undefined) return { ok: false, reason: 'unavailable' }
    return { ok: true, composer, snapshot, existing, append, targetSeq }
  }

  function validatePayload(
    target: ReadyTarget,
    draft: DraftSnapshot,
  ): { readonly ok: true; readonly draft: DraftSnapshot } | Refused {
    const stripped = stripLeadingCommand(draft, CLOSING_NOTE_COMMAND)
    if (stripped === undefined) return { ok: false, reason: 'unavailable' }
    if (stripped.text.trim() === '' && target.snapshot.attachmentIds.length === 0) {
      return { ok: false, reason: 'empty' }
    }
    return { ok: true, draft: stripped }
  }

  function refuseText(reason: 'empty' | 'unavailable'): string {
    return t(reason === 'empty' ? 'commandEmpty' : 'commandUnavailable')
  }

  async function executeClaim(sessionId: SessionId): Promise<SlashCommandOutcome> {
    if (signal.aborted || saver.busy(sessionId)) return { kind: 'error', text: t('commandUnavailable') }
    const target = inspectTarget(sessionId)
    if (!target.ok) return { kind: 'error', text: refuseText(target.reason) }
    const { phase } = target.snapshot
    if (phase !== 'plain' && phase !== 'claimed' && phase !== 'submitting') {
      return { kind: 'error', text: t('commandUnavailable') }
    }
    const payload = validatePayload(target, target.composer.input.draftSnapshot)
    if (!payload.ok) return { kind: 'error', text: refuseText(payload.reason) }
    try {
      const saved = await saver.save({
        sessionId,
        before: target.snapshot,
        draft: payload.draft,
        append: target.append,
        targetSeq: target.targetSeq,
        clearComposer: false,
      })
      return saved ? { kind: 'success', text: t('saved') } : { kind: 'error', text: t('commandUnavailable') }
    } catch {
      return { kind: 'error', text: t('saveFailed') }
    }
  }

  function takeDirect(sessionId: SessionId): boolean {
    if (signal.aborted) return false
    const composer = resolveComposer(ctx, sessionId)
    if (composer === undefined) return false
    const before = composer.input.state.getSnapshot()
    if (before.phase !== 'plain' || matchLeadingCommand(before.draft, CLOSING_NOTE_COMMAND) === undefined) {
      return false
    }
    if (saver.busy(sessionId)) return true
    const target = inspectTarget(sessionId, composer)
    if (!target.ok || !canSaveDraft(before)) {
      composer.input.notify('error', t('commandUnavailable'))
      return true
    }
    const payload = validatePayload(target, composer.input.draftSnapshot)
    if (!payload.ok) {
      composer.input.notify('error', refuseText(payload.reason))
      return true
    }
    void saver.save({
      sessionId,
      before,
      draft: payload.draft,
      append: target.append,
      targetSeq: target.targetSeq,
      clearComposer: true,
    }).then(
      saved => {
        if (saved) composer.input.notify('info', t('saved'))
        else composer.input.notify('error', t('commandUnavailable'))
      },
      () => {
        composer.input.notify('error', t('saveFailed'))
      },
    )
    return true
  }

  function register(inputTriggers: InputTriggerServiceContract): () => void {
    const source = createSlashCommandSource<{ readonly sessionId: SessionId }, unknown, unknown, InputTriggerCandidate['icon']>({
      name: 'dsh-session-caesura',
      showGroupTitle: false,
      commands: [{
        name: CLOSING_NOTE_COMMAND,
        label: () => t('commandLabel'),
        description: () => t('commandDescription'),
        hint: () => t('commandHint'),
        icon: icon === undefined ? undefined : () => icon,
        attachments: true,
        available: () => !signal.aborted,
        submit: ({ session: { sessionId } }) => executeClaim(sessionId),
      }],
    })
    return inputTriggers.registerSource(source as unknown as InputTriggerSource)
  }

  return { register, takeDirect }
}

export type ClosingNoteCommand = ReturnType<typeof createClosingNoteCommand>
