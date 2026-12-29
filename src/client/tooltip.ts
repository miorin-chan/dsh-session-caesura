import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

export const NATIVE_TIP_LABEL = 'data-dsh-session-caesura-tip'
export const NATIVE_TIP_HIDDEN = 'data-dsh-session-caesura-tip-hidden'
export const TOOLTIP_DELAY_MS = 500

// Matches @deepseek-ai/dsh-client-ui-conversation InputBar.tsx primary button
// (same structural selector used by appearance.tsx to hide it in append mode).
const nativePrimarySelector = ':scope > div > div > button[aria-busy="false"]'
const restButtonSelector = '[data-dsh-session-caesura-save]'

function safeMatches(element: Element | null, selector: string): boolean {
  if (element === null || typeof element.matches !== 'function') return false
  try {
    return element.matches(selector)
  } catch {
    return false
  }
}

function isButtonVisible(button: Element): boolean {
  const view = button.ownerDocument?.defaultView
  if (view === null || view === undefined || typeof view.getComputedStyle !== 'function') return true
  const style = view.getComputedStyle(button)
  return style.visibility !== 'hidden' && style.display !== 'none'
}

function isRestHiddenByActivity(anchor: HTMLSpanElement | null, append: boolean): boolean {
  // The anchor span itself carries `hidden`; check its ancestors (e.g. standardControls hidden during voice recording).
  if (append || anchor === null) return false
  const parent = anchor.parentElement
  return parent !== null && parent !== undefined && typeof parent.closest === 'function'
    && parent.closest('[hidden], [inert]') !== null
}

function matchesTooltipAnchor(tip: HTMLElement, anchor: DOMRect): boolean {
  if (tip.style?.visibility === 'hidden') {
    const left = Number.parseFloat(tip.style.left)
    const top = Number.parseFloat(tip.style.top)
    return Number.isFinite(left) && Number.isFinite(top)
      && Math.abs(left - anchor.left) <= 2 && Math.abs(top - anchor.top) <= 2
  }
  if (typeof tip.getBoundingClientRect !== 'function') return true
  const rect = tip.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) return false
  return rect.right >= anchor.left - 24 && rect.left <= anchor.right + 24
    && rect.bottom >= anchor.top - 24 && rect.top <= anchor.bottom + 24
}

export function findNativePrimaryButton(card: HTMLElement): HTMLButtonElement | null {
  // A portaled ACP send button replaces the native one but leaves the latter in the DOM.
  return card.querySelector<HTMLButtonElement>('button[data-acp-primary][aria-busy="false"]')
    ?? card.querySelector<HTMLButtonElement>(nativePrimarySelector)
}

export function findNativePrimaryTooltip(doc: Document, nativeButton: HTMLButtonElement): HTMLElement | null {
  const body = doc.body
  if (body === null || body === undefined || typeof body.querySelectorAll !== 'function') return null
  const expectedLabel = nativeButton.getAttribute('aria-label')
  if (!expectedLabel) return null
  const anchor = typeof nativeButton.getBoundingClientRect === 'function'
    ? nativeButton.getBoundingClientRect() : null
  const hasAnchorRect = anchor !== null && (anchor.width > 0 || anchor.height > 0)
  for (const tip of body.querySelectorAll<HTMLElement>(':scope > [role="tooltip"][data-portal]:not([data-pinned])')) {
    const labelSpan = tip.firstElementChild
    if (labelSpan === null || labelSpan.textContent !== expectedLabel) continue
    if (!hasAnchorRect || matchesTooltipAnchor(tip, anchor)) return tip
  }
  return null
}

function dispatchMousePointer(
  target: EventTarget,
  type: 'pointerover' | 'pointerout',
  relatedTarget: EventTarget | null,
  point?: { readonly x: number; readonly y: number } | null,
): void {
  if (typeof PointerEvent !== 'function' || typeof target.dispatchEvent !== 'function') return
  target.dispatchEvent(new PointerEvent(type, {
    bubbles: true,
    cancelable: false,
    pointerType: 'mouse',
    relatedTarget,
    ...(point != null ? { clientX: point.x, clientY: point.y } : {}),
  }))
}

function pointInsideRect(point: { readonly x: number; readonly y: number }, rect: DOMRect): boolean {
  return point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom
}

interface RestTooltipHandoffInput {
  readonly card: HTMLElement | null
  readonly anchor: RefObject<HTMLSpanElement | null>
  readonly restButton: RefObject<HTMLButtonElement | null>
  readonly showRest: boolean
  readonly restDisabled: boolean
  readonly append: boolean
  readonly label: string
}

/**
 * Keep the send-slot tooltip aligned across transitions between the native
 * primary button and the portaled rest button, including stationary-pointer
 * handoff and keyboard focus preserved on the underlying native button.
 */
export function useRestTooltipHandoff({
  card, anchor, restButton, showRest, restDisabled, append, label,
}: RestTooltipHandoffInput) {
  const [instantTooltip, setInstantTooltip] = useState(false)
  const nativeHovered = useRef(false)
  const restHovered = useRef(false)
  const lastPointer = useRef<{ x: number; y: number } | null>(null)
  const pendingInstant = useRef(false)
  const prevVisible = useRef(false)
  const taggedNativeTip = useRef<HTMLElement | null>(null)

  const clearNativeTip = () => {
    const tip = taggedNativeTip.current
    if (tip === null) return
    tip.removeAttribute(NATIVE_TIP_LABEL)
    tip.removeAttribute(NATIVE_TIP_HIDDEN)
    taggedNativeTip.current = null
  }

  const syncFocusedNativeTip = (active: boolean) => {
    if (!active || card === null || append || restDisabled) {
      clearNativeTip()
      return
    }
    const doc = card.ownerDocument
    const nativeButton = findNativePrimaryButton(card)
    if (nativeButton === null || doc.activeElement !== nativeButton) {
      clearNativeTip()
      return
    }
    const tip = findNativePrimaryTooltip(doc, nativeButton)
    if (tip === null) {
      clearNativeTip()
      return
    }
    if (taggedNativeTip.current !== null && taggedNativeTip.current !== tip) clearNativeTip()
    if (restHovered.current || safeMatches(restButton.current, ':hover')) {
      tip.removeAttribute(NATIVE_TIP_LABEL)
      tip.setAttribute(NATIVE_TIP_HIDDEN, '')
    } else {
      tip.removeAttribute(NATIVE_TIP_HIDDEN)
      tip.setAttribute(NATIVE_TIP_LABEL, label)
    }
    taggedNativeTip.current = tip
  }

  // Track non-touch pointer hover over the send slot and rest button so
  // transitions while the cursor is stationary know which control was hovered.
  useEffect(() => {
    if (card === null || typeof card.addEventListener !== 'function') return
    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return
      if (event.isTrusted || event.clientX !== 0 || event.clientY !== 0) {
        lastPointer.current = { x: event.clientX, y: event.clientY }
      }
      const target = event.target instanceof Element ? event.target : null
      if (target === null) return
      if (target.closest(restButtonSelector)?.closest('[data-composer-card]') === card) {
        restHovered.current = true
        return
      }
      const nativeButton = findNativePrimaryButton(card)
      if (nativeButton !== null && (target === nativeButton || nativeButton.contains(target))) {
        nativeHovered.current = true
      }
    }
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return
      if (event.isTrusted || event.clientX !== 0 || event.clientY !== 0) {
        lastPointer.current = { x: event.clientX, y: event.clientY }
      }
    }
    const onPointerOut = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return
      const target = event.target instanceof Element ? event.target : null
      const related = event.relatedTarget instanceof Element ? event.relatedTarget : null
      if (target === null) return
      const rest = restButton.current
      if (rest !== null && (target === rest || rest.contains(target))
        && (related === null || (related !== rest && !rest.contains(related)))) {
        restHovered.current = false
      }
      const nativeButton = findNativePrimaryButton(card)
      if (nativeButton !== null && (target === nativeButton || nativeButton.contains(target))
        && (related === null || (related !== nativeButton && !nativeButton.contains(related)))) {
        nativeHovered.current = false
      }
    }
    const controller = new AbortController()
    const { signal } = controller
    card.addEventListener('pointerover', onPointerOver as EventListener, { capture: true, passive: true, signal })
    card.addEventListener('pointermove', onPointerMove as EventListener, { capture: true, passive: true, signal })
    card.addEventListener('pointerout', onPointerOut as EventListener, { capture: true, passive: true, signal })
    return () => {
      controller.abort()
      nativeHovered.current = false
      restHovered.current = false
    }
  }, [card, restButton])

  const restVisible = card !== null && showRest && !isRestHiddenByActivity(anchor.current, append)

  // Step 2 of instant handoff: once Tooltip re-renders with delayMs=0, fire
  // pointerover (relatedTarget=null so React's EnterLeaveEventPlugin always dispatches
  // onPointerEnter) before browser paint so the rest tooltip replaces the native one seamlessly.
  useLayoutEffect(() => {
    if (!pendingInstant.current || !instantTooltip) return
    pendingInstant.current = false
    const rest = restButton.current
    if (!restVisible || restDisabled || rest === null || card === null) return
    restHovered.current = true
    dispatchMousePointer(rest, 'pointerover', null, lastPointer.current)
  }, [card, instantTooltip, restButton, restDisabled, restVisible])

  // Forward and reverse handoff whenever the rest button enters or leaves the send slot.
  useLayoutEffect(() => {
    const wasVisible = prevVisible.current
    prevVisible.current = restVisible

    if (card === null) {
      pendingInstant.current = false
      clearNativeTip()
      return
    }
    const doc = card.ownerDocument
    const nativeButton = findNativePrimaryButton(card)

    if (!wasVisible && restVisible && !restDisabled) {
      const rest = restButton.current
      const wasNativeHovered = nativeButton !== null
        && (nativeHovered.current || safeMatches(nativeButton, ':hover'))
      const nativeTip = nativeButton === null ? null : findNativePrimaryTooltip(doc, nativeButton)

      if (wasNativeHovered && nativeButton !== null && rest !== null) {
        // Withdraw any open or pending native tooltip on the covered send button.
        // Pass relatedTarget=null so React only leaves the native button and does not
        // fire onPointerEnter on rest before delayMs updates to 0.
        nativeHovered.current = false
        dispatchMousePointer(nativeButton, 'pointerout', null, lastPointer.current)
        if (nativeTip !== null) {
          if (instantTooltip) {
            restHovered.current = true
            dispatchMousePointer(rest, 'pointerover', null, lastPointer.current)
          } else {
            pendingInstant.current = true
            setInstantTooltip(true)
          }
        } else {
          restHovered.current = true
          dispatchMousePointer(rest, 'pointerover', null, lastPointer.current)
        }
      }
    }

    if (wasVisible && !restVisible) {
      const wasRestHovered = restHovered.current
      restHovered.current = false
      pendingInstant.current = false
      if (instantTooltip) setInstantTooltip(false)
      clearNativeTip()

      if (wasRestHovered && nativeButton !== null && !nativeButton.disabled && isButtonVisible(nativeButton)) {
        const rect = typeof nativeButton.getBoundingClientRect === 'function'
          ? nativeButton.getBoundingClientRect() : null
        const pointer = lastPointer.current
        const stillOverNative = safeMatches(nativeButton, ':hover')
          || (pointer !== null && rect !== null && (rect.width > 0 || rect.height > 0) && pointInsideRect(pointer, rect))
        if (stillOverNative) {
          nativeHovered.current = true
          dispatchMousePointer(nativeButton, 'pointerover', null, pointer)
        }
      }
    }

    if (restDisabled) {
      pendingInstant.current = false
      if (instantTooltip) setInstantTooltip(false)
    }

    syncFocusedNativeTip(restVisible)
  }, [append, card, instantTooltip, label, restButton, restDisabled, restVisible])

  // Keep a preserved focus tooltip on the underlying native button in sync
  // if it opens or closes while the rest button is covering it.
  useEffect(() => {
    if (!restVisible || append || restDisabled || card === null) {
      clearNativeTip()
      return
    }
    const doc = card.ownerDocument
    const body = doc.body
    const observer = body !== null && body !== undefined && typeof MutationObserver === 'function'
      ? new MutationObserver(() => syncFocusedNativeTip(true))
      : null
    observer?.observe(body!, { childList: true })
    return () => {
      observer?.disconnect()
      clearNativeTip()
    }
  }, [append, card, label, restDisabled, restVisible])

  return {
    delayMs: instantTooltip ? 0 : TOOLTIP_DELAY_MS,
    onPointerEnter() {
      restHovered.current = true
      syncFocusedNativeTip(restVisible)
    },
    onPointerLeave() {
      restHovered.current = false
      pendingInstant.current = false
      if (instantTooltip) setInstantTooltip(false)
      syncFocusedNativeTip(restVisible)
    },
    onActivate() {
      pendingInstant.current = false
      if (instantTooltip) setInstantTooltip(false)
    },
  }
}
