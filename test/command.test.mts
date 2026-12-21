import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { directCommandPrefix, stripTrailingCommand } from '../lib/notes.js'

const require = createRequire(import.meta.url)
const keyOf = (session: string) => `dsh.closing-note.${session}`
const emptyDraft = () => ({ draft: '', draftRev: 0, phase: 'plain', attachmentIds: [], occurrences: [], queue: [] })

function fakeStorage() {
  const data = new Map()
  return {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  }
}

function fakeUiConversation() {
  const chat = {
    timeline: {
      turnOrder: [1],
      turns: new Map([[1, { end: { seq: 42 } }]]),
    },
  }
  return {
    binding: () => ({
      snapshot: { getSnapshot: () => ({ views: { get: key => (key === 'chat' ? chat : undefined) } }) },
    }),
  }
}

test('registers the closing-note command and saves or appends drafts with localized copy', async () => {
  let registration: { id: string; factory: (require: (id: string) => unknown) => { apply: (ctx: unknown) => void } } | undefined
  const mountedStyles: { textContent?: string; remove: () => void }[] = []
  globalThis.window = Object.assign(new EventTarget(), {
    __ModuleLoader__: { load: (entry: typeof registration) => { registration = entry } },
    localStorage: fakeStorage(),
    matchMedia: () => ({ matches: true }),
  }) as unknown as Window & typeof globalThis
  globalThis.document = Object.assign(new EventTarget(), {
    createElement: () => {
      const element = { textContent: '', remove() {} }
      mountedStyles.push(element)
      return element
    },
    documentElement: { dataset: {} },
    head: { append: () => {} },
    querySelector: () => null,
  }) as unknown as Document
  try {
    await import(new URL('../client.js?command-test', import.meta.url).href)
    assert.ok(registration)
    const calls: string[] = []
    const dictionaries = new Map()
    const components = new Map()
    const effects: Array<() => void> = []
    const contributions = new Map()
    const notices: Array<{ level: string; text: string }> = []
    let persistCount = 0
    let draft = emptyDraft()
    const listeners = new Set<() => void>()
    const publish = () => { draft = { ...draft, draftRev: draft.draftRev + 1 }; for (const listener of listeners) listener() }
    const input = {
      get draftSnapshot() { return { text: draft.draft, references: [] } },
      state: {
        getSnapshot: () => draft,
        subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) },
      },
      setDraft: (text: string) => { draft = { ...draft, draft: text }; publish() },
      notify: (level: 'info' | 'error', text: string) => { notices.push({ level, text }) },
      persistCurrentDraft: () => { persistCount++ },
      removeAttachment: () => {},
    }
    const session = {
      getSnapshot: () => ({
        openState: 'open', removed: false, pendingSubmissions: [], subagent: null, running: false,
      }),
    }
    const binding = { sessionId: 'session', ctx: {}, session }
    const commandUi = {
      register: (contribution: { name: string }) => {
        contributions.set(contribution.name, contribution)
        return () => { contributions.delete(contribution.name) }
      },
      dismiss: () => {},
      decorate: () => () => {},
      popupFor: () => undefined,
    }
    const scope = {
      commandUi,
      effect: (install: () => (() => void) | void) => {
        const dispose = install()
        if (typeof dispose === 'function') effects.push(dispose)
        return dispose
      },
    }
    const plugin = registration.factory(id => {
      if (id === 'react') return require('react')
      if (id === 'react/jsx-runtime') return require('react/jsx-runtime')
      if (id === 'react-dom') return { createPortal: (child: unknown) => child }
      if (id === 'react-dom/client') return {}
      if (id === '@deepseek-ai/dsh-client-ui-primitives') {
        return {
          isDarwinDesktop: () => false,
          UserMessageBubble: () => null,
          IconCheckOutlineRegular: () => null,
          IconCopyOutlineRegular: () => null,
          IconSendOutlineRegular: () => null,
          Tooltip: ({ children }: { children: unknown }) => children,
          writeClipboard: async () => true,
          formatQuoteText: (text: string) => text,
        }
      }
      return require(id)
    })
    const ctx = {
      effect: (install: () => (() => void) | void) => {
        const dispose = install()
        if (typeof dispose === 'function') effects.push(dispose)
        return dispose
      },
      inject: (deps: string[], mount: (scope: unknown) => void) => {
        if (!deps.includes('commandUi')) return { dispose: () => {} }
        const local: Array<() => void> = []
        mount({
          commandUi,
          effect: (install: () => (() => void) | void) => {
            const dispose = install()
            if (typeof dispose === 'function') local.push(dispose)
            return dispose
          },
        })
        return { dispose: () => { for (const dispose of local.reverse()) dispose() } }
      },
      get: (name: string) => {
        if (name === 'locale') {
          return {
            register: (namespace: string, dict: unknown) => {
              dictionaries.set(namespace, dict)
              return () => {}
            },
            bind: () => (key: string) => key,
          }
        }
        if (name === 'uiConversation') return fakeUiConversation()
        return undefined
      },
      locale: {
        register: (namespace: string, dict: unknown) => {
          dictionaries.set(namespace, dict)
          return () => {}
        },
        bind: () => (key: string) => key,
      },
      sessions: { binding: (id: string) => (id === 'session' ? binding : undefined) },
      conversation: {
        blocks: { storeFor: () => ({ subscribe: () => () => {}, getSnapshot: () => undefined }) },
        input: { for: () => input },
        resolveDraftAttachments: () => [],
        releaseDraftAttachments: () => {},
      },
      slots: {
        inject: (_name: string, install: () => () => void) => install(),
        register: (options: { name: string }, component: unknown) => {
          components.set(options.name, component)
          return () => {}
        },
      },
    }
    plugin.apply(ctx)
    assert.ok(dictionaries.has('dsh-session-caesura'))
    assert.ok(components.has('conversation.input.right'))
    assert.ok(components.has('conversation.chat.turnTail'))
    const contribution = contributions.get('closing-note') as {
      label(): string
      description(): string
      available(session: { sessionId: string }): boolean
      ui: { kind: string; run(session: { sessionId: string }): void }
    }
    assert.ok(contribution)
    assert.equal(contribution.label(), 'commandLabel')
    assert.equal(contribution.description(), 'commandDescription')
    assert.equal(contribution.ui.kind, 'action')
    draft = { ...draft, draft: '/closing-note' }
    assert.equal(contribution.available({ sessionId: 'session' }), true)
    draft = { ...draft, draft: '正文/closing-note' }
    assert.equal(contribution.available({ sessionId: 'session' }), true)
    draft = { ...draft, draft: '正文' }
    assert.equal(contribution.available({ sessionId: 'session' }), false)

    // Native menu pick: the command token is consumed before the action runs.
    draft = { ...draft, draft: '第一段内容', phase: 'plain' }
    contribution.ui.run({ sessionId: 'session' })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(draft.draft, '')
    assert.equal(persistCount, 1)
    assert.deepEqual(notices.at(-1), { level: 'info', text: 'saved' })
    assert.deepEqual(JSON.parse(window.localStorage.getItem(keyOf('session'))).text, '第一段内容')
    assert.equal(JSON.parse(window.localStorage.getItem(keyOf('session'))).endSeq, 42)

    // Existing note: another command appends a paragraph.
    draft = { ...draft, draft: '第二段内容', phase: 'plain' }
    contribution.ui.run({ sessionId: 'session' })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(JSON.parse(window.localStorage.getItem(keyOf('session'))).text, '第一段内容\n\n第二段内容')
    assert.equal(draft.draft, '')

    // Refusal keeps the draft and reports why.
    draft = { ...draft, draft: '' }
    contribution.ui.run({ sessionId: 'session' })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(notices.at(-1), { level: 'error', text: 'commandEmpty' })
    calls.push('done')

    for (const dispose of effects.reverse()) dispose()
    assert.equal(contributions.has('closing-note'), false)
    assert.ok(mountedStyles.length > 0)
    assert.deepEqual(calls, ['done'])
  } finally {
    delete (globalThis as { window?: unknown }).window
    delete (globalThis as { document?: unknown }).document
  }
})

test('direct command syntax strips only a trailing command token', () => {
  assert.equal(directCommandPrefix('正文/closing-note', '/closing-note'), '正文')
  assert.equal(directCommandPrefix('hello/closing-note', '/closing-note'), 'hello')
  assert.equal(directCommandPrefix('正文 /closing-note', '/closing-note'), undefined)
  assert.equal(directCommandPrefix('正文，/closing-note', '/closing-note'), undefined)
  assert.equal(directCommandPrefix('/closing-note', '/closing-note'), undefined)
  assert.equal(directCommandPrefix('正文/closing', '/closing-note'), undefined)
  assert.deepEqual(
    stripTrailingCommand({
      text: '正文/closing-note',
      references: [{ offset: 0, length: 2, source: 'file', ref: 'a.md', label: 'a.md', clipboardText: '正文' }],
    }, '/closing-note'),
    {
      text: '正文',
      references: [{ offset: 0, length: 2, source: 'file', ref: 'a.md', label: 'a.md', clipboardText: '正文' }],
    },
  )
  assert.equal(stripTrailingCommand({
    text: '正文/closing-note',
    references: [{ offset: 1, length: 5, source: 'file', ref: 'a.md', label: 'a.md', clipboardText: '正文/clo' }],
  }, '/closing-note'), undefined)
})
