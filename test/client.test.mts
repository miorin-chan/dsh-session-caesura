import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import {
  assertEightLocaleParity,
  createMemoryStorage,
  createObservableSource,
  createTestContext,
  installDomEnvironment,
  loadClientBundle,
} from '@miorin/dsh-plugin-test-kit'
import { formatMessageClock } from '../lib/clock.js'
import { canSaveDraft, createNoteStore, emptyComposer, sameDraft } from '../lib/notes.js'

const NS = 'dsh-session-caesura'
const empty = { draft: '', phase: 'plain', attachmentIds: [], occurrences: [] }
const draft = { ...empty, draft: 'For tomorrow\n  second line' }
const note = { endSeq: 42, text: draft.draft, references: [], attachments: [] }
const keyOf = (session: string) => `dsh.closing-note.${session}`

function createTooltipOverride(h: (...args: any[]) => any) {
  return ({ children, label, side, portal, disabled, delayMs }: {
    children?: unknown
    label?: string
    side?: string
    portal?: boolean
    disabled?: boolean
    delayMs?: number
  }) => h('span', {
    'data-test-tooltip': '',
    'data-label': label,
    'data-side': side,
    'data-portal': portal ? 'true' : undefined,
    'data-disabled': disabled === undefined ? undefined : String(disabled),
    'data-delay-ms': delayMs === undefined ? undefined : String(delayMs),
  }, children)
}

function createCaesuraPrimitiveOverrides(h: (...args: any[]) => any, document: Document) {
  return {
    isDarwinDesktop: () => document.documentElement.dataset.platform === 'darwin',
    UserMessageBubble: ({ children }: { children?: unknown }) => h('div', { 'data-test-user-bubble': '' }, children),
    IconCheckOutlineRegular: () => h('svg', { 'data-test-icon': 'check' }),
    IconCopyOutlineRegular: () => h('svg', { 'data-test-icon': 'copy' }),
    IconSendOutlineRegular: () => h('svg', { 'data-test-icon': 'send' }),
    Tooltip: createTooltipOverride(h),
    writeClipboard: async () => true,
    formatQuoteText: (text: string) => text.split('\n').map(line => `> ${line}`).join('\n'),
  }
}

function createMouseRect(left: number, top: number, right: number, bottom: number): DOMRect {
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect
}

function setHoverMatcher(el: Element, isHovered: () => boolean) {
  el.matches = (selector: string) => (selector === ':hover' ? isHovered() : false)
}

function makePointerEventClass(win: Window & typeof globalThis) {
  return class TestPointerEvent extends win.MouseEvent {
    pointerType: string
    constructor(type: string, init: MouseEventInit & { pointerType?: string } = {}) {
      const { pointerType = 'mouse', ...rest } = init
      super(type, rest)
      this.pointerType = pointerType
    }
  }
}

function installJsdomAbortGlobals(win: Window & typeof globalThis): () => void {
  const savedController = Object.getOwnPropertyDescriptor(globalThis, 'AbortController')
  const savedSignal = Object.getOwnPropertyDescriptor(globalThis, 'AbortSignal')
  Object.defineProperty(globalThis, 'AbortController', { value: win.AbortController, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'AbortSignal', { value: win.AbortSignal, configurable: true, writable: true })
  return () => {
    if (savedController !== undefined) Object.defineProperty(globalThis, 'AbortController', savedController)
    else Reflect.deleteProperty(globalThis, 'AbortController')
    if (savedSignal !== undefined) Object.defineProperty(globalThis, 'AbortSignal', savedSignal)
    else Reflect.deleteProperty(globalThis, 'AbortSignal')
  }
}

for (const transportFirst of [true, false]) {
  test(`private saves stay local with a ${transportFirst ? 'previously' : 'later'} registered send handler`, async t => {
    const dom = installDomEnvironment({ fromUrl: import.meta.url })
    const { window, document, localStorage } = dom
    const restoreAbort = installJsdomAbortGlobals(window)
    const loaded = loadClientBundle(new URL('../client.js', import.meta.url), {
      primitiveOverrides: { isDarwinDesktop: () => document.documentElement.dataset.platform === 'darwin' },
    })
    const roots = loaded.createRootManager()
    const h = loaded.react.createElement.bind(loaded.react)
    const input = createObservableSource({ ...draft, draftRev: 0, queue: [] })
    const setDraft = (text: string) => input.set(prev => ({ ...prev, draft: text, draftRev: prev.draftRev + 1 }))
    const open = { openState: 'open', removed: false, running: false, inbox: { hasUnsettled: false }, subagent: null }
    const binding = { sessionId: 's', ctx: {}, session: { getSnapshot: () => open } }
    const notices: string[] = []
    const shell = {
      state: input, setDraft,
      get draftSnapshot() { return { text: input.getSnapshot().draft, references: [] } },
      notify: (level: string) => notices.push(level),
    }
    const chat = { timeline: { turnOrder: [] as number[], turns: new Map([[1, { end: { seq: 42 } }]]) } }
    const ctx = createTestContext({ services: {
      uiConversation: { binding: () => ({ snapshot: { getSnapshot: () => ({ views: new Map([['chat', chat]]) }) } }) },
      sessions: { binding: () => binding },
      conversation: {
        blocks: { storeFor: () => ({ subscribe: () => () => {}, getSnapshot: () => undefined }) },
        input: { for: () => shell }, resolveDraftAttachments: () => [], releaseDraftAttachments: () => {},
      },
    } })
    t.after(async () => {
      await roots.unmountAllAsync()
      await ctx.dispose()
      restoreAbort()
      dom.restore()
    })
    const forwarded: string[] = []
    const controls: string[] = []
    // Like ACP, a transport can own a default-order capture layer and a portaled primary action.
    const forward = () => forwarded.push(input.getSnapshot().draft)
    const registerTransport = () => ctx.slots.register({ name: 'conversation.hero.frame', id: 'send' },
      ({ children }) => h('div', { onKeyDownCapture: forward }, children))
    if (transportFirst) registerTransport()
    loaded.plugin.apply(ctx)
    if (!transportFirst) registerTransport()
    const props = {
      sessionId: 's', inputActions: { persistDraft() {} }, t: (key: string) => key,
      useAccess: () => true, useProjection: () => undefined,
      useChat: select => select(chat), useSession: select => select(open),
      useInput: select => select(loaded.react.useSyncExternalStore(input.subscribe, input.getSnapshot)),
    }
    const card = h('div', { 'data-composer-card': '' },
      h('div', { contentEditable: true, 'data-composer-input': '' }),
      h('div', null, h('div', null,
        loaded.createSlotElement(ctx.slots.require('conversation.input.right'), { ownerProps: props }),
        h('button', { 'data-acp-primary': '', 'data-acp-primary-stop': '', onClick: () => controls.push('stop') }),
        h('button', { 'data-acp-primary': '', 'data-acp-resume-queue': '', onClick: () => controls.push('resume') }),
        h('button', { 'aria-busy': false, 'data-acp-primary': transportFirst ? '' : undefined, onClick: forward },
          h('svg', null, h('path'))))),
    )
    const layers = ctx.slots.entriesOfSlot('conversation.hero.frame')
    const tree = roots.mount(layers.reduceRight((child, entry) => h(entry.component, null, child), card))
    const editor = tree.container.querySelector<HTMLElement>('[data-composer-input]')!
    const primary = tree.container.querySelector<HTMLButtonElement>('button[aria-busy="false"]')!
    const clickIcon = () => primary.querySelector('path')!.dispatchEvent(
      new window.MouseEvent('click', { detail: 1, cancelable: true, bubbles: true }))
    const read = () => JSON.parse(localStorage.getItem(keyOf('s')) ?? 'null')?.text
    const enter = (init: KeyboardEventInit = {}, target = editor) => {
      const event = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })
      target.dispatchEvent(event)
      return event.defaultPrevented
    }
    editor.focus()
    const mod = transportFirst ? { metaKey: true } : { ctrlKey: true }
    document.documentElement.dataset.platform = transportFirst ? 'darwin' : 'win32'
    roots.act(() => { assert.equal(enter(), false) })
    roots.act(() => { assert.equal(clickIcon(), true) })
    assert.deepEqual(forwarded, [draft.draft, draft.draft])
    forwarded.length = 0
    // On a blank Hero there is no completed turn. A direct leading command
    // must be refused, never sent as a prompt.
    for (const text of ['/closing-note private', '/closing-note   ', '/closing-note']) {
      roots.act(() => setDraft(text))
      await roots.act(async () => { assert.equal(enter(), true) })
      assert.equal(input.getSnapshot().draft, text)
      assert.equal(notices.pop(), 'error')
      assert.equal(read(), undefined)
      assert.deepEqual(forwarded, [])
    }
    roots.act(() => setDraft('/closing-note private'))
    await roots.act(async () => {
      assert.equal(clickIcon(), false, 'clicking a child of Send must not forward an unavailable command')
      tree.container.querySelector<HTMLButtonElement>('[data-acp-primary-stop]')!.click()
      tree.container.querySelector<HTMLButtonElement>('[data-acp-resume-queue]')!.click()
    })
    assert.equal(notices.pop(), 'error')
    assert.deepEqual(controls, ['stop', 'resume'])
    assert.deepEqual(forwarded, [])
    chat.timeline.turnOrder.push(1)
    roots.act(() => setDraft(draft.draft))
    await roots.act(async () => {
      assert.equal(enter(mod), true)
      assert.deepEqual(forwarded, [], 'the private save must precede the transport capture layer')
      assert.equal(enter(), true, 'a second Enter cannot leak a private draft while the save is pending')
      assert.equal(clickIcon(), false, 'the covered send button cannot forward a pending save')
    })
    assert.equal(read(), draft.draft)
    assert.equal(input.getSnapshot().draft, '')
    roots.act(() => setDraft('append'))
    await roots.act(async () => { assert.equal(enter(), true) })
    roots.act(() => setDraft('/closing-note 私密'))
    await roots.act(async () => { assert.equal(enter(), true) })
    assert.equal(read(), `${draft.draft}\n\nappend\n\n私密`)
    assert.deepEqual(forwarded, [])
    // Other leading slash commands pass through even when a closing note already exists.
    roots.act(() => setDraft('/goal finish'))
    roots.act(() => { assert.equal(enter(), false) })
    assert.deepEqual(forwarded, ['/goal finish'])
    forwarded.length = 0
    roots.act(() => setDraft(''))
    roots.act(() => { assert.equal(enter(mod), false, 'an empty composer leaves queue actions to its owner') })
    assert.deepEqual(forwarded, [''])
    forwarded.length = 0
    roots.act(() => setDraft('keep this'))
    const before = read()
    localStorage.setBlocked({ write: true })
    await roots.act(async () => { assert.equal(enter(), true) })
    assert.equal(read(), before)
    assert.equal(input.getSnapshot().draft, 'keep this')
    assert.ok(tree.container.querySelector('[role="alert"]'))
    assert.deepEqual(forwarded, [])
    localStorage.setBlocked(false)
    // The frame must leave platform shortcuts, native candidates and IME events untouched.
    roots.act(() => {
      for (const chord of [{ shiftKey: true }, { altKey: true }, { ctrlKey: true, metaKey: true },
        { modifierAltGraph: true }, { repeat: true }, { isComposing: true }, { keyCode: 229 }]) {
        assert.equal(enter(chord), false)
      }
      editor.setAttribute('data-composer-composing', '')
      assert.equal(enter(), false)
      editor.removeAttribute('data-composer-composing')
      const menu = document.createElement('div')
      menu.setAttribute('data-trigger-menu', '')
      menu.innerHTML = '<div role="listbox" aria-activedescendant="selected"></div>'
      editor.after(menu)
      assert.equal(enter(), false)
      menu.remove()
      editor.dispatchEvent(new window.CompositionEvent('compositionend', { bubbles: true }))
      assert.equal(enter(), false)
    })
    // Wait past the 10 ms Safari compositionend guard before testing expanded shortcuts.
    await new Promise(resolve => setTimeout(resolve, 15))
    // In expanded composer mode, bare Enter always inserts a newline, matching native DSH.
    const cardEl = tree.container.querySelector<HTMLElement>('[data-composer-card]')!
    cardEl.setAttribute('data-composer-expanded', '')
    roots.act(() => {
      localStorage.removeItem(keyOf('s'))
      dom.dispatchStorageEvent({ key: keyOf('s') })
      setDraft('line one')
    })
    roots.act(() => { assert.equal(enter(), false, 'expanded bare Enter inserts newline without note') })
    assert.equal(read(), undefined)
    await roots.act(async () => { assert.equal(enter(mod), true, 'expanded Mod+Enter saves first note') })
    assert.equal(read(), 'line one')
    roots.act(() => setDraft('line two'))
    roots.act(() => { assert.equal(enter(), false, 'expanded bare Enter inserts newline when appending') })
    assert.equal(read(), 'line one')
    await roots.act(async () => { assert.equal(enter(mod), true, 'expanded Mod+Enter appends when note exists') })
    assert.equal(read(), 'line one\n\nline two')
    // Direct un-claimed /closing-note respects expanded bare Enter as newline and saves on Mod+Enter.
    roots.act(() => setDraft('/closing-note line three'))
    roots.act(() => { assert.equal(enter(), false) })
    assert.equal(read(), 'line one\n\nline two')
    await roots.act(async () => { assert.equal(enter(mod), true) })
    assert.equal(read(), 'line one\n\nline two\n\nline three')
    // Claimed /closing-note and other slash commands always pass through to DSH.
    forwarded.length = 0
    roots.act(() => input.set({ ...input.getSnapshot(), phase: 'claimed', draft: '/closing-note note', draftRev: input.getSnapshot().draftRev + 1 }))
    roots.act(() => { assert.equal(enter(mod), false) })
    assert.deepEqual(forwarded, ['/closing-note note'])
    forwarded.length = 0
    roots.act(() => input.set({ ...input.getSnapshot(), phase: 'plain', draft: '/plan check', draftRev: input.getSnapshot().draftRev + 1 }))
    roots.act(() => { assert.equal(enter(mod), false) })
    assert.deepEqual(forwarded, ['/plan check'])
    cardEl.removeAttribute('data-composer-expanded')
    roots.act(() => {
      localStorage.setItem(keyOf('s'), JSON.stringify({ endSeq: 1, text: before }))
      dom.dispatchStorageEvent({ key: keyOf('s') })
      setDraft('keep this')
    })
    assert.equal(read(), before)
    assert.equal(input.getSnapshot().draft, 'keep this')
    forwarded.length = 0
    roots.act(() => {
      localStorage.removeItem(keyOf('s'))
      dom.dispatchStorageEvent({ key: keyOf('s') })
      primary.focus()
    })
    await roots.act(async () => { assert.equal(enter(mod, primary), true) })
    assert.equal(read(), 'keep this')
    assert.deepEqual(forwarded, [])
    roots.act(() => {
      localStorage.removeItem(keyOf('s'))
      dom.dispatchStorageEvent({ key: keyOf('s') })
      setDraft('/closing-note private click')
    })
    await roots.act(async () => {
      assert.equal(clickIcon(), false)
      primary.click() // Synthetic click from keyboard activation during command saving.
    })
    assert.equal(read(), 'private click')
    roots.act(() => setDraft('keyboard activation'))
    await roots.act(async () => { primary.click() })
    assert.equal(read(), 'private click\n\nkeyboard activation')
    assert.deepEqual(forwarded, [])
    roots.act(() => {
      localStorage.removeItem(keyOf('s'))
      dom.dispatchStorageEvent({ key: keyOf('s') })
      setDraft('focused button')
      primary.focus()
    })
    await roots.act(async () => {
      const key = new window.KeyboardEvent('keydown', { key: ' ', ...mod, bubbles: true, cancelable: true })
      primary.dispatchEvent(key)
      assert.ok(key.defaultPrevented)
    })
    assert.equal(read(), 'focused button')
    assert.deepEqual(forwarded, [])
  })
}

test('registers localized slots and keeps the rest active for the current saved note', async () => {
  const domEnv = installDomEnvironment({ fromUrl: import.meta.url })
  const restoreAbort = installJsdomAbortGlobals(domEnv.window)
  const { window, document } = domEnv
  let roots: ReturnType<ReturnType<typeof loadClientBundle>['createRootManager']> | undefined
  let ctx: ReturnType<typeof createTestContext> | undefined
  try {
    let loaded!: ReturnType<typeof loadClientBundle>
    loaded = loadClientBundle(new URL('../client.js', import.meta.url), {
      expectedId: '@miorin/dsh-session-caesura',
      primitiveOverrides: createCaesuraPrimitiveOverrides(
        (...args: any[]) => loaded.react.createElement(...(args as [any, any?, ...any[]])),
        document,
      ),
    })
    const h = loaded.react.createElement.bind(loaded.react)
    roots = loaded.createRootManager()
    const openSession = { openState: 'open', removed: false, running: false, inbox: { hasUnsettled: false }, subagent: null }
    const binding = { sessionId: 'session', ctx: {}, session: { getSnapshot: () => openSession } }
    const submissions: Array<{ text: string; attachments: unknown[]; mode: string }> = []
    let submission!: Promise<{ kind: string }>
    const draftSource = createObservableSource({ ...draft, draftRev: 0, queue: [] as unknown[] })
    const sessionSource = createObservableSource(openSession)
    const setDraftState = (next: typeof draft & { queue?: unknown[] }) => {
      draftSource.set(prev => ({ ...next, draftRev: prev.draftRev + 1, queue: next.queue ?? [] }))
    }
    const composerInput = {
      get draftSnapshot() { return { text: draftSource.getSnapshot().draft, references: [] } },
      state: draftSource,
      setDraft: (text: string) => setDraftState({ ...empty, draft: text }),
      removeAttachment: () => {},
    }
    ctx = createTestContext({
      services: {
        sessions: { binding: () => binding },
        conversation: {
          blocks: { storeFor: () => ({ subscribe: () => () => {}, getSnapshot: () => undefined }) },
          input: { for: () => composerInput },
          resolveDraftAttachments: () => [],
          sendSession: (_session: unknown, text: string, attachments: unknown[], mode: string) => {
            submissions.push({ text, attachments, mode })
            return submission
          },
          releaseDraftAttachments: () => {},
        },
      },
    })
    loaded.plugin.apply(ctx)
    assert.deepEqual(loaded.plugin.inject, ['slots', 'locale', 'sessions', 'conversation'])
    assert.equal(ctx.slots.size, 3)
    assert.ok(ctx.slots.has('conversation.hero.frame'))
    assert.ok(ctx.slots.has('conversation.input.right'))
    assert.ok(ctx.slots.has('conversation.chat.turnTail'))
    assert.equal(ctx.slots.require('conversation.chat.turnTail').options.locale, NS)
    assertEightLocaleParity(ctx.locale.getNamespace(NS))
    assert.equal(Object.keys(ctx.locale.getNamespace(NS)!).length, 8)
    assert.equal(document.head.querySelectorAll('style').length, 1)

    const composerEntry = ctx.slots.require('conversation.input.right')
    const composerProps = (sessionId = 'session') => ({
      sessionId,
      t: (k: string) => k,
      inputActions: { persistDraft: () => {} },
      useChat: (select: (v: unknown) => unknown) => select({
        timeline: { turnOrder: ['turn'], turns: new Map([['turn', { end: { seq: 42 } }]]) },
      }),
      useSession: (select: (v: unknown) => unknown) => select(
        loaded.react.useSyncExternalStore(sessionSource.subscribe, sessionSource.getSnapshot),
      ),
      useAccess: () => true,
      useProjection: () => undefined,
      useInput: (select: (v: unknown) => unknown) => select(
        loaded.react.useSyncExternalStore(draftSource.subscribe, draftSource.getSnapshot),
      ),
    })
    const makeComposerElement = (sessionId = 'session') => h(
      'div',
      { 'data-composer-card': '' },
      loaded.createSlotElement(composerEntry, { ownerProps: composerProps(sessionId) }),
    )

    let composerRoot = roots.mount(makeComposerElement())
    const getSaveButton = () => composerRoot.container.querySelector<HTMLButtonElement>('[data-dsh-session-caesura-save]')
    const getSaveTooltip = () => getSaveButton()?.closest<HTMLElement>('[data-test-tooltip]') ?? null
    function assertComposerTooltip() {
      const tip = getSaveTooltip()
      assert.ok(tip)
      assert.equal(tip.getAttribute('data-side'), 'top')
      assert.equal(tip.getAttribute('data-portal'), 'true')
      const button = getSaveButton()
      assert.ok(button)
      assert.equal(button.getAttribute('title'), null)
      return { tip, button }
    }
    function dispatchKey(type: 'keydown' | 'keyup', init: KeyboardEventInit & { altGraph?: boolean } = {}) {
      const { altGraph = false, ...rest } = init
      const event = new window.KeyboardEvent(type, {
        cancelable: true,
        key: '',
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        modifierAltGraph: altGraph,
        ...rest,
      })
      roots.act(() => { assert.equal(window.dispatchEvent(event), true) })
    }
    function dispatchPointer(type: 'pointermove' | 'pointerdown' | 'mousedown', init: MouseEventInit & { altGraph?: boolean } = {}) {
      const { altGraph = false, ...rest } = init
      const event = new window.MouseEvent(type, {
        cancelable: true,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        modifierAltGraph: altGraph,
        ...rest,
      })
      roots.act(() => { assert.equal(window.dispatchEvent(event), true) })
    }
    function clickButton(button: HTMLButtonElement, init: MouseEventInit & { detail?: number; altGraph?: boolean } = {}) {
      const { altGraph = false, detail = 1, ...rest } = init
      const event = new window.MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        detail,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        modifierAltGraph: altGraph,
        ...rest,
      })
      roots.act(() => { button.dispatchEvent(event) })
    }
    function setStoredNote(sessionId: string, value: string | null) {
      if (value === null) domEnv.localStorage.removeItem(keyOf(sessionId))
      else domEnv.localStorage.setItem(keyOf(sessionId), value)
      roots.act(() => { domEnv.dispatchStorageEvent({ key: keyOf(sessionId) }) })
    }
    const tick = () => new Promise(resolve => setImmediate(resolve))
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const originalAddEventListener = window.addEventListener.bind(window)
    const originalRemoveEventListener = window.removeEventListener.bind(window)
    const keydownListeners = new Set<EventListenerOrEventListenerObject>()
    window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      if (type === 'keydown') {
        keydownListeners.add(listener)
        if (typeof options === 'object') options.signal?.addEventListener('abort', () => keydownListeners.delete(listener))
      }
      return originalAddEventListener(type, listener, options)
    }) as typeof window.addEventListener
    window.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
      if (type === 'keydown') keydownListeners.delete(listener)
      return originalRemoveEventListener(type, listener, options)
    }) as typeof window.removeEventListener
    try {
      for (const [platform, desktop, mac] of [
        ['MacIntel', undefined, true], ['Win32', undefined, false],
        ['Win32', 'darwin', true], ['MacIntel', 'win32', false],
      ] as const) {
        composerRoot.unmount()
        Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform } })
        if (desktop === undefined) delete document.documentElement.dataset.platform
        else document.documentElement.dataset.platform = desktop
        composerRoot = roots.mount(makeComposerElement())
        assert.equal(keydownListeners.size, 1)

        const [mod, other] = mac ? ['Meta', 'Control'] : ['Control', 'Meta']
        const [primary, secondary] = mac ? ['metaKey', 'ctrlKey'] : ['ctrlKey', 'metaKey']
        assert.ok(!getSaveButton())
        dispatchKey('keydown', { key: other, [secondary]: true })
        assert.ok(!getSaveButton())
        dispatchKey('keydown', { key: mod })
        assert.equal(assertComposerTooltip().button.getAttribute('data-dsh-session-caesura-save'), '')
        dispatchKey('keyup', { key: mod, [primary]: true })
        assert.ok(!getSaveButton())
        dispatchKey('keydown', { key: 'a', [primary]: true })
        assert.equal(assertComposerTooltip().button.getAttribute('data-dsh-session-caesura-save'), '')
        for (const chord of [
          { key: other, [primary]: true },
          { key: 'Shift', [primary]: true },
          { key: 'Alt', [primary]: true },
          { key: 'AltGraph', [primary]: true },
          { key: 'x', [primary]: true, altGraph: true },
        ]) {
          dispatchKey('keydown', { key: mod })
          assert.ok(getSaveButton())
          dispatchKey('keydown', chord)
          assert.ok(!getSaveButton())
        }
        dispatchKey('keydown', { key: 'a', [primary]: true })
        for (const ineligible of [empty, { ...draft, phase: 'sending' }]) {
          roots.act(() => { setDraftState(ineligible) })
          assert.ok(!getSaveButton())
        }
        roots.act(() => { setDraftState(draft) })
        roots.act(() => { sessionSource.set({ ...openSession, inbox: { hasUnsettled: true } }) })
        assert.ok(!getSaveButton())
        roots.act(() => { sessionSource.set({ ...openSession, running: true }) })
        assert.ok(!getSaveButton())
        roots.act(() => { sessionSource.set({ ...openSession, running: false }) })
        dispatchKey('keyup')
        assert.ok(!getSaveButton())
        for (const type of ['pointermove', 'pointerdown', 'mousedown'] as const) {
          dispatchPointer(type, { [primary]: true })
          assert.ok(!getSaveButton())
          dispatchKey('keydown', { key: mod })
          assert.ok(getSaveButton())
          dispatchPointer(type, { [primary]: true })
          assert.ok(getSaveButton())
          dispatchPointer(type, { [primary]: false })
          assert.ok(!getSaveButton())
          dispatchKey('keydown', { key: mod })
          dispatchPointer(type, { [primary]: true, shiftKey: true })
          assert.ok(!getSaveButton())
        }
        for (const [target, event] of [[window, 'blur'], [window, 'focus'], [document, 'visibilitychange']] as const) {
          dispatchKey('keydown', { [primary]: true })
          assert.ok(getSaveButton())
          roots.act(() => { target.dispatchEvent(new window.Event(event)) })
          assert.ok(!getSaveButton())
        }
        // A stale button click without the primary modifier must neither save nor jam future key presses.
        dispatchKey('keydown', { key: mod })
        const staleButton = assertComposerTooltip().button
        clickButton(staleButton, { [primary]: false })
        await tick()
        assert.equal(domEnv.localStorage.getItem(keyOf('session')), null)
        assert.ok(!getSaveButton())
        dispatchKey('keydown', { key: mod })
        const validButton = assertComposerTooltip().button
        clickButton(validButton, { [primary]: true, shiftKey: true })
        await tick()
        assert.equal(domEnv.localStorage.getItem(keyOf('session')), null)
        assert.ok(!getSaveButton())
        dispatchKey('keydown', { key: mod })
        clickButton(assertComposerTooltip().button, { [primary]: true })
        await roots.act(async () => { await tick() })
        assert.equal(JSON.parse(domEnv.localStorage.getItem(keyOf('session'))!).text, draft.draft)
        setStoredNote('session', null)
        roots.act(() => { setDraftState(draft) })
        dispatchKey('keyup', { key: mod })
        composerRoot.unmount()
        assert.equal(keydownListeners.size, 0)
        dispatchKey('keydown', { [primary]: true })
      }
      composerRoot = roots.mount(makeComposerElement())
      setStoredNote('session', JSON.stringify({ endSeq: 42, text: 'Previously saved' }))
      const { tip: appendTip, button: appendButton } = assertComposerTooltip()
      assert.equal(appendTip.getAttribute('data-label'), 'append')
      assert.equal(appendTip.getAttribute('data-disabled'), 'false')
      assert.equal(appendButton.getAttribute('aria-label'), 'append')
      assert.equal(appendButton.getAttribute('title'), null)
      assert.equal(appendButton.disabled, false)
      clickButton(appendButton, { metaKey: false, ctrlKey: false })
      await roots.act(async () => { await tick() })
      assert.equal(JSON.parse(domEnv.localStorage.getItem(keyOf('session'))!).text, `Previously saved\n\n${draft.draft}`)
      roots.act(() => { setDraftState(draft) })
      composerRoot.rerender(makeComposerElement('another-session'))
      assert.ok(!getSaveButton())
      composerRoot.rerender(makeComposerElement('session'))
      roots.act(() => { setDraftState(empty) })
      const { tip: disabledTip, button: disabledButton } = assertComposerTooltip()
      assert.equal(disabledTip.getAttribute('data-label'), 'append')
      assert.equal(disabledTip.getAttribute('data-disabled'), 'true')
      assert.equal(disabledButton.disabled, true)
      roots.act(() => setDraftState({ ...empty, queue: [{ id: 'queued' }] }))
      assert.ok(!getSaveButton(), 'an empty draft leaves the native queue resume button visible')
      roots.act(() => setDraftState(empty))
      roots.act(() => { sessionSource.set({ ...openSession, running: true }) })
      assert.ok(!getSaveButton())
      roots.act(() => { setDraftState({ ...empty, attachmentIds: ['image'] }) })
      assert.equal(assertComposerTooltip().button.disabled, false)
      setStoredNote('session', null)
      assert.ok(!getSaveButton())
      composerRoot.unmount()
    } finally {
      window.addEventListener = originalAddEventListener
      window.removeEventListener = originalRemoveEventListener
      if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator)
      else Reflect.deleteProperty(globalThis, 'navigator')
    }

    setDraftState(empty)
    const quoted = { ...note, text: '> A quote from the conversation\n\nMy next note', savedAt: 1_795_000_000_000 }
    domEnv.localStorage.setItem(keyOf('session'), JSON.stringify(quoted))
    const tailEntry = ctx.slots.require('conversation.chat.turnTail')
    const tailProps = {
      turn: { end: { seq: quoted.endSeq } },
      sessionId: 'session',
      t: (k: string) => k,
      inputActions: { persistDraft: () => {} },
      useAccess: () => true,
      useInput: (select: (v: unknown) => unknown) => select(empty),
      useSession: (select: (v: unknown) => unknown) => select(openSession),
    }
    const tailRoot = roots.mountSlot(tailEntry, { ownerProps: tailProps })
    const getSection = () => tailRoot.container.querySelector<HTMLElement>('section[data-dsh-session-caesura]')
    const section = getSection() as HTMLElement & {
      inert: boolean
      animate: () => { finished: Promise<void>; cancel: () => void }
    }
    assert.ok(section)
    const bubble = section.querySelector('[data-test-user-bubble]')
    assert.ok(bubble)
    assert.equal(bubble.textContent, quoted.text)
    const time = section.querySelector('time.dsh-cn-time')
    assert.ok(time)
    assert.equal(time.getAttribute('datetime'), new Date(quoted.savedAt).toISOString())
    const copy = section.querySelector<HTMLButtonElement>('button[aria-label="copy"]')
    const rewind = section.querySelector<HTMLButtonElement>('button[aria-label="rewind"]')
    const send = section.querySelector<HTMLButtonElement>('button[aria-label="send"]')
    assert.ok(copy?.querySelector('[data-test-icon="copy"]'))
    assert.ok(send?.querySelector('[data-test-icon="send"]'))
    assert.ok(rewind)
    assert.deepEqual(
      [...rewind.querySelectorAll('svg path')].map(path => path.getAttribute('d')),
      ['M4 10h11a5 5 0 0 1 0 10h-3', 'm9 5-5 5 5 5'],
    )

    let reducedMotion = false
    window.matchMedia = () => ({ matches: reducedMotion }) as MediaQueryList
    const motion = Promise.withResolvers<void>()
    let animations = 0
    section.animate = () => {
      animations++
      return { finished: motion.promise, cancel() {} }
    }
    const result = Promise.withResolvers<{ kind: string }>()
    submission = result.promise
    roots.act(() => {
      send.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
      send.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
    })
    assert.equal(section.inert, true)
    assert.equal(animations, 1)
    await tick()
    assert.deepEqual(submissions, [{ text: quoted.text, attachments: [], mode: 'queue' }])
    result.resolve({ kind: 'success' })
    await tick()
    assert.equal(domEnv.localStorage.getItem(keyOf('session')), null, 'a refresh cannot resurrect an accepted note')
    assert.ok(section.isConnected, 'fast acceptance does not cut off the exit')
    await roots.act(async () => {
      motion.resolve()
      await tick()
      await tick()
    })
    assert.equal(section.dataset.sendHidden, '')
    assert.equal(domEnv.localStorage.getItem(keyOf('session')), null)
    assert.ok(!getSection())

    const raw = JSON.stringify(quoted)
    reducedMotion = true
    const rejected = Promise.withResolvers<{ kind: string }>()
    submission = rejected.promise
    setStoredNote('session', raw)
    const retrySection = getSection() as HTMLElement & { inert: boolean }
    assert.ok(retrySection)
    const retrySend = retrySection.querySelector<HTMLButtonElement>('button[aria-label="send"]')
    assert.ok(retrySend)
    roots.act(() => {
      retrySend.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
    })
    assert.equal(retrySection.dataset.sendHidden, '')
    assert.equal(animations, 1, 'reduced motion skips animation')
    await roots.act(async () => {
      rejected.resolve({ kind: 'rejected' })
      await tick()
      await tick()
    })
    assert.equal(retrySection.inert, false)
    assert.equal(retrySection.dataset.sendHidden, undefined)
    assert.equal(domEnv.localStorage.getItem(keyOf('session')), raw)
    assert.equal(retrySection.querySelector('[role="status"]')?.textContent, 'sendFailed')

    await roots.unmountAllAsync()
    await ctx.dispose()
    ctx.assertClean([draftSource, sessionSource])
    assert.equal(document.head.querySelectorAll('style').length, 0)
  } finally {
    await roots?.unmountAllAsync()
    await ctx?.dispose()
    restoreAbort()
    domEnv.restore()
  }
})

test('accepts nonempty editable native drafts and guards media changes independently of text revision', () => {
  const mediaOnly = { ...empty, draftRev: 11, attachmentIds: ['image', 'file'], queue: [] }
  for (const input of [draft, { ...draft, draft: ' /goal' }, { ...draft, phase: 'claimed' }, mediaOnly,
    { ...draft, occurrences: ['chip'] }]) assert.equal(canSaveDraft(input), true)
  for (const input of [empty, { ...draft, phase: 'adjudicating' }, { ...mediaOnly, phase: 'submitting' },
    { ...draft, phase: 'sending' }]) assert.equal(canSaveDraft(input), false)
  assert.equal(emptyComposer(empty), true)
  assert.equal(emptyComposer(mediaOnly), false)
  assert.equal(sameDraft(mediaOnly, { ...mediaOnly }), true)
  assert.equal(sameDraft(mediaOnly, { ...mediaOnly, attachmentIds: ['image'] }), false)
  assert.equal(sameDraft(mediaOnly, { ...mediaOnly, attachmentIds: ['file', 'image'] }), false)
  assert.equal(sameDraft(mediaOnly, { ...mediaOnly, draftRev: 12 }), false)
})

test('appends to a legacy note, records the latest save time and notifies readers', ({ mock }) => {
  const storage = createMemoryStorage()
  const events = new EventTarget()
  const store = createNoteStore(() => storage, events)
  const legacy = { endSeq: 42, text: `${note.text}\r\n \t\r\n` }
  storage.setItem(keyOf('a'), JSON.stringify(legacy))
  assert.deepEqual(store.decode(store.read('a')), { ...note, ...legacy })
  let updates = 0
  const unsubscribe = store.subscribe('a', () => { updates++ })
  let now = 1_795_000_000_000
  mock.method(Date, 'now', () => now)
  store.append('a', { ...note, text: '\n\t\n  Next note' })
  const appended = { ...note, text: `${note.text}\n\n  Next note`, quotes: [], savedAt: now }
  assert.deepEqual(store.decode(store.read('a')), appended)
  now += 60_000
  store.append('a', { ...note, endSeq: 51, text: 'After another turn' })
  assert.equal(updates, 2)
  assert.deepEqual(store.decode(store.read('a')), { ...appended, endSeq: 51, text: `${appended.text}\n\nAfter another turn`, savedAt: now })
  assert.equal(store.decode(store.read('b')), null)
  const event = new Event('storage')
  Object.defineProperty(event, 'key', { value: 'dsh.closing-note.a' })
  events.dispatchEvent(event)
  assert.equal(updates, 3)
  unsubscribe()
  store.dispose()
  events.dispatchEvent(event)
  assert.equal(updates, 3)
  for (const invalid of ['{', 'null', '{"endSeq":2,"text":" "}', '{"endSeq":-1,"text":"note"}']) {
    assert.equal(store.decode(invalid), null)
  }
  for (const savedAt of [null, '2026-11-23', 1.5, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual(store.decode(JSON.stringify({ ...note, savedAt })), note)
  }
})

test('a new note never appends to a consumed copy after storage becomes writable again', () => {
  const storage = createMemoryStorage()
  const store = createNoteStore(() => storage, new EventTarget())
  store.append('a', note)
  storage.setBlocked({ write: true })
  assert.equal(store.remove('a', store.read('a')), 'blocked')
  assert.equal(store.read('a'), null)
  storage.setBlocked(false)
  store.append('a', { ...note, text: 'new' })
  assert.equal(store.decode(store.read('a'))?.text, 'new')
  store.dispose()
})

test('preserves attachment order, quote and reference offsets, and the leading command across appends', () => {
  const storage = createMemoryStorage()
  const store = createNoteStore(() => storage, new EventTarget())
  const image = { id: 1, kind: 'image', name: 'test.png', type: 'image/png' }
  const file = { id: 2, kind: 'file', name: 'test.txt', type: 'text/plain' }
  const reference = { offset: 2, length: 6, source: 'file', ref: 'a.md', label: 'a.md', appearance: 'file', clipboardText: '@a.md!' }
  const summary = { label: 'Quote', title: 'Summary', body: 'first\nsecond' }
  const quote = { offset: 10, length: '> first\n> second'.length, text: summary.body, summary }
  const leading = '/goal next\n'
  store.append('a', { ...note, text: leading, command: { token: '/goal ' }, attachments: [image] })
  const firstVersion = store.read('a')
  store.append('a', { ...note, text: '\n\n@a.md!\n\n> first\n> second', references: [reference], quotes: [quote] })
  store.append('a', { ...note, text: '', attachments: [file] })
  store.remove('a', firstVersion)
  const combined = store.decode(store.read('a'))
  assert.equal(combined.text, '/goal next\n\n@a.md!\n\n> first\n> second')
  assert.deepEqual(combined.command, { token: '/goal ' })
  assert.deepEqual(combined.references, [{ ...reference, offset: leading.length + 1 }])
  assert.deepEqual(combined.quotes, [{ ...quote, offset: leading.length + 9 }])
  assert.deepEqual(combined.attachments, [image, file])
  assert.equal(store.decode(JSON.stringify({ ...combined, references: [{ ...combined.references[0], offset: 0 }] })), null)
  assert.equal(store.decode(JSON.stringify({ ...combined, attachments: [{ ...image, id: 'runtime-only' }] })), null)
  store.remove('a', store.read('a'))
  assert.equal(store.read('a'), null)
  store.dispose()
})

test('formats closing-note clocks locally and serializes quotes and references without private imports', async () => {
  const sameDay = new Date(2026, 4, 15, 9, 5).getTime()
  const sameYear = new Date(2026, 3, 2, 18, 40).getTime()
  const priorYear = new Date(2025, 11, 31, 23, 59).getTime()
  const clockT = (key: 'clock.md' | 'clock.ymd', params?: Record<string, unknown>) =>
    key === 'clock.md' ? `${params?.m}/${params?.d}` : `${params?.y}-${params?.m}-${params?.d}`
  assert.equal(formatMessageClock(sameDay, clockT, new Date(2026, 4, 15, 22, 0).getTime()), '09:05')
  assert.equal(formatMessageClock(sameYear, clockT, sameDay), '4/2 18:40')
  assert.equal(formatMessageClock(priorYear, clockT, sameDay), '2025-12-31 23:59')

  const { sources } = JSON.parse(await readFile(new URL('../client.js.map', import.meta.url), 'utf8')) as { sources: string[] }
  assert.deepEqual(sources.filter(path => /@deepseek-ai\/dsh-client-ui-(chat|conversation)\/src/.test(path)), [])

  const domEnv = installDomEnvironment({ fromUrl: import.meta.url })
  const { window, document } = domEnv
  window.matchMedia = () => ({ matches: true }) as MediaQueryList
  try {
    let loaded!: ReturnType<typeof loadClientBundle>
    loaded = loadClientBundle(new URL('../client.js', import.meta.url), {
      expectedId: '@miorin/dsh-session-caesura',
      primitiveOverrides: createCaesuraPrimitiveOverrides(
        (...args: any[]) => loaded.react.createElement(...(args as [any, any?, ...any[]])),
        document,
      ),
    })
    const roots = loaded.createRootManager()
    const openSession = { openState: 'open', removed: false, inbox: { hasUnsettled: false }, subagent: null }
    const binding = { sessionId: 's1', ctx: {}, session: { getSnapshot: () => openSession } }
    const submissions: Array<{ text: string; attachments: unknown[]; mode: string }> = []
    const ctx = createTestContext({
      services: {
        inputTriggers: {
          registerSource: () => () => {},
          sessionOf: () => ({ serializeReference: async (source: string, ref: string) => `[${source}:${ref}]` }),
        },
        sessions: { binding: () => binding },
        conversation: {
          blocks: { storeFor: () => ({ subscribe: () => () => {}, getSnapshot: () => undefined }) },
          input: { for: () => ({ draftSnapshot: empty, state: { getSnapshot: () => empty } }) },
          sendSession: async (_session: unknown, text: string, attachments: unknown[], mode: string) => {
            submissions.push({ text, attachments, mode })
            return { kind: 'success' }
          },
          releaseDraftAttachments: () => {},
        },
      },
    })
    loaded.plugin.apply(ctx)
    const stylesheetText = document.head.querySelector('style')?.textContent ?? ''
    assert.ok(stylesheetText.includes('\n.dsh-cn-sr {') || stylesheetText.startsWith('.dsh-cn-sr {'))
    const raw = 'Intro   @a.md!   > first\n> second   '
    const quoteRaw = '> first\n> second'
    domEnv.localStorage.setItem(keyOf('s1'), JSON.stringify({
      endSeq: 42,
      text: raw,
      references: [{ offset: 8, length: 6, source: 'file', ref: 'a.md', label: 'a.md', appearance: 'file', clipboardText: '@a.md!' }],
      quotes: [{ offset: 17, length: quoteRaw.length, text: 'first\nsecond' }],
      attachments: [],
    }))
    const tailRoot = roots.mountSlot(ctx.slots.require('conversation.chat.turnTail'), {
      ownerProps: {
        turn: { end: { seq: 42 } },
        sessionId: 's1',
        t: (k: string) => k,
        inputActions: { persistDraft: () => {} },
        useAccess: () => true,
        useInput: (select: (v: unknown) => unknown) => select(empty),
        useSession: (select: (v: unknown) => unknown) => select(openSession),
      },
    })
    const sendButton = tailRoot.container.querySelector<HTMLButtonElement>('section[data-dsh-session-caesura] button[aria-label="send"]')
    assert.ok(sendButton)
    await roots.act(async () => {
      sendButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.deepEqual(submissions, [{ text: 'Intro   [file:a.md]\n\n> first\n> second', attachments: [], mode: 'queue' }])
    await roots.unmountAllAsync()
    await ctx.dispose()
    ctx.assertClean()
  } finally {
    domEnv.restore()
  }
})

test('hands off tooltips cleanly between native send and rest button across hover, release, focus, and voice activity', async () => {
  const domEnv = installDomEnvironment({ fromUrl: import.meta.url })
  const restoreAbort = installJsdomAbortGlobals(domEnv.window)
  const { window, document } = domEnv
  document.documentElement.dataset.platform = 'darwin'
  const TestPointerEvent = makePointerEventClass(window)
  const originalPointerEvent = Object.getOwnPropertyDescriptor(globalThis, 'PointerEvent')
  Object.defineProperty(window, 'PointerEvent', { value: TestPointerEvent, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'PointerEvent', { value: TestPointerEvent, configurable: true, writable: true })

  try {
    let loaded!: ReturnType<typeof loadClientBundle>
    loaded = loadClientBundle(new URL('../client.js', import.meta.url), {
      expectedId: '@miorin/dsh-session-caesura',
      primitiveOverrides: {
        ...createCaesuraPrimitiveOverrides(
          (...args: any[]) => loaded.react.createElement(...(args as [any, any?, ...any[]])),
          document,
        ),
        isDarwinDesktop: () => true,
        formatQuoteText: (text: string) => text,
      },
    })
    const h = loaded.react.createElement.bind(loaded.react)
    const roots = loaded.createRootManager()
    const openSession = { openState: 'open', removed: false, running: false, inbox: { hasUnsettled: false }, subagent: null }
    const ctx = createTestContext({
      services: {
        sessions: { binding: () => ({ sessionId: 's1', ctx: {}, session: { getSnapshot: () => openSession } }) },
        conversation: {
          blocks: { storeFor: () => ({ subscribe: () => () => {}, getSnapshot: () => undefined }) },
          input: { for: () => ({ draftSnapshot: draft, state: { getSnapshot: () => ({ ...draft, queue: [] }) } }) },
          resolveDraftAttachments: () => [],
          releaseDraftAttachments: () => {},
        },
      },
    })
    loaded.plugin.apply(ctx)

    const entry = ctx.slots.require('conversation.input.right')
    const ownerProps = {
      sessionId: 's1',
      t: (k: string) => k,
      inputActions: { persistDraft: () => {} },
      useChat: (s: (v: unknown) => unknown) => s({
        timeline: { turnOrder: ['t1'], turns: new Map([['t1', { end: { seq: 1 } }]]) },
      }),
      useSession: (s: (v: unknown) => unknown) => s(openSession),
      useAccess: () => true,
      useProjection: () => undefined,
      useInput: (s: (v: unknown) => unknown) => s({ ...draft, queue: [] }),
    }
    const makeTree = (anchorHidden: boolean) => h(
      'div',
      { 'data-composer-card': '' },
      h('div', null, h('div', null, h('button', { type: 'button', 'aria-busy': 'false', 'aria-label': '发送消息' }))),
      h('div', { 'data-standard-controls': '', hidden: anchorHidden }, loaded.createSlotElement(entry, { ownerProps })),
    )

    const mounted = roots.mount(makeTree(false))
    const card = mounted.container.querySelector<HTMLElement>('[data-composer-card]')!
    const nativeButton = card.querySelector<HTMLButtonElement>(':scope > div > div > button[aria-busy="false"]')!
    let nativeHovered = false
    setHoverMatcher(nativeButton, () => nativeHovered)
    nativeButton.getBoundingClientRect = () => createMouseRect(200, 100, 234, 134)

    const nativeEvents: Array<{ type: string; relatedTarget: EventTarget | null }> = []
    const restEvents: Array<{ type: string; relatedTarget: EventTarget | null }> = []
    nativeButton.addEventListener('pointerout', e => {
      nativeEvents.push({ type: e.type, relatedTarget: (e as MouseEvent).relatedTarget })
    })
    nativeButton.addEventListener('pointerover', e => {
      nativeEvents.push({ type: e.type, relatedTarget: (e as MouseEvent).relatedTarget })
    })
    card.addEventListener('pointerover', e => {
      const target = e.target instanceof window.Element ? e.target : null
      if (target?.closest('[data-dsh-session-caesura-save]')) {
        restEvents.push({ type: e.type, relatedTarget: (e as MouseEvent).relatedTarget })
      }
    })

    const getRestButton = () => card.querySelector<HTMLButtonElement>('[data-dsh-session-caesura-save]')
    const getRestTooltip = () => getRestButton()?.closest<HTMLElement>('[data-test-tooltip]') ?? null
    const makeTooltip = (text: string) => {
      const tip = document.createElement('div')
      tip.setAttribute('role', 'tooltip')
      tip.setAttribute('data-portal', 'true')
      tip.style.visibility = 'visible'
      const span = document.createElement('span')
      span.textContent = text
      tip.append(span)
      tip.getBoundingClientRect = () => createMouseRect(185, 68, 249, 92)
      document.body.append(tip)
      return tip
    }
    const sendKey = (type: 'keydown' | 'keyup', init: { key: string; metaKey?: boolean }) => {
      const event = new window.KeyboardEvent(type, {
        key: init.key,
        metaKey: init.metaKey ?? false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
      })
      roots.act(() => { window.dispatchEvent(event) })
    }

    assert.ok(!getRestButton())

    // 1. Stationary pointer with visible native tooltip -> holding Mod hands off with delayMs=0.
    const nativeTip = makeTooltip('发送消息')
    nativeHovered = true
    nativeButton.dispatchEvent(new TestPointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', clientX: 215, clientY: 115 }))
    nativeEvents.length = 0

    sendKey('keydown', { key: 'Meta' })
    const instantTip = getRestTooltip()
    assert.ok(instantTip)
    assert.equal(instantTip.getAttribute('data-label'), 'save')
    assert.equal(instantTip.getAttribute('data-delay-ms'), '0')
    assert.deepEqual(nativeEvents, [{ type: 'pointerout', relatedTarget: null }])
    assert.deepEqual(restEvents, [{ type: 'pointerover', relatedTarget: null }])

    // 2. Releasing Mod while cursor stays over the send slot hands pointerover back to native send.
    nativeEvents.length = 0
    restEvents.length = 0
    sendKey('keyup', { key: 'Meta', metaKey: true })
    assert.ok(!getRestButton())
    assert.deepEqual(nativeEvents, [{ type: 'pointerover', relatedTarget: null }])

    // 3. Pending hover (no visible native tooltip yet) withdraws native timer and keeps normal delayMs=500.
    nativeTip.remove()
    nativeEvents.length = 0
    restEvents.length = 0
    sendKey('keydown', { key: 'Meta' })
    const delayedTip = getRestTooltip()
    const delayedRest = getRestButton()
    assert.ok(delayedTip && delayedRest)
    assert.equal(delayedTip.getAttribute('data-delay-ms'), '500')
    assert.deepEqual(nativeEvents, [{ type: 'pointerout', relatedTarget: null }])
    assert.deepEqual(restEvents, [{ type: 'pointerover', relatedTarget: null }])

    // Moving pointer away before releasing Mod does NOT dispatch reverse handoff to native button.
    nativeEvents.length = 0
    nativeHovered = false
    roots.act(() => {
      delayedRest.dispatchEvent(new TestPointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: null }))
    })
    sendKey('keyup', { key: 'Meta', metaKey: true })
    assert.ok(!getRestButton())
    assert.deepEqual(nativeEvents, [])

    // 4. Preserved keyboard focus on native send button updates native focus tooltip and hides duplicates on rest hover.
    nativeButton.focus()
    const focusTip = makeTooltip('发送消息')
    sendKey('keydown', { key: 'Meta' })
    const focusedRest = getRestButton()
    assert.ok(focusedRest)
    assert.equal(focusTip.getAttribute('data-dsh-session-caesura-tip'), 'save')
    assert.equal(focusTip.getAttribute('data-dsh-session-caesura-tip-hidden'), null)
    roots.act(() => {
      focusedRest.dispatchEvent(new TestPointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', relatedTarget: null }))
    })
    assert.equal(focusTip.getAttribute('data-dsh-session-caesura-tip'), null)
    assert.equal(focusTip.getAttribute('data-dsh-session-caesura-tip-hidden'), '')
    roots.act(() => {
      focusedRest.dispatchEvent(new TestPointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: null }))
    })
    assert.equal(focusTip.getAttribute('data-dsh-session-caesura-tip'), 'save')
    assert.equal(focusTip.getAttribute('data-dsh-session-caesura-tip-hidden'), null)

    // Voice recording hides !append rest button and must clear the focus tooltip override.
    mounted.rerender(makeTree(true))
    assert.equal(focusTip.getAttribute('data-dsh-session-caesura-tip'), null)
    assert.equal(focusTip.getAttribute('data-dsh-session-caesura-tip-hidden'), null)
    mounted.rerender(makeTree(false))
    sendKey('keyup', { key: 'Meta', metaKey: true })

    const stylesheetText = document.head.querySelector('style')?.textContent ?? ''
    assert.ok(stylesheetText.includes('data-dsh-session-caesura-tip'))
    await roots.unmountAllAsync()
    await ctx.dispose()
    ctx.assertClean()
    assert.equal(document.head.querySelectorAll('style').length, 0)
  } finally {
    if (originalPointerEvent !== undefined) Object.defineProperty(globalThis, 'PointerEvent', originalPointerEvent)
    else Reflect.deleteProperty(globalThis, 'PointerEvent')
    restoreAbort()
    domEnv.restore()
  }
})
