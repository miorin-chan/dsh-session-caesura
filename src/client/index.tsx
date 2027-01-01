import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from '@miorin/dsh-client-micro-ui/portal'
import { mountPluginStyle } from '@miorin/dsh-client-micro-ui/style'
// DSH 0.2.2-rc.5 shares these exports from @deepseek-ai/dsh-client-ui-primitives src/index.ts.
import {
  IconCheckOutlineRegular, IconCopyOutlineRegular, IconSendOutlineRegular, Tooltip, UserMessageBubble,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { matchLeadingCommand } from '@miorin/dsh-client-micro-ui/slash-command'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatSnapshot } from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { canSaveDraft, createNoteStore, emptyComposer, hasDraft, sameDraft, type ClosingNote } from '../lib/notes.js'
import { CLOSING_NOTE_COMMAND, createClosingNoteCommand } from './commands.js'
import { beginNoteExit, NoteAction, NoteTime, RestIcon, UndoIcon, styles, useNoteCopy } from './appearance.js'
import {
  captureNoteRecipient, composerOpen, NoteRecipientChanged, resolveComposer, restoreDraft, sendNote, sessionReady, withNoteLock,
} from './composer.js'
import { ComposerKeyboardFrame, observePrimaryModifier, primaryModifier, useComposerSaveAnchor } from './keyboard.js'
import { removeMedia, requireMedia } from './media.js'
import { NoteMedia } from './note-media.js'
import { labels } from './labels.js'
import { createClosingNoteSaver } from './save.js'
import { useRestTooltipHandoff } from './tooltip.js'

const namespace = 'dsh-session-caesura'
const frameSlot = 'conversation.hero.frame'
const inputSlot = 'conversation.input.right'
const tailSlot = 'conversation.chat.turnTail'

export const inject = ['slots', 'locale', 'sessions', 'conversation'] satisfies (keyof Context)[]
export type PluginContext = Pick<Context, (typeof inject)[number] | 'effect' | 'get' | 'inject'>

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'dsh-session-caesura': keyof typeof labels.en
  }
}

type ComposerProps = PropsRuntime<typeof inputSlot> & PropsLocale<typeof namespace>
type TailProps = PropsRuntime<typeof tailSlot> & PropsLocale<typeof namespace> & PropsRenderFactories
type ActionError = 'rewindFailed' | 'sendFailed' | 'sendTargetChanged'

function ClosingNoteCommandIcon({ size = 16 }: { size?: number }) {
  return <RestIcon size={size} />
}

export function apply(ctx: PluginContext): void {
  ctx.effect(() => ctx.locale.register(namespace, labels), `${namespace}: locale`)
  const notes = createNoteStore(() => window.localStorage, window)
  const lifetime = new AbortController()
  const saver = createClosingNoteSaver({ ctx, notes, signal: lifetime.signal })
  const commandText = ctx.locale.bind(namespace)
  const command = createClosingNoteCommand({
    ctx, notes, saver, signal: lifetime.signal,
    t: key => commandText(key),
    icon: ClosingNoteCommandIcon,
  })
  const commandInject = ['inputTriggers'] satisfies (keyof Context)[]
  type CommandContext = Pick<Context, (typeof commandInject)[number] | 'effect'>
  const commandFiber = ctx.inject?.(commandInject, (scope: CommandContext) => {
    const dispose = command.register(scope.inputTriggers)
    scope.effect?.(() => dispose, `${namespace}: command`)
  })
  ctx.effect(() => () => {
    lifetime.abort()
    notes.dispose()
    void commandFiber?.dispose?.()
  }, `${namespace}: stores and command`)
  ctx.effect(() => {
    const unmountStyle = mountPluginStyle(namespace, styles)
    const chatText = ctx.locale.bind('chat')
    const unregisterFrame = ctx.slots.inject(frameSlot, () => ctx.slots.register({
      // Private saves must be decided outside default-order send handlers, regardless of load order.
      name: frameSlot, id: namespace, order: -10,
    }, ComposerKeyboardFrame))
    const unregisterInput = ctx.slots.inject(inputSlot, () => ctx.slots.register({
      name: inputSlot, id: namespace, locale: namespace,
    }, SaveButton))
    const unregisterTail = ctx.slots.inject(tailSlot, () => ctx.slots.register({
      name: tailSlot, id: namespace, locale: namespace, order: 1100,
    }, NoteAtTurnEnd))
    return () => {
      unregisterTail()
      unregisterInput()
      unregisterFrame()
      unmountStyle()
    }

    function useNote(sessionId: string) {
      const subscribe = useCallback((listener: () => void) => notes.subscribe(sessionId, listener), [sessionId])
      const getSnapshot = useCallback(() => notes.read(sessionId), [sessionId])
      const raw = useSyncExternalStore(subscribe, getSnapshot)
      const note = useMemo(() => notes.decode(raw), [raw])
      return { note, raw }
    }

    function useComposerBlocked(sessionId: ComposerProps['sessionId']): boolean {
      const block = ctx.conversation.blocks.storeFor(sessionId)
      return useSyncExternalStore(block.subscribe, block.getSnapshot) !== undefined
    }

    function SaveButton({ sessionId, inputActions, t, useAccess, useChat, useInput, useProjection, useSession }: ComposerProps) {
      const endSeq = useChat(({ timeline }: ChatSnapshot) => {
        const lastTurn = timeline.turnOrder.at(-1)
        return lastTurn === undefined ? undefined : timeline.turns.get(lastTurn)?.end?.seq
      })
      const { note } = useNote(sessionId)
      const append = note !== null
      const targetSeq = endSeq ?? note?.endSeq
      const running = useSession((state: SessionSnapshot) => state.running)
      const ready = useSession(sessionReady)
      const blocked = useComposerBlocked(sessionId)
      const allowed = useAccess('session/prompt')
      const input = useInput((state: InputState) => state)
      const canContinue = useProjection('conversationContinuation') != null
      const [saving, setSaving] = useState<string | null>(null)
      const active = useRef(false)
      const [feedback, setFeedback] = useState<{ sessionId: string; failedDraft?: InputState } | null>(null)
      const [modHeld, resetModHeld] = useModHeld()
      const available = targetSeq !== undefined && ready && !blocked && allowed && canSaveDraft(input)
        && (append || (!running && input.queue.length === 0))
      const directCandidate = input.phase === 'plain' && matchLeadingCommand(input.draft, CLOSING_NOTE_COMMAND) !== undefined
      const slashInput = input.phase !== 'plain' || input.draft.trimStart().startsWith('/')
      const save = useCallback(() => {
        if (!available || targetSeq === undefined || active.current || saver.busy(sessionId)) return
        const composer = resolveComposer(ctx, sessionId)
        if (composer === undefined || !composerOpen(ctx, composer) || !sameDraft(input, composer.input.state.getSnapshot())) return
        active.current = true
        setSaving(sessionId)
        setFeedback(null)
        void saver.save({
          sessionId,
          before: input,
          append,
          targetSeq,
          persistDraft: () => inputActions.persistDraft(),
        }).then(committed => {
          if (committed) setFeedback({ sessionId })
        }, () => setFeedback({ sessionId, failedDraft: input })).finally(() => {
          active.current = false
          setSaving(null)
        })
      }, [append, available, input, inputActions, saver, sessionId, targetSeq])
      const claimCommand = useCallback((composing = false) => saver.busy(sessionId)
        || (!composing && command.takeDirect(sessionId)) || directCandidate, [sessionId, directCandidate])
      const nativeAction = running ? blocked || !hasDraft(input) : !hasDraft(input) && (canContinue || input.queue.length > 0)
      const showRest = append
        ? allowed && !nativeAction && input.phase !== 'sending'
        : !slashInput && available && (modHeld || saving === sessionId)
      const { anchor, card } = useComposerSaveAnchor({
        append: append && !slashInput, nativeAction, save, claimCommand,
        intercept: directCandidate || (!slashInput && (append ? showRest && hasDraft(input) : available)),
      })
      const restButton = useRef<HTMLButtonElement>(null)
      const currentFeedback = feedback?.sessionId === sessionId ? feedback : null
      const saveFailed = currentFeedback?.failedDraft !== undefined && sameDraft(currentFeedback.failedDraft, input)
      const label = t(append ? 'append' : 'save')
      const restDisabled = !available || saving === sessionId
      const restTooltip = useRestTooltipHandoff({ card, anchor, restButton, showRest, restDisabled, append, label })
      return <>
        <span ref={anchor} data-dsh-cn-anchor="" hidden />
        {card !== null && createPortal(<>
          {showRest && <Tooltip label={label} side="top" delayMs={restTooltip.delayMs} disabled={restDisabled} portal>
            <button ref={restButton} type="button" className="dsh-cn-save" data-dsh-session-caesura-save=""
              data-append={append || undefined} disabled={restDisabled} aria-busy={saving === sessionId || undefined}
              aria-label={label} onPointerEnter={restTooltip.onPointerEnter} onPointerLeave={restTooltip.onPointerLeave}
              onMouseDown={event => event.preventDefault()} onClick={event => {
                restTooltip.onActivate()
                if (card.querySelector('[data-composer-composing]') !== null) return
                if (!append && event.detail > 0 && !primaryModifier(event)) {
                  resetModHeld()
                  return
                }
                if (event.detail === 0) card.querySelector<HTMLElement>('[data-composer-input]')?.focus()
                if (!claimCommand()) save()
              }}><RestIcon size={24} /></button>
          </Tooltip>}
          {saveFailed && <span role="alert" className="dsh-cn-save-error">{t('saveFailed')}</span>}
          <span role="status" className="dsh-cn-sr">{currentFeedback !== null && currentFeedback.failedDraft === undefined ? t('saved') : ''}</span>
        </>, card)}
      </>
    }

    function NoteAtTurnEnd(props: TailProps) {
      const { note, raw } = useNote(props.sessionId)
      if (note === null || raw === null || props.turn.end?.seq !== note.endSeq) return null
      return <SendableNote key={raw} {...props} note={note} raw={raw} />
    }

    function SendableNote({ note, raw, sessionId, inputActions, t, useInput, useAccess, useSession, renderFactorySlot }: TailProps
      & { note: ClosingNote; raw: string }) {
      const input = useInput((state: InputState) => state)
      const allowed = useAccess('session/prompt')
      const canUpload = useAccess('fileUploads/upload')
      const ready = useSession(sessionReady)
      const blocked = useComposerBlocked(sessionId)
      const available = allowed && ready && !blocked && emptyComposer(input) && (canUpload || note.attachments.length === 0)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState<ActionError | null>(null)
      const active = useRef(false)
      async function act(request: { action: 'rewind' } | { action: 'send'; card: HTMLElement; keyboard: boolean }): Promise<void> {
        const { action } = request
        if (!available || active.current) return
        const composer = resolveComposer(ctx, sessionId)
        const needsUpload = note.attachments.length > 0
        if (composer === undefined || !composerOpen(ctx, composer, needsUpload)) return
        active.current = true
        setBusy(true)
        setError(null)
        let exit: ReturnType<typeof beginNoteExit> | undefined
        let submitted = false
        try {
          const checkRecipient = action === 'send' ? captureNoteRecipient(ctx, sessionId) : undefined
          const assertCurrent = () => {
            lifetime.signal.throwIfAborted()
            checkRecipient?.()
            if (notes.read(sessionId) !== raw || !composerOpen(ctx, composer, needsUpload)
              || !emptyComposer(composer.input.state.getSnapshot()) || (request.action === 'send' && !request.card.isConnected)) {
              throw new Error('Closing note composer is unavailable')
            }
          }
          if (request.action === 'send') exit = beginNoteExit(request.card)
          const consumed = await withNoteLock(sessionId, async () => {
            assertCurrent()
            const files = await requireMedia(note.attachments)
            assertCurrent()
            if (action === 'send') {
              await sendNote(ctx, composer, note, files, lifetime.signal, assertCurrent)
              submitted = true
            } else {
              if (!restoreDraft(composer, note, files)) throw new Error('Closing note draft could not be restored')
              inputActions.persistDraft()
            }
            return notes.remove(sessionId, raw, exit?.finished)
          })
          if (consumed === 'blocked') composer.input.notify('error', t('cleanupFailed'))
          if (consumed === 'changed') return
          // A newer local note can still reference the same files. Delete only after a successful comparison and removal.
          if (consumed === 'removed') void removeMedia(note.attachments).catch(() => {})
          await exit?.finished
          if (request.action === 'rewind' || (request.keyboard && exit?.displacedFocus() && composerOpen(ctx, composer))) {
            composer.input.focus()
          }
        } catch (cause) {
          if (!submitted) {
            exit?.restore()
            if (!lifetime.signal.aborted) setError(cause instanceof NoteRecipientChanged ? 'sendTargetChanged'
              : action === 'send' ? 'sendFailed' : 'rewindFailed')
          }
        } finally {
          active.current = false
          setBusy(false)
        }
      }
      return <NoteCard text={note.text} t={t} canSend={available && !busy} error={error}
        time={note.savedAt !== undefined && <NoteTime savedAt={note.savedAt} t={chatText} />}
        media={note.attachments.length > 0 && <NoteMedia attachments={note.attachments} t={t} renderFactorySlot={renderFactorySlot} />}
        onRewind={() => { void act({ action: 'rewind' }) }}
        onSend={(card, keyboard) => { void act({ action: 'send', card, keyboard }) }} />
    }
  }, `${namespace}: composer and turn tail`)
}

function useModHeld(): readonly [boolean, () => void] {
  const [held, setHeld] = useState(false)
  const resetRef = useRef(() => setHeld(false))
  useEffect(() => {
    const observer = observePrimaryModifier(setHeld)
    resetRef.current = observer.reset
    return () => {
      observer.dispose()
      resetRef.current = () => setHeld(false)
    }
  }, [])
  return [held, useCallback(() => resetRef.current(), [])] as const
}

function NoteCard({ text, t, canSend, error, time, media, onRewind, onSend }: {
  text: string
  t: TailProps['t']
  canSend: boolean
  error: ActionError | null
  time: ReactNode
  media: ReactNode
  onRewind: () => void
  onSend: (card: HTMLElement, keyboard: boolean) => void
}) {
  const card = useRef<HTMLElement>(null)
  const { status, copy } = useNoteCopy(text)
  const hint = canSend ? undefined : t('emptyDraft')
  const hasError = status === 'copyFailed' || error !== null
  // Keep tooltips clear of visible error feedback below the toolbar.
  const tooltipSide = hasError ? 'top' : 'bottom'
  return (
    <section ref={card} className="dsh-cn-note" data-dsh-session-caesura aria-label={t('title')}>
      <div className="dsh-cn-title"><RestIcon size={15} />{t('title')}</div>
      {/* Pass the literal draft so quote rendering cannot collapse saved paragraph breaks. */}
      <div className="dsh-cn-stack">
        {media}
        {text.trim() !== '' && <UserMessageBubble>{text}</UserMessageBubble>}
      </div>
      <div className="dsh-cn-actions" data-clock="start">
        {time}
        {text.trim() !== '' && <NoteAction label={t(status === 'copied' ? 'copied' : 'copy')} tooltipSide={tooltipSide} onClick={() => { void copy() }}>
          {status === 'copied' ? <IconCheckOutlineRegular /> : <IconCopyOutlineRegular />}
        </NoteAction>}
        <NoteAction label={t('rewind')} unavailableReason={hint} tooltipSide={tooltipSide} onClick={onRewind}><UndoIcon /></NoteAction>
        <NoteAction label={t('send')} unavailableReason={hint} tooltipSide={tooltipSide} onClick={event => {
          if (card.current !== null) onSend(card.current, event.detail === 0)
        }}>
          <IconSendOutlineRegular />
        </NoteAction>
      </div>
      <span className={hasError ? 'dsh-cn-status' : 'dsh-cn-sr'} role="status">
        {error !== null ? t(error) : status === 'ready' ? '' : t(status)}
      </span>
    </section>
  )
}
