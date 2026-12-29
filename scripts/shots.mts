import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { bySel, click, composer, fixtureText, pointerAway, sendDraft, setWindowViewport, typeDraft, windowTarget, type Page, type Pilot, type SceneContext } from '@miorin/dsh-plugin-shots'

const saveButton = bySel('[data-dsh-session-caesura-save]')
const noteCard = bySel('[data-dsh-session-caesura]')
const composerCard = bySel('[data-composer-card]')
const lastAssistantRow = (reply: string) => `[...document.querySelectorAll('[data-chat-node-key]')].filter(row => row.innerText.includes(${JSON.stringify(reply)})).at(-1) ?? null`
const conversationRoot = (reply: string) => `(() => {
  const row = ${lastAssistantRow(reply)}
  const card = ${composerCard}
  if (!row || !card) return null
  let parent = row.parentElement
  while (parent && !parent.contains(card)) parent = parent.parentElement
  return parent
})()`

async function prepareCaesuraNote(page: Page, context: SceneContext, options: { singleTurn?: boolean } = {}) {
  const zh = context.locale === 'zh'
  const firstPrompt = zh ? '先检查一下浅色和深色主题的截图规范。' : 'Check the screenshot guidelines for light and dark themes.'
  const secondPrompt = zh ? '发布前还有哪些步骤要先确认？' : 'Which steps should we confirm before release?'
  const firstNote = zh ? '浅色与深色截图已核对，对比度达标。' : 'Light and dark screenshots checked; contrast passes.'
  const secondNote = zh ? '明早补上变更日志后再发版。' : 'Add the changelog tomorrow morning, then release.'
  const combinedNote = `${firstNote}\n\n${secondNote}`
  const reply = fixtureText(context.locale).reply
  if (!await page.eval(`Boolean((${noteCard})?.querySelector('.dsh-cn-stack')?.innerText.includes(${JSON.stringify(secondNote)}))`)) {
    if (!options.singleTurn) {
      await sendDraft(page, firstPrompt)
      await page.waitFor(`document.querySelectorAll('[data-clock="end"]').length >= 1`)
    }
    const expectedTurns = options.singleTurn ? 1 : 2
    await sendDraft(page, secondPrompt)
    await page.waitFor(`document.querySelectorAll('[data-clock="end"]').length >= ${expectedTurns} && Boolean(document.querySelector('[data-dsh-cn-anchor]'))`)

    // Save the first closing note by holding the primary modifier and clicking the rest button.
    await typeDraft(page, firstNote)
    const mac = Boolean(await page.eval('/mac|iphone|ipad/iu.test(navigator.platform)'))
    const modKey = mac ? 'Meta' : 'Control'
    const modCode = mac ? 'MetaLeft' : 'ControlLeft'
    const modVk = mac ? 91 : 17
    const modFlag = mac ? 4 : 2

    await page.session.send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: modKey, code: modCode, windowsVirtualKeyCode: modVk, modifiers: modFlag,
    })
    try {
      await page.waitFor(`(() => {
        const btn = ${saveButton}
        return Boolean(btn && !btn.disabled && btn.getClientRects().length > 0)
      })()`)
      const savePoint = await page.center(saveButton)
      if (savePoint === null) throw new Error('Caesura rest save button is missing')
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'] as const) {
        await page.session.send('Input.dispatchMouseEvent', {
          type, ...savePoint, button: 'left', buttons: type === 'mousePressed' ? 1 : undefined,
          clickCount: type === 'mouseMoved' ? undefined : 1, modifiers: modFlag,
        })
      }
    } finally {
      await page.session.send('Input.dispatchKeyEvent', {
        type: 'keyUp', key: modKey, code: modCode, windowsVirtualKeyCode: modVk, modifiers: 0,
      })
    }

    await page.waitFor(`Boolean((${noteCard})?.querySelector('.dsh-cn-stack')?.innerText.includes(${JSON.stringify(firstNote)}))`)

    // Append a second paragraph using the persistent rest button without holding a modifier.
    await typeDraft(page, secondNote)
    await page.waitFor(`(() => {
      const btn = ${saveButton}
      return Boolean(btn && btn.dataset.append === 'true' && !btn.disabled)
    })()`)
    await click(page, saveButton, 'Caesura persistent rest append button')
  }

  const witness = await page.waitFor(`(() => {
    const card = ${noteCard}
    const rest = ${saveButton}
    const input = document.querySelector(${JSON.stringify(composer)})
    if (!card || !rest || rest.dataset.append !== 'true') return false
    if ((input?.innerText ?? '').trim() !== '') return false
    const title = card.querySelector('.dsh-cn-title')?.innerText.trim()
    const body = card.querySelector('.dsh-cn-stack')?.innerText.trim()
    const time = card.querySelector('.dsh-cn-time')?.innerText.trim()
    const actions = [...card.querySelectorAll('.dsh-cn-action')].map(btn => ({
      label: btn.getAttribute('aria-label'),
      unavailable: btn.hasAttribute('data-unavailable'),
    }))
    if (body !== ${JSON.stringify(combinedNote)} || !time || actions.length !== 3
      || actions.some(action => action.unavailable)) return false
    return { title, body, hasTime: /^\\d{2}:\\d{2}$/u.test(time), actions: actions.map(a => a.label),
      appendLabel: rest.getAttribute('aria-label') }
  })()`)

  await page.eval('document.activeElement?.blur?.()')
  await pointerAway(page)
  return { reply, witness }
}

const pilot: Pilot = {
  locales: ['zh', 'en'],
  async seed({ home }) {
    const patch = join(home, 'profiles/web/cordis.patch.yml')
    const content = await readFile(patch, 'utf8')
    await writeFile(patch, content.replace('name: Fixture model', 'name: DeepSeek'))
  },
  scenes: [
    {
      id: 'main',
      async capture(page, context) {
        const { reply, witness } = await prepareCaesuraNote(page, context)
        const root = conversationRoot(reply)
        assert.ok(await page.eval(`Boolean(${root})`), 'Could not locate conversation container')
        return {
          finder: root,
          frame: [lastAssistantRow(reply), noteCard, composerCard],
          padding: 6,
          witness,
        }
      },
    },
    {
      id: 'window',
      explicit: true,
      async capture(page, context) {
        await setWindowViewport(page)
        const { witness } = await prepareCaesuraNote(page, context, { singleTurn: true })
        await page.eval(`(${noteCard})?.scrollIntoView({ block: 'end', behavior: 'instant' })`)
        await page.waitFor(`(() => {
          const card = ${noteCard}
          const comp = ${composerCard}
          if (!card || !comp) return false
          const cr = card.getBoundingClientRect()
          const mr = comp.getBoundingClientRect()
          return cr.top >= 0 && cr.bottom <= mr.top - 4 && mr.bottom <= innerHeight
        })()`)
        await pointerAway(page)
        return windowTarget(witness)
      },
    },
  ],
}

export default pilot
