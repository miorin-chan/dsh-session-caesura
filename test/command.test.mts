import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  createTestContext,
  installDomEnvironment,
  loadClientBundle,
} from '@miorin/dsh-plugin-test-kit'
import { createCommandTest } from '@miorin/dsh-plugin-test-kit/command-test'
import type { DraftSnapshot } from '@deepseek-ai/dsh-client-ui-conversation/client'

const RESOLVE_ROOT = fileURLToPath(new URL('..', import.meta.url))
const keyOf = (session: string) => `dsh.closing-note.${session}`

function fakeUiConversation(turnOrder: number[]) {
  const chat = {
    timeline: {
      turnOrder,
      turns: new Map([[1, { end: { seq: 42 } }]]),
    },
  }
  return {
    binding: () => ({
      snapshot: { getSnapshot: () => ({ views: { get: (key: string) => (key === 'chat' ? chat : undefined) } }) },
    }),
  }
}

test('registers leading /closing-note claim command with localized search, references, quotes, and refusals', async t => {
  const domEnv = installDomEnvironment({ fromUrl: import.meta.url })
  domEnv.window.matchMedia = () => ({ matches: true }) as MediaQueryList
  const app = createCommandTest({ resolveFrom: RESOLVE_ROOT, locale: 'en', sessionId: 'session-1' })
  t.after(() => {
    app.dispose()
    domEnv.restore()
  })

  const loaded = loadClientBundle(new URL('../client.js', import.meta.url), {
    expectedId: '@miorin/dsh-session-caesura',
    primitiveOverrides: {
      isDarwinDesktop: () => false,
      UserMessageBubble: () => null,
      IconCheckOutlineRegular: () => null,
      IconCopyOutlineRegular: () => null,
      IconSendOutlineRegular: () => null,
      Tooltip: ({ children }: { children?: unknown }) => children,
      writeClipboard: async () => true,
      formatQuoteText: (text: string) => text,
    },
  })

  let currentDraft: DraftSnapshot = { text: '', references: [] }
  let setDraftCalls = 0
  const turnOrder = [1]
  const inputAdapter = {
    get draftSnapshot() { return currentDraft },
    state: app.input.state,
    setDraft: (text: string) => {
      setDraftCalls++
      currentDraft = { text, references: [] }
      app.input.setDraft(text)
    },
    notify: (level: string, text: string) => app.input.notify(level, text),
    persistCurrentDraft: () => {},
    removeAttachment: () => {},
  }
  const session = {
    getSnapshot: () => ({
      openState: 'open', removed: false, inbox: { hasUnsettled: false }, subagent: null, running: false,
    }),
  }
  const binding = { sessionId: 'session-1', ctx: app.actx, session }
  const ctx = createTestContext({
    activeLocale: 'en',
    services: {
      inputTriggers: app.inputTriggers,
      uiConversation: fakeUiConversation(turnOrder),
      sessions: { binding: (id: string) => (id === 'session-1' ? binding : undefined) },
      conversation: {
        blocks: { storeFor: () => ({ subscribe: () => () => {}, getSnapshot: () => undefined }) },
        input: { for: () => inputAdapter },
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

  const editDraft = async (draft: DraftSnapshot, attachmentIds: readonly string[] = []) => {
    currentDraft = draft
    await app.edit(draft.text, attachmentIds)
  }

  // Appears only at the leading position with localized face and hint.
  await editDraft({ text: '/', references: [] })
  assert.deepEqual(app.rows().map(row => row.name), ['closing-note'])
  const [row] = app.rows()
  assert.equal(row.label, 'Save as closing note')
  assert.equal(row.hint, 'Write a closing note')
  assert.equal(row.description, 'Save text and attachments as a closing note at the end of this conversation')

  await editDraft({ text: 'prefix /', references: [] })
  assert.deepEqual(app.rows(), [])

  // Searches label and name, not description.
  await editDraft({ text: '/save', references: [] })
  assert.deepEqual(app.rows().map(row => row.name), ['closing-note'])
  await editDraft({ text: '/attachments', references: [] })
  assert.deepEqual(app.rows(), [])

  // Menu pick and Space enter claimed mode without executing or saving.
  await editDraft({ text: '/closing', references: [] })
  app.pick('closing-note')
  await app.flush()
  assert.equal(app.claim?.token, '/closing-note ')
  assert.equal(app.claim?.hint, 'Write a closing note')
  assert.equal(app.claim?.attachments, true)
  assert.equal(domEnv.localStorage.getItem(keyOf('session-1')), null)

  await editDraft({ text: '/closing-note', references: [] })
  assert.equal(app.controller.onSpace(), true)
  await app.flush()
  assert.equal(app.claim?.token, '/closing-note ')
  assert.equal(domEnv.localStorage.getItem(keyOf('session-1')), null)

  // Draft restore resolves the claim via matchClaim.
  const restored = await app.controller.resolveClaim('/closing-note', new AbortController().signal)
  assert.equal(restored?.token, '/closing-note ')
  assert.equal(restored?.attachments, true)

  // Direct submission with shifted reference & quote offsets leaves composer clearing to DSH.
  const quoteText = '> quoted'
  await editDraft({
    text: '/closing-note @a.md > quoted',
    command: { token: '/closing-note ' },
    references: [{
      offset: 14, length: 5, source: 'file', ref: 'a.md', label: 'a.md', clipboardText: '@a.md',
    }],
    quotes: [{ offset: 20, length: quoteText.length, text: 'quoted' }],
  })
  const firstOutcome = await app.adjudicate()
  assert.ok(firstOutcome && firstOutcome !== 'handled' && 'claim' in firstOutcome)
  const prevState = app.input.state.getSnapshot()
  app.input.state.set({ ...prevState, phase: 'submitting' })
  const firstResult = await firstOutcome.claim.submit('@a.md > quoted', app.actx, [])
  app.input.state.set(prevState)
  assert.deepEqual(firstResult, { kind: 'success', text: 'Closing note saved' })
  assert.equal(setDraftCalls, 0, 'claim.submit lets DSH clear the draft on success')
  assert.deepEqual(JSON.parse(domEnv.localStorage.getItem(keyOf('session-1'))!), {
    text: '@a.md > quoted',
    references: [{
      offset: 0, length: 5, source: 'file', ref: 'a.md', label: 'a.md', clipboardText: '@a.md',
    }],
    quotes: [{ offset: 6, length: quoteText.length, text: 'quoted' }],
    endSeq: 42,
    attachments: [],
    savedAt: JSON.parse(domEnv.localStorage.getItem(keyOf('session-1'))!).savedAt,
  })

  // Attachment-bearing command passes matchEnter adjudication.
  await editDraft({ text: '/closing-note with file', references: [] }, ['att-1'])
  const withAttachment = await app.adjudicate()
  assert.ok(withAttachment && withAttachment !== 'handled' && 'claim' in withAttachment)
  assert.equal(withAttachment.claim.attachments, true)

  // Appending second paragraph via leading command.
  await editDraft({ text: '/closing-note second paragraph', references: [] })
  const secondOutcome = await app.adjudicate()
  assert.ok(secondOutcome && secondOutcome !== 'handled' && 'claim' in secondOutcome)
  assert.deepEqual(await secondOutcome.claim.submit('second paragraph', app.actx, []), {
    kind: 'success',
    text: 'Closing note saved',
  })
  assert.equal(
    JSON.parse(domEnv.localStorage.getItem(keyOf('session-1'))!).text,
    '@a.md > quoted\n\nsecond paragraph',
  )

  // Empty command refuses cleanly.
  await editDraft({ text: '/closing-note   ', references: [] })
  const emptyOutcome = await app.adjudicate()
  assert.ok(emptyOutcome && emptyOutcome !== 'handled' && 'claim' in emptyOutcome)
  assert.deepEqual(await emptyOutcome.claim.submit('  ', app.actx, []), {
    kind: 'error',
    text: 'Type a closing note or attach a file after /closing-note',
  })

  // Storage failure returns saveFailed error without clearing.
  domEnv.localStorage.setBlocked({ write: true })
  await editDraft({ text: '/closing-note blocked', references: [] })
  const blockedOutcome = await app.adjudicate()
  assert.ok(blockedOutcome && blockedOutcome !== 'handled' && 'claim' in blockedOutcome)
  assert.deepEqual(await blockedOutcome.claim.submit('blocked', app.actx, []), {
    kind: 'error',
    text: 'Could not save the note. Your draft is still in the composer.',
  })
  domEnv.localStorage.setBlocked(false)

  // Unavailable session refuses cleanly.
  domEnv.localStorage.removeItem(keyOf('session-1'))
  turnOrder.length = 0
  await editDraft({ text: '/closing-note no turn', references: [] })
  const unavailableOutcome = await app.adjudicate()
  assert.ok(unavailableOutcome && unavailableOutcome !== 'handled' && 'claim' in unavailableOutcome)
  assert.deepEqual(await unavailableOutcome.claim.submit('no turn', app.actx, []), {
    kind: 'error',
    text: 'This conversation cannot save a closing note right now',
  })

  await ctx.dispose()
  ctx.assertClean()
  assert.deepEqual([...app.sources].map(s => s.name), ['command'])
  assert.equal(domEnv.document.head.querySelectorAll('style').length, 0)
})
