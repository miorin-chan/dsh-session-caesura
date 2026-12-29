import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createObservableSource, createTestContext, installDomEnvironment, loadClientBundle } from '@miorin/dsh-plugin-test-kit'

const key = 'dsh.closing-note.s'
const acp = { view: 'conversation', conversationId: 's', profileId: 'p', acpSessionId: 'remote' }
const file = new File(['saved data'], 'note.txt', { type: 'text/plain' })
const raw = JSON.stringify({
  endSeq: 42, text: 'Read @spec', attachments: [{ id: 1, kind: 'file', name: file.name, type: file.type }],
  references: [{ offset: 5, length: 5, source: 'file', ref: 'spec.txt', clipboardText: '@spec', label: 'spec' }],
})

// Only the asynchronous reads and deletions of an already saved File are needed here.
function installMedia(t: TestContext) {
  const files = new Map([[1, file]])
  function request<T>(result: T) {
    const pending = { result, onsuccess() {} }
    queueMicrotask(() => pending.onsuccess())
    return pending
  }
  const db = {
    close() {},
    transaction() {
      const tx = {
        objectStore: () => ({ get: (id: number) => request(files.get(id)), delete: (id: number) => request(files.delete(id)) }),
        oncomplete() {},
      }
      queueMicrotask(() => queueMicrotask(() => tx.oncomplete()))
      return tx
    },
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: { open: () => request(db) } })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'indexedDB', original)
    else Reflect.deleteProperty(globalThis, 'indexedDB')
  })
  return files
}

async function renderNote(t: TestContext) {
  const dom = installDomEnvironment({ fromUrl: import.meta.url, initialStorage: { [key]: raw } })
  dom.window.matchMedia = () => ({ matches: true }) as MediaQueryList
  const files = installMedia(t)
  const loaded = loadClientBundle(new URL('../client.js', import.meta.url))
  const roots = loaded.createRootManager()
  const session = { openState: 'open', removed: false, pendingSubmissions: [] as string[], subagent: null }
  const binding = { sessionId: 's', ctx: {}, session: { getSnapshot: () => session } }
  const input = { phase: 'plain', draft: '', attachmentIds: [] }
  const notices: string[] = []
  const shell = {
    draftSnapshot: { text: '', references: [] }, state: { getSnapshot: () => input },
    notify: (_level: string, message: string) => notices.push(message),
  }
  const blocked = new Set<string>()
  const active = createObservableSource<Partial<typeof acp>>(acp)
  const uploads = createObservableSource({ tmp: { status: 'uploading' } })
  const staged: File[] = []
  const released: string[] = []
  const sent: { text: string; ids: string[]; mode: string; accept?: () => void }[] = []
  const receipt = Promise.withResolvers<{ kind: string }>()
  const ctx = createTestContext({ services: {
    sessions: { binding: () => binding },
    remoteAccess: { source: (_kind: string, _id: string, action: string) => ({ getSnapshot: () => !blocked.has(action) }) },
    acpActiveSession: active,
    inputTriggers: {
      registerSource: () => () => {},
      sessionOf: () => ({ serializeReference: async (_source: string, ref: string) => ref }),
    },
    conversation: {
      blocks: { storeFor: () => ({ subscribe: () => () => {}, getSnapshot: () => undefined }) },
      input: { for: () => shell }, fileUploads: uploads,
      createDrafts(_id: string, files: File[]) { staged.push(...files); return [{ id: 'tmp' }] },
      releaseDraftAttachments(attachments: { id: string }[]) { released.push(...attachments.map(item => item.id)) },
      sendSession(_session: unknown, text: string, ids: string[], mode: string, _signal: AbortSignal, accept?: () => void) {
        sent.push({ text, ids, mode, accept })
        return receipt.promise
      },
    },
  } })
  t.after(async () => {
    await roots.unmountAllAsync()
    await ctx.dispose()
    dom.restore()
  })
  loaded.plugin.apply(ctx)
  const mount = () => roots.mountSlot(ctx.slots.require('conversation.chat.turnTail'), { ownerProps: {
    sessionId: 's', turn: { end: { seq: 42 } }, t: (key: string) => key,
    useInput: select => select(input), useSession: select => select(session), useAccess: () => true,
  } }).container
  const tick = () => new Promise<void>(resolve => setImmediate(resolve))
  const act = (run: () => void) => roots.act(async () => { run(); await tick() })
  const card = mount()
  await act(() => {})
  const click = (container = card) => container.querySelector<HTMLButtonElement>('button[aria-label="send"]')!.click()
  const upload = (status = 'ready') => act(() => uploads.set({ tmp: { status } }))
  return { dom, files, card, click, mount, act, upload, active, session, input, blocked, notices, staged, released, sent, receipt }
}

test('two mounted copies without Web Locks can submit the same note only once', async t => {
  const f = await renderNote(t)
  assert.equal(navigator.locks, undefined)
  const other = f.mount()
  await f.act(() => { f.click(); f.click(other) })
  await f.upload()
  assert.equal(f.sent.length, 1)
  await f.act(() => f.receipt.resolve({ kind: 'success' }))
  assert.equal(f.sent.length, 1)
  assert.equal(f.dom.localStorage.getItem(key), null)
  assert.ok(!other.querySelector('section'))
})

test('early acceptance transfers the files and wins over a late transport error', async t => {
  const f = await renderNote(t)
  await f.act(f.click)
  assert.deepEqual(f.staged, [file])
  await f.upload()
  const [{ text, ids, mode, accept }] = f.sent
  assert.deepEqual({ text, ids, mode }, { text: 'Read spec.txt', ids: ['tmp'], mode: 'queue' })
  assert.equal(f.dom.localStorage.getItem(key), raw)
  assert.ok(accept)
  await f.act(accept)
  assert.equal(f.dom.localStorage.getItem(key), null)
  assert.equal(f.files.size, 0)
  await f.act(() => f.receipt.reject(new Error('late response')))
  assert.deepEqual(f.released, [])
  assert.ok(!f.card.querySelector('section'))
})

test('switching from native to ACP while reading the note prevents even the upload', async t => {
  const f = await renderNote(t)
  f.active.set({ view: 'none' })
  await f.act(() => { f.click(); f.active.set(acp) })
  assert.deepEqual(f.staged, [])
  assert.equal(f.sent.length, 0)
  assert.equal(f.card.querySelector('[role="status"]')?.textContent, 'sendTargetChanged')
  assert.equal(f.dom.localStorage.getItem(key), raw)
})

test('missing local media cannot silently turn an attachment into a text-only message', async t => {
  const f = await renderNote(t)
  f.files.clear()
  await f.act(f.click)
  assert.deepEqual(f.staged, [])
  assert.equal(f.sent.length, 0)
  assert.equal(f.card.querySelector('[role="status"]')?.textContent, 'sendFailed')
  assert.equal(f.dom.localStorage.getItem(key), raw)
})

test('upload failure and rejected admission release only temporary files, allowing retry', async t => {
  const f = await renderNote(t)
  await f.act(f.click)
  await f.upload('error')
  assert.equal(f.sent.length, 0)
  assert.deepEqual(f.released, ['tmp'])
  assert.equal(f.card.querySelector('[role="status"]')?.textContent, 'sendFailed')
  await f.upload()
  await f.act(f.click)
  assert.equal(f.sent.length, 1)
  await f.act(() => f.receipt.resolve({ kind: 'error' }))
  assert.deepEqual(f.released, ['tmp', 'tmp'])
  assert.equal(f.dom.localStorage.getItem(key), raw)
  assert.equal(f.files.get(1), file)
  assert.equal(f.card.querySelector('section')?.hasAttribute('data-send-hidden'), false)
})

test('updates in an unrelated ACP session cannot interrupt a native send or remove a newer local copy', async t => {
  const f = await renderNote(t)
  f.active.set({ ...acp, conversationId: 'elsewhere' })
  await f.act(f.click)
  f.active.set({ view: 'none' })
  await f.upload()
  assert.equal(f.sent.length, 1)
  const newer = JSON.stringify({ ...JSON.parse(raw), text: 'Read @spec again' })
  f.dom.localStorage.setItem(key, newer)
  await f.act(() => f.receipt.resolve({ kind: 'success' }))
  assert.equal(f.dom.localStorage.getItem(key), newer)
  assert.equal(f.files.get(1), file)
})

for (const change of ['profile', 'remote', 'takeover', 'new draft', 'submission', 'session/prompt', 'fileUploads/upload', 'note'] as const) {
  test(`a change during attachment upload cancels the send (${change})`, async t => {
    const f = await renderNote(t)
    await f.act(f.click)
    assert.deepEqual(f.staged, [file])
    const replacement = JSON.stringify({ text: 'edited elsewhere', endSeq: 42 })
    switch (change) {
      case 'profile': f.active.set({ ...acp, profileId: 'other' }); break
      case 'remote': f.active.set({ ...acp, acpSessionId: 'new-id' }); break
      case 'takeover': f.active.set({ view: 'none' }); break
      case 'new draft': f.input.draft = 'working'; break
      case 'submission': f.session.pendingSubmissions.push('other'); break
      case 'note': f.dom.localStorage.setItem(key, replacement); break
      default: f.blocked.add(change)
    }
    await f.upload()
    assert.equal(f.sent.length, 0)
    assert.deepEqual(f.released, ['tmp'])
    assert.equal(f.dom.localStorage.getItem(key), change === 'note' ? replacement : raw)
    assert.equal(f.files.get(1), file)
    assert.equal(f.input.draft, change === 'new draft' ? 'working' : '')
    if (change !== 'note') {
      assert.equal(f.card.querySelector('[role="status"]')?.textContent,
        ['profile', 'remote', 'takeover'].includes(change) ? 'sendTargetChanged' : 'sendFailed')
    }
  })
}

test('blocked cleanup warns the user and a remount cannot resubmit the accepted note', async t => {
  const f = await renderNote(t)
  await f.act(f.click)
  await f.upload()
  f.dom.localStorage.setBlocked({ write: true })
  await f.act(() => f.receipt.resolve({ kind: 'success' }))
  assert.equal(f.dom.localStorage.getItem(key), raw)
  assert.ok(!f.mount().querySelector('section'))
  assert.equal(f.notices.length, 1)
  assert.deepEqual(f.released, [])
})
