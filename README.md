# Caesura

[简体中文](README.zh.md)

Save a private closing note at the end of a conversation to record progress or takeaways without continuing the turn.

- After a turn finishes, hold `Mod` (`⌘` on macOS, `Ctrl` on Windows/Linux) and click `𝄽`
  or press `Mod+Enter` to save the first closing note.
- Once a note exists, `𝄽` stays at the send slot so clicking it or pressing `Enter` appends your draft (preserving text,
  `@` mentions, quotes, and files in this browser).
- Or start the draft with `/closing-note` (choose it from the slash menu or press `Space`),
  type your note, and press `Enter`.
  Both `Enter` and the send button keep a leading `/closing-note` local even when pasted.
  If saving is unavailable, the draft stays in place.
  Other leading `/` commands continue to go to DSH even when a closing note already exists.
- These shortcuts also work in ACP conversations.
  Before you save the first note, ordinary `Enter` still sends a message.
- Use **Copy**, **Rewind** (restores to an empty composer for editing), or **Send** (submits as a message,
  including leading slash text) beside the saved timestamp.
  If the recipient changes while preparing attachments, check the recipient and send again.
  A rejected message stays in the note.
  Acceptance removes that copy, even while the card is fading out.

Run `pnpm install` in this directory, select it in **Plugins → Add plugin**, and enable **Caesura · Closing note**.

## Screenshots

A saved two-paragraph closing note at turn end with **Copy**, **Rewind**, and **Send** actions,
and the persistent `𝄽` rest button in the composer, in the document's interface language.

<picture> <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/main-en-dark.png">
<img width="630" alt="Saved closing note card at turn end with the persistent rest button in the composer"
src="docs/assets/screenshots/main-en-light.png"> </picture>

[Project documentation](docs/README.md)
