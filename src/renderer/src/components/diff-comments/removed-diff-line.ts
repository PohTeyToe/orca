import { useEffect, type RefObject } from 'react'
import type { editor as monacoEditor } from 'monaco-editor'
import type { DiffComment } from '#shared/file-review/diff-comment-types'
import { findDiffCommentLine, getDiffCommentExcerpt } from './diff-comment-excerpt'
import { createAddNoteButton, REMOVED_LINES_SELECTOR } from './diff-comment-add-button-overlay'
import { installDiffCommentZoneMouseDownStopper } from './diff-comment-zone-mouse-events'

export type RemovedDiffLine = { line: number; text: string | undefined }

/** A line the diff removes, and the line of the new file above it; null if it isn't removed (now). */
function findRemovedDiffLine(
  diffEditor: monacoEditor.IDiffEditor,
  line: number
): { lineNumber: number; removed: RemovedDiffLine } | null {
  const change = diffEditor
    .getLineChanges()
    ?.find((c) => c.originalStartLineNumber <= line && line <= c.originalEndLineNumber)
  const original = diffEditor.getOriginalEditor().getModel()
  if (!change || !original || line > original.getLineCount()) {
    return null
  }
  const { modifiedStartLineNumber, modifiedEndLineNumber } = change
  return {
    lineNumber: modifiedEndLineNumber === 0 ? modifiedStartLineNumber : modifiedStartLineNumber - 1,
    removed: {
      line,
      text: getDiffCommentExcerpt([original.getLineContent(line)], { lineNumber: 1 })
    }
  }
}

/** The line to show a note on a removed line under: above its text while the diff removes it, else where it was saved. */
export function findRemovedNoteLine(
  diffEditor: monacoEditor.IDiffEditor,
  note: DiffComment,
  removedLine: number
): number {
  const original = diffEditor.getOriginalEditor().getModel()
  const line =
    original &&
    findDiffCommentLine(original, { ...note, startLine: undefined, lineNumber: removedLine })
  const found = line && findRemovedDiffLine(diffEditor, line)
  return found && found.removed.text?.trimEnd() === note.selectedText
    ? found.lineNumber
    : note.lineNumber
}

/** Where a removed line is drawn is only known once the diff is there, and can change with it. */
export function useRemovedNoteLayout(
  editor: monacoEditor.ICodeEditor | null,
  diffEditorRef: RefObject<monacoEditor.IDiffEditor | null> | undefined,
  zonesRef: RefObject<ReadonlyMap<string, { zoneId: string }>>,
  notes: readonly DiffComment[]
): void {
  useEffect(() => {
    const subscription = diffEditorRef?.current?.onDidUpdateDiff(() =>
      editor?.changeViewZones((accessor) => {
        for (const { id, removedLine } of notes) {
          const zone = removedLine === undefined ? undefined : zonesRef.current.get(id)
          if (zone) {
            accessor.layoutZone(zone.zoneId)
          }
        }
      })
    )
    return () => subscription?.dispose()
  }, [diffEditorRef, editor, notes, zonesRef])
}

/** The line at this height, or the one above a gap: a wrapped removed line goes on in one. */
function getLineAtHeight(editor: monacoEditor.ICodeEditor, height: number): number {
  let line = 1
  let last = editor.getModel()?.getLineCount() ?? 1
  while (line < last) {
    const middle = Math.ceil((line + last) / 2)
    if (editor.getTopForLineNumber(middle) <= height) {
      line = middle
    } else {
      last = middle - 1
    }
  }
  return line
}

/** The "+" on removed lines: inside an inline diff, or in the old file of a side-by-side one. */
export function installRemovedLineAddButton(
  diffEditor: monacoEditor.IDiffEditor,
  label: string,
  onAdd: (target: NonNullable<ReturnType<typeof findRemovedDiffLine>>) => void
): () => void {
  const container = diffEditor.getContainerDomNode()
  const original = diffEditor.getOriginalEditor()
  const plus = createAddNoteButton(label)
  plus.style.display = 'flex'
  const allowMouseDown = installDiffCommentZoneMouseDownStopper(plus)
  let hovered: ReturnType<typeof findRemovedDiffLine> = null

  const placeAtLine = (line: number | undefined): void => {
    hovered = line === undefined ? null : findRemovedDiffLine(diffEditor, line)
    if (line === undefined || !hovered) {
      plus.remove()
      return
    }
    const middle = (original.getTopForLineNumber(line) + original.getBottomForLineNumber(line)) / 2
    plus.style.top = `${Math.round(middle - original.getScrollTop() - 9)}px`
  }
  const hide = (): void => placeAtLine(undefined)
  // Like the other "+", it stays with its line when the layout or the diff changes under a resting mouse.
  const follow = (): void => placeAtLine(hovered?.removed.line)
  const onMouseMove = (event: MouseEvent): void => {
    const oldFile = original.getDomNode()
    if (!(event.target instanceof Element) || !oldFile || plus.contains(event.target)) {
      return
    }
    const inOldFile = event.target.closest('.side-by-side .original') !== null
    if (!inOldFile && !event.target.closest(REMOVED_LINES_SELECTOR)) {
      hide()
      return
    }
    // The old file scrolls along in both views, so its editor knows which line is at this height.
    const height = event.clientY - oldFile.getBoundingClientRect().top + original.getScrollTop()
    placeAtLine(getLineAtHeight(original, height))
    const pane = inOldFile ? oldFile : diffEditor.getModifiedEditor().getDomNode()
    if (hovered && plus.parentElement !== pane) {
      pane?.append(plus)
    }
  }
  plus.addEventListener('click', () => {
    if (hovered) {
      onAdd(hovered)
    }
    hide()
  })
  container.addEventListener('mousemove', onMouseMove)
  container.addEventListener('mouseleave', hide)
  const subscriptions = [
    original.onDidScrollChange(follow),
    original.onDidContentSizeChange(follow),
    diffEditor.onDidUpdateDiff(follow)
  ]
  return () => {
    container.removeEventListener('mousemove', onMouseMove)
    container.removeEventListener('mouseleave', hide)
    subscriptions.forEach((subscription) => subscription.dispose())
    allowMouseDown()
    hide()
  }
}
