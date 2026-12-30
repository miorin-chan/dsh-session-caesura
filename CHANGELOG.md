# Changelog

## 0.1.10 — 2026-12-30

- Wait for the session inbox to settle before offering or submitting a closing note.

## 0.1.9 — 2026-12-29

- Switch `/closing-note` from trailing syntax to standard leading slash-command syntax (`/closing-note <text>`),
  preserving attachments, references, quotes, and paragraph appends.
- Trailing `<text> /closing-note` drafts are no longer recognized and will be sent
  as normal chat messages if submitted unchanged.
  Move `/closing-note ` to the start of any saved draft before pressing `Enter`.
- Keep private closing-note saves local when competing send handlers are active or when clicking the send button,
  and retire accepted notes immediately so concurrent views cannot resubmit them.
- `/closing-note` 改为标准前置斜杠命令写法（`/closing-note 正文`），保留附件、引用、引文偏移与追加模式。
- 旧的 `正文 /closing-note` 末尾写法不再识别，未修改直接按 `Enter` 会作为普通消息发出；
  升级后请先把旧草稿中的 `/closing-note ` 移到开头。
- 在存在其他发送拦截或点击发送按钮时确保私密结语只保存在本地，并在结语被受理后立即退役本地副本以防并发重复提交。

## 0.1.8 — 2026-12-28

- Size closing notes using the maximum chat bubble width set by DSH.
- Minify the client bundle and generate a source map for debugging.

## 0.1.7 — 2026-12-26

- Support the DSH 0.4.0 release line.

## 0.1.6 — 2026-12-22

- Add the `/closing-note` slash command to save or append a closing note, including direct input followed
  by Enter without a leading space.
- 新增 `/closing-note` 斜杠命令保存或追加结语笔记，可直接接在输入后按 Enter，无需先加空格。
- Expose the native plugin switch to Atlas, unify third-party notices, shorten the detail page,
  and align localized copy.

## 0.1.5 — 2026-12-19

- Reconcile stuck modifier key state and verify clicks on the rest button.
- Repin DSH type dependencies for `0.3.0-rc.4`.

## 0.1.4 — 2026-12-15

- Support the DSH 0.3.0 release line.
