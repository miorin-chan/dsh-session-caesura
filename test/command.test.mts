import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createObservableSource,
  createTestContext,
  installDomEnvironment,
  loadClientBundle,
} from '@miorin/dsh-plugin-test-kit'
import { stripTrailingCommand } from '../lib/notes.js'

const keyOf = (session: string) => `dsh.closing-note.${session}`
const emptyDraft = () => ({ draft: '', draftRev: 0, phase: 'plain', attachmentIds: [], occurrences: [], queue: [] })

function fakeUiConversation() {
  const chat = {
    timeline: {
      turnOrder: [1],
      turns: new Map([[1, { end: { seq: 42 } }]]),
    },
  }
  return {
    binding: () => ({
      snapshot: { getSnapshot: () => ({ views: { get: (key: string) => (key === 'chat' ? chat : undefined) } }) },
    }),
  }
}

test('registers the closing-note command and saves or appends drafts with localized copy', async () => {
  const domEnv = installDomEnvironment({ fromUrl: import.meta.url })
  domEnv.window.matchMedia = () => ({ matches: true }) as MediaQueryList
  try {
    const loaded = loadClientBundle(new URL('../client.js', import.meta.url), {
      expectedId: '@miorin/dsh-session-caesura',
      primitiveOverrides: {
        isDarwinDesktop: () => false,
        UserMessageBubble: () => null,
        IconCheckOutlineRegular: () => null,
        IconCopyOutlineRegular: () => null,
        IconSendOutlineRegular: () => null,
        Tooltip: ({ children }: { children: unknown }) => children,
        writeClipboard: async () => true,
        formatQuoteText: (text: string) => text,
      },
    })
    const calls: string[] = []
    const contributions = new Map<string, {
      label(): string
      description(): string
      available(session: { sessionId: string }): boolean
      ui: { kind: string; run(session: { sessionId: string }): void }
    }>()
    const notices: Array<{ level: string; text: string }> = []
    let persistCount = 0
    const draftSource = createObservableSource(emptyDraft())
    const setRawDraft = (next: Partial<ReturnType<typeof emptyDraft>>) => {
      draftSource.set(prev => ({ ...prev, ...next }))
    }
    const input = {
      get draftSnapshot() { return { text: draftSource.getSnapshot().draft, references: [] } },
      state: draftSource,
      setDraft: (text: string) => {
        draftSource.set(prev => ({ ...prev, draft: text, draftRev: prev.draftRev + 1 }))
      },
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
      register: (contribution: {
        name: string
        label(): string
        description(): string
        available(session: { sessionId: string }): boolean
        ui: { kind: string; run(session: { sessionId: string }): void }
      }) => {
        contributions.set(contribution.name, contribution)
        return () => { contributions.delete(contribution.name) }
      },
      dismiss: () => {},
      decorate: () => () => {},
      popupFor: () => undefined,
    }
    const ctx = createTestContext({
      activeLocale: 'en',
      services: {
        commandUi,
        uiConversation: fakeUiConversation(),
        sessions: { binding: (id: string) => (id === 'session' ? binding : undefined) },
        conversation: {
          blocks: { storeFor: () => ({ subscribe: () => () => {}, getSnapshot: () => undefined }) },
          input: { for: () => input },
          resolveDraftAttachments: () => [],
          releaseDraftAttachments: () => {},
        },
      },
    })
    loaded.plugin.apply(ctx)
    assert.ok(ctx.locale.hasNamespace('dsh-session-caesura'))
    assert.ok(ctx.slots.has('conversation.input.right'))
    assert.ok(ctx.slots.has('conversation.chat.turnTail'))
    assert.equal(domEnv.document.head.querySelectorAll('style').length, 1)
    const contribution = contributions.get('closing-note')
    assert.ok(contribution)
    assert.equal(contribution.label(), 'Save as closing note')
    assert.equal(contribution.description(), 'Save the entered text as a closing note at the end of this conversation')
    assert.equal(contribution.ui.kind, 'action')
    setRawDraft({ draft: '/closing-note' })
    assert.equal(contribution.available({ sessionId: 'session' }), true)
    setRawDraft({ draft: '正文/closing-note' })
    assert.equal(contribution.available({ sessionId: 'session' }), true)
    setRawDraft({ draft: '正文' })
    assert.equal(contribution.available({ sessionId: 'session' }), false)

    // Native menu pick: the command token is consumed before the action runs.
    setRawDraft({ draft: '第一段内容', phase: 'plain' })
    contribution.ui.run({ sessionId: 'session' })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(draftSource.getSnapshot().draft, '')
    assert.equal(persistCount, 1)
    assert.deepEqual(notices.at(-1), { level: 'info', text: 'Closing note saved' })
    assert.deepEqual(JSON.parse(domEnv.localStorage.getItem(keyOf('session'))!).text, '第一段内容')
    assert.equal(JSON.parse(domEnv.localStorage.getItem(keyOf('session'))!).endSeq, 42)

    // Existing note: another command appends a paragraph.
    setRawDraft({ draft: '第二段内容', phase: 'plain' })
    contribution.ui.run({ sessionId: 'session' })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(JSON.parse(domEnv.localStorage.getItem(keyOf('session'))!).text, '第一段内容\n\n第二段内容')
    assert.equal(draftSource.getSnapshot().draft, '')

    // Refusal keeps the draft and reports why.
    setRawDraft({ draft: '' })
    contribution.ui.run({ sessionId: 'session' })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(notices.at(-1), { level: 'error', text: 'Enter something in the composer first' })
    calls.push('done')

    await ctx.dispose()
    ctx.assertClean([draftSource])
    assert.equal(contributions.has('closing-note'), false)
    assert.equal(domEnv.document.head.querySelectorAll('style').length, 0)
    assert.deepEqual(calls, ['done'])
  } finally {
    domEnv.restore()
  }
})

test('direct command syntax strips only a trailing command token', () => {
  for (const prefix of ['正文', 'hello', '正文 ', '正文，', '']) {
    assert.equal(stripTrailingCommand({ text: `${prefix}/closing-note`, references: [] }, '/closing-note')?.text, prefix)
  }
  assert.equal(stripTrailingCommand({ text: '正文/closing', references: [] }, '/closing-note'), undefined)
  assert.equal(stripTrailingCommand({
    text: '/task/closing-note', command: { token: '/task/closing-note ' }, references: [],
  }, '/closing-note'), undefined, 'never truncate a semantic command chip')
  assert.deepEqual(stripTrailingCommand({
    text: '/task next/closing-note', command: { token: '/task ' }, references: [],
  }, '/closing-note'), { text: '/task next', command: { token: '/task ' }, references: [] })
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
