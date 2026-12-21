import type { Context } from '@deepseek-ai/cordis'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { DraftSnapshot, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { sameDraft } from '../lib/notes.js'
import { composerOpen, resolveComposer, withNoteLock } from './composer.js'
import { removeMedia, storeMedia } from './media.js'

type NoteStore = ReturnType<typeof import('../lib/notes.js').createNoteStore>
type SessionId = SessionSnapshot['sessionId']

export interface ClosingNoteSaverDeps {
  readonly ctx: Context
  readonly notes: NoteStore
  readonly signal: AbortSignal
}

export interface ClosingNoteSaveRequest {
  readonly sessionId: SessionId
  readonly before: InputState
  readonly draft?: DraftSnapshot
  readonly append: boolean
  readonly targetSeq: number
  readonly persistDraft?: () => void
}

export function createClosingNoteSaver({ ctx, notes, signal }: ClosingNoteSaverDeps) {
  const inFlight = new Set<string>()

  async function save(request: ClosingNoteSaveRequest): Promise<boolean> {
    const { sessionId, before, append, targetSeq } = request
    if (inFlight.has(sessionId)) return false
    const composer = resolveComposer(ctx, sessionId)
    if (composer === undefined || !composerOpen(ctx, composer)
      || !sameDraft(before, composer.input.state.getSnapshot())) return false
    const draft = request.draft ?? composer.input.draftSnapshot
    inFlight.add(sessionId)
    try {
      const attachments = composer.conversation.resolveDraftAttachments(before.attachmentIds)
      if (attachments.length !== before.attachmentIds.length) {
        throw new Error('Closing note draft attachment is unavailable')
      }
      const media = await storeMedia(attachments)
      let committed = false
      try {
        await withNoteLock(sessionId, () => {
          const latest = composer.input.state.getSnapshot()
          const session = composer.binding.session.getSnapshot()
          if (signal.aborted || !composerOpen(ctx, composer) || !sameDraft(before, latest)
            || session.pendingSubmissions.length > 0) return
          const existing = notes.decode(notes.read(sessionId))
          if (existing === null && (append || session.running || latest.queue.length > 0)) return
          notes.append(sessionId, {
            ...draft,
            endSeq: Math.max(targetSeq, existing?.endSeq ?? 0),
            attachments: media,
          })
          committed = true
          composer.input.setDraft('')
          if (request.persistDraft !== undefined) request.persistDraft()
          else composer.input.persistCurrentDraft?.()
          for (const attachment of attachments) composer.input.removeAttachment(attachment.id)
          composer.conversation.releaseDraftAttachments(attachments)
        })
      } finally {
        if (!committed) await removeMedia(media)
      }
      return committed
    } finally {
      inFlight.delete(sessionId)
    }
  }

  return { save, busy: (sessionId: SessionId) => inFlight.has(sessionId) }
}

export type ClosingNoteSaver = ReturnType<typeof createClosingNoteSaver>
