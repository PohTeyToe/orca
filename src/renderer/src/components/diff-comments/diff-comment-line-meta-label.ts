import type { DiffComment } from '#shared/file-review/diff-comment-types'
import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'

// Card meta text, e.g. "Note line 4 sent"; agent prompts keep the English getDiffCommentLineLabel.
export function getDiffCommentLineMetaLabel(
  comment: Pick<DiffComment, 'lineNumber' | 'removedLine' | 'startLine'>,
  t: Translate = translate
): string {
  if (comment.removedLine !== undefined) {
    return t('diffComments.removedLineMeta', 'removed line {{line}}', { line: comment.removedLine })
  }
  if (comment.startLine !== undefined && comment.startLine !== comment.lineNumber) {
    return t('diffComments.lineRangeMeta', 'lines {{start}}-{{end}}', {
      start: comment.startLine,
      end: comment.lineNumber
    })
  }
  return t('diffComments.lineMeta', 'line {{line}}', { line: comment.lineNumber })
}
