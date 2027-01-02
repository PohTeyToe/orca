import type { DiffComment, DiffCommentSource } from '#shared/file-review/diff-comment-types'

export function getDiffCommentSource(comment: Pick<DiffComment, 'source'>): DiffCommentSource {
  return comment.source === 'markdown' ? 'markdown' : 'diff'
}

export function isDiffComment(comment: Pick<DiffComment, 'source'>): boolean {
  return getDiffCommentSource(comment) === 'diff'
}

export function isMarkdownComment<T extends Pick<DiffComment, 'source'>>(
  comment: T
): comment is T & { source: 'markdown' } {
  return getDiffCommentSource(comment) === 'markdown'
}

export function getDiffCommentLineLabel(
  comment: Pick<DiffComment, 'lineNumber' | 'removedLine' | 'startLine'>,
  compact = false
): string {
  if (comment.removedLine !== undefined) {
    return compact ? `-L${comment.removedLine}` : `Removed line ${comment.removedLine}`
  }
  if (comment.startLine !== undefined && comment.startLine !== comment.lineNumber) {
    return compact
      ? `L${comment.startLine}-L${comment.lineNumber}`
      : `Lines ${comment.startLine}-${comment.lineNumber}`
  }
  return compact ? `L${comment.lineNumber}` : `Line ${comment.lineNumber}`
}
