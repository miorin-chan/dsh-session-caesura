import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, MouseEvent, PropsWithChildren } from 'react'
import { isDarwinDesktop } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  isComposingEvent,
  isPrimaryModifier,
  observePrimaryModifier as observeSharedPrimaryModifier,
} from '@miorin/dsh-client-micro-ui/keyboard'
import { findNativePrimaryButton } from './tooltip.js'

interface SaveAction {
  readonly anchor: HTMLElement
  readonly append: boolean
  readonly nativeAction: boolean
  save(): void
  claimCommand(composing: boolean): boolean
}

type AttachSaveAction = (card: HTMLElement, action: SaveAction) => () => void
const ComposerSaveActions = createContext<AttachSaveAction | null>(null)

// @deepseek-ai/dsh-client-ui-conversation 0.2.2-rc.5 exposes these DOM markers
// in InputBar and ComposerContentEditable. Its keymap keeps a 10 ms IME guard.
// @deepseek-ai/dsh-client-ui-input-trigger 0.2.2-rc.5 MenuView describes
// the highlighted candidate that InputTriggerController gives Enter priority.
const composerCard = '[data-composer-card]'
const composerEditor = '[data-composer-input][contenteditable="true"]'
const highlightedCandidate = '[data-trigger-menu] [role="listbox"][aria-activedescendant]'
const hiddenRegion = '[hidden], [inert]'

export type ModifierEvent = Pick<globalThis.KeyboardEvent | globalThis.MouseEvent, 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'> & {
  readonly type?: string
  readonly key?: string
  getModifierState?(keyArg: string): boolean
}

export function primaryModifier(event: ModifierEvent): boolean {
  return isPrimaryModifier(event, { isDarwinDesktop })
}

export function observePrimaryModifier(onChange: (held: boolean) => void) {
  return observeSharedPrimaryModifier(onChange, { isDarwinDesktop })
}

export function ComposerKeyboardFrame({ children }: PropsWithChildren) {
  const [actions] = useState(() => new WeakMap<Element, SaveAction>())
  const compositionEnd = useRef<{ target: EventTarget; time: number } | null>(null)
  const attach = useCallback<AttachSaveAction>((card, action) => {
    actions.set(card, action)
    return () => { if (actions.get(card) === action) actions.delete(card) }
  }, [actions])

  function handleSend(event: KeyboardEvent<HTMLDivElement> | MouseEvent<HTMLDivElement>, target: HTMLElement): void {
    if (event.defaultPrevented || !event.currentTarget.contains(target)) return
    const card = target.closest<HTMLElement>(composerCard)
    if (card === null) return
    const action = actions.get(card)
    if (action === undefined || !card.contains(action.anchor) || card.closest(hiddenRegion) !== null) return
    if (target.matches(composerEditor)) {
      const ended = compositionEnd.current
      if (card.querySelector(highlightedCandidate) !== null || target.hasAttribute('data-composer-composing')
        || (ended?.target === target && Date.now() - ended.time < 10)) return
      if (card.hasAttribute('data-composer-expanded') && !primaryModifier(event)) return
    } else if (target !== findNativePrimaryButton(card) || (action.nativeAction && !target.hasAttribute('data-acp-primary'))) return
    const composing = card.querySelector('[data-composer-composing]') !== null
    const claimed = action.claimCommand(composing)
    // Recording hides the standard controls. Existing notes still own Send in that composer.
    if (!claimed && !action.append && (!primaryModifier(event) || action.anchor.parentElement?.closest(hiddenRegion) != null)) return
    event.preventDefault()
    event.stopPropagation()
    if (!claimed && !composing) action.save()
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const target = event.target
    if (!(target instanceof HTMLElement) || target !== target.ownerDocument.activeElement
      || (event.key !== 'Enter' && !(event.key === ' ' && target instanceof HTMLButtonElement))
      || (event.metaKey && event.ctrlKey) || event.altKey || event.shiftKey || event.getModifierState('AltGraph')
      || event.repeat || isComposingEvent(event)) return
    handleSend(event, target)
  }

  function onClick(event: MouseEvent<HTMLDivElement>): void {
    // Both SVG descendants and keyboard-generated clicks activate the actual portaled button.
    const button = event.target instanceof Element ? event.target.closest('button') : null
    if (button !== null) handleSend(event, button)
  }

  return (
    <ComposerSaveActions.Provider value={attach}>
      <div style={{ display: 'contents' }} data-dsh-session-caesura-frame
        onCompositionEndCapture={event => { compositionEnd.current = { target: event.target, time: Date.now() } }}
        onKeyDownCapture={onKeyDown} onClickCapture={onClick}>
        {children}
      </div>
    </ComposerSaveActions.Provider>
  )
}

/** Address both the composer event frame and the card that positions the rest. */
export function useComposerSaveAnchor({ append, nativeAction, intercept, save, claimCommand }:
  Omit<SaveAction, 'anchor'> & { intercept: boolean }) {
  const attach = useContext(ComposerSaveActions)
  const anchor = useRef<HTMLSpanElement>(null)
  const [card, setCard] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => { setCard(anchor.current?.closest<HTMLElement>(composerCard) ?? null) }, [])
  useLayoutEffect(() => {
    const marker = anchor.current
    if (intercept && attach !== null && marker !== null && card !== null) {
      return attach(card, { anchor: marker, append, nativeAction, save, claimCommand })
    }
  }, [append, attach, card, claimCommand, intercept, nativeAction, save])
  return { anchor, card }
}
