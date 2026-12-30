import type { Context } from '@deepseek-ai/cordis'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  ComposerAttachment, ConversationController, DraftInput, DraftSnapshot, SessionInput,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { formatQuoteText } from '@deepseek-ai/dsh-client-ui-primitives'
import { emptyComposer, type ClosingNote } from '../lib/notes.js'
import type { PluginContext } from './index.js'

type DraftToken = { readonly kind: 'text'; text: string } | { readonly kind: 'quote'; readonly text: string }
interface DraftSpan {
  readonly offset: number
  readonly length: number
  readonly token: DraftToken
}

const QUOTE_SEPARATOR = '\n\n'

function pushTokenText(tokens: DraftToken[], text: string): void {
  if (text === '') return
  const last = tokens.at(-1)
  if (last?.kind === 'text') last.text += text
  else tokens.push({ kind: 'text', text })
}

function normalizeQuoteBoundaries(tokens: DraftToken[]): DraftToken[] {
  const normalized: DraftToken[] = []
  for (const token of tokens) {
    if (token.kind === 'text') {
      pushTokenText(normalized, token.text)
      continue
    }
    const previous = normalized.at(-1)
    if (previous?.kind === 'text') {
      previous.text = previous.text.trimEnd()
      if (previous.text !== '') previous.text += QUOTE_SEPARATOR
      else normalized.pop()
    }
    if (normalized.at(-1)?.kind === 'quote') {
      normalized.push({ kind: 'text', text: QUOTE_SEPARATOR })
    }
    normalized.push(token)
  }
  for (let index = 0; index < normalized.length; index++) {
    const token = normalized[index]
    if (token?.kind !== 'quote') continue
    const next = normalized[index + 1]
    if (next?.kind !== 'text') continue
    if (next.text === QUOTE_SEPARATOR && normalized[index + 2]?.kind === 'quote') continue
    next.text = next.text.trimStart()
    if (next.text !== '') next.text = `${QUOTE_SEPARATOR}${next.text}`
  }
  return normalized.filter(token => token.kind === 'quote' || token.text !== '')
}

/**
 * Serialize a saved draft through the active session's reference codecs and format quotes as Markdown.
 * Matches @deepseek-ai/dsh-client-ui-conversation 0.2.2-rc.5 prompt serialization (MIT, docs/dsh-ui-MIT.txt).
 */
export function serializeDraftPrompt(
  draft: Pick<DraftSnapshot, 'text' | 'references' | 'quotes'>,
  serializeReference: (source: string, ref: string) => Promise<string>,
): string | Promise<string> {
  const build = (references: readonly DraftSpan[]): string => {
    const spans = [
      ...references,
      ...(draft.quotes ?? []).map(quote => ({
        offset: quote.offset,
        length: quote.length,
        token: { kind: 'quote' as const, text: quote.text },
      })),
    ].sort((a, b) => a.offset - b.offset)
    const tokens: DraftToken[] = []
    let cursor = 0
    for (const span of spans) {
      pushTokenText(tokens, draft.text.slice(cursor, span.offset))
      if (span.token.kind === 'text') pushTokenText(tokens, span.token.text)
      else tokens.push(span.token)
      cursor = span.offset + span.length
    }
    pushTokenText(tokens, draft.text.slice(cursor))
    const first = tokens[0]
    if (first?.kind === 'text') first.text = first.text.trimStart()
    const last = tokens.at(-1)
    if (last?.kind === 'text') last.text = last.text.trimEnd()
    return normalizeQuoteBoundaries(tokens)
      .map(token => (token.kind === 'quote' ? formatQuoteText(token.text) : token.text))
      .join('')
  }
  if (draft.references.length === 0) return build([])
  return Promise.all(draft.references.map(async reference => ({
    offset: reference.offset,
    length: reference.length,
    token: { kind: 'text' as const, text: await serializeReference(reference.source, reference.ref) },
  }))).then(build)
}

type SessionId = SessionSnapshot['sessionId']

// The 0.2.2-rc.5 slot props expose the clipboard projection and runtime ids.
// Read and restore the semantic document through the same SessionInputShell
// used by native workspace transfer. No editor, upload, or submission override.
export interface SemanticInput extends SessionInput {
  readonly draftSnapshot: DraftSnapshot
  setDraft(draft: DraftInput): void
  /** Flush the semantic draft through the mounted composer's persistence writer. */
  persistCurrentDraft?(): void
}

export function resolveComposer(ctx: PluginContext, sessionId: SessionId) {
  const binding = ctx.sessions.binding(sessionId)
  if (binding === undefined) return undefined
  const conversation = ctx.conversation as ConversationController
  const input = conversation.input.for(binding.ctx)
  if (!('draftSnapshot' in input)) return undefined
  return { binding, conversation, input: input as SemanticInput }
}

type Composer = NonNullable<ReturnType<typeof resolveComposer>>

interface RemoteAccessLike {
  source(kind: string, id: string, action: string): { getSnapshot(): boolean }
}

export function sessionReady(state: SessionSnapshot): boolean {
  return state.openState === 'open' && !state.removed && state.subagent === null && !state.inbox.hasUnsettled
}

export function composerOpen(ctx: PluginContext, { binding, conversation }: Composer, needsUpload = false): boolean {
  const { sessionId, session } = binding
  if (ctx.sessions.binding(sessionId) !== binding || !sessionReady(session.getSnapshot())
    || conversation.blocks.storeFor(sessionId).getSnapshot() !== undefined) return false
  const access = ctx.get('remoteAccess') as RemoteAccessLike | undefined
  if (access === undefined) return true
  try {
    return access.source('session', sessionId, 'session/prompt').getSnapshot() === true
      && (!needsUpload || access.source('session', sessionId, 'fileUploads/upload').getSnapshot() === true)
  } catch {
    return false
  }
}

// Web Locks also cover other tabs. Without them, still serialize remounts and duplicate views in this page.
const changes = new Map<string, Promise<void>>()

export function withNoteLock<T>(sessionId: string, change: () => T | Promise<T>): Promise<T> {
  if (navigator.locks !== undefined) return navigator.locks.request(`dsh.closing-note.${sessionId}`, change)
  const result = (changes.get(sessionId) ?? Promise.resolve()).then(change)
  const release = () => { if (changes.get(sessionId) === pending) changes.delete(sessionId) }
  const pending = result.then(release, release)
  changes.set(sessionId, pending)
  return result
}

interface AcpActiveSession {
  getSnapshot(): {
    readonly view: 'none' | 'hero' | 'conversation'
    readonly conversationId?: string
    readonly profileId?: string
    readonly acpSessionId?: string
  }
}

export class NoteRecipientChanged extends Error {}

/** The DSH session id can stay the same across an ACP takeover. Capture before reading local files. */
export function captureNoteRecipient(ctx: PluginContext, sessionId: SessionId): () => void {
  const current = () => {
    const active = (ctx.get('acpActiveSession') as AcpActiveSession | undefined)?.getSnapshot()
    return active?.view === 'conversation' && active.conversationId === sessionId ? active : undefined
  }
  const original = current()
  return () => {
    const next = current()
    if (next?.conversationId !== original?.conversationId || next?.profileId !== original?.profileId
      || next?.acpSessionId !== original?.acpSessionId) throw new NoteRecipientChanged('Closing note recipient changed')
  }
}

export function restoreDraft(composer: Composer, note: ClosingNote, files: readonly File[]): boolean {
  const { binding, conversation, input } = composer
  if (!emptyComposer(input.state.getSnapshot())) return false
  const attachments = files.length === 0 ? [] : conversation.createDrafts(binding.sessionId, files, true)
  let restored = false
  try {
    if (!input.addAttachments(attachments.map(attachment => attachment.id))) return false
    input.setDraft(note)
    restored = true
    return true
  } finally {
    if (!restored) {
      for (const attachment of attachments) input.removeAttachment(attachment.id)
      conversation.releaseDraftAttachments(attachments)
    }
  }
}

interface ReferenceSerializers {
  sessionOf(scope: Context): {
    serializeReference(source: string, ref: string, signal: AbortSignal): Promise<string>
  } | undefined
}

export async function sendNote(ctx: PluginContext, composer: Composer, note: ClosingNote, files: readonly File[],
  signal: AbortSignal, assertCurrent: () => void): Promise<void> {
  const { binding, conversation } = composer
  const triggers = ctx.get('inputTriggers') as ReferenceSerializers | undefined
  const serializers = triggers?.sessionOf(binding.ctx)
  const text = await serializeDraftPrompt(note, (source, ref) => {
    if (serializers === undefined) throw new Error('Closing note reference serializer is unavailable')
    return serializers.serializeReference(source, ref, signal)
  })
  assertCurrent()
  if (text === '' && files.length === 0) throw new Error('Closing note cannot be sent')
  const attachments = files.length === 0 ? [] : conversation.createDrafts(binding.sessionId, files, true)
  try {
    await waitForUploads(conversation, attachments, signal)
    assertCurrent()
    // The Host may accept before the response returns. A late transport error cannot revoke ownership.
    await new Promise<void>((accept, reject) => {
      conversation.sendSession(binding.session, text, attachments.map(item => item.id), 'queue', signal, accept)
        .then(result => result.kind === 'success' ? accept() : reject(new Error('Closing note submission failed')), reject)
    })
  } catch (error) {
    conversation.releaseDraftAttachments(attachments)
    throw error
  }
}

function waitForUploads(conversation: ConversationController, attachments: readonly ComposerAttachment[], signal: AbortSignal): Promise<void> {
  if (attachments.length === 0) return Promise.resolve()
  const uploads = conversation.fileUploads
  return new Promise((resolve, reject) => {
    const finish = () => {
      unsubscribe()
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = () => { finish(); reject(signal.reason) }
    const check = () => {
      const snapshot = uploads.getSnapshot()
      const states = attachments.map(attachment => snapshot[attachment.id]?.status)
      if (states.some(state => state === 'error' || state === undefined)) {
        finish()
        reject(new Error('Closing note attachment upload failed'))
      } else if (states.every(state => state === 'ready')) {
        finish()
        resolve()
      }
    }
    const unsubscribe = uploads.subscribe(check)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    else check()
  })
}
