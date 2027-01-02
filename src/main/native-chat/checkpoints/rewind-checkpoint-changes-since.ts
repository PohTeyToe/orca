import { captureGitCheckpoint } from './git/git-checkpoint-capture'
import { quoteStdinPath } from './git/git-checkpoint-clean-older-files'
import { runCheckpointGit, type CheckpointGitTarget } from './git/git-checkpoint-env'
import { takeBackUntouchedFiles } from './git/git-checkpoint-untouched-files'
import { changesSinceRef } from './rewind-checkpoint-budget'
import type { RewindCheckpointRow } from './rewind-checkpoint-storage'
import { readWorkspaceClockMs } from './rewind-checkpoint-workspace-device'

/** Commits what changed on disk in the chat's folder since `row`'s checkpoint, on top of that. */
export async function commitChangesSince(
  git: CheckpointGitTarget,
  row: RewindCheckpointRow,
  onCaptured: () => void
): Promise<string> {
  const ref = changesSinceRef(row.sessionId)
  const before = row.checkpointRef
  const now = (await captureGitCheckpoint(git, ref)).commitOid
  onCaptured()
  const revParse = async (args: string[], allowNonZeroExit = false): Promise<string> =>
    (await runCheckpointGit(git, ['rev-parse', ...args], { allowNonZeroExit })).stdout
  const clockMs = await readWorkspaceClockMs({ ...row, cwd: git.cwd })
  const messageMs = row.workspaceClockMs ?? null
  // After the clock was set back, a new file can look older than the message.
  const sinceMs = clockMs !== null && messageMs !== null && clockMs >= messageMs ? messageMs : null
  const [prefix, tree, takenBack] = await Promise.all([
    revParse(['--show-prefix']).then((out) => out.replace(/\r?\n$/, '')),
    // Empty once the folder has no files.
    revParse(['--verify', '--quiet', `${now}:./`], true).then((out) => out.trim()),
    takeBackUntouchedFiles(git, { before, now, sinceMs })
  ])
  const quote = (path: string): string => quoteStdinPath(`${prefix}${path}`)
  const folder = quoteStdinPath(prefix.slice(0, -1)) || '""'
  const commit = [
    `commit ${ref}`,
    'mark :1',
    'committer Orca <checkpoints@orca.local> now',
    'data 0',
    `from ${before}`,
    // Outside the chat's folder a snapshot holds HEAD, where a commit can bring in older edits.
    tree ? `M 040000 ${tree} ${folder}` : `D ${folder}`,
    ...takenBack.map(({ path, old }) => (old ? `M ${old} ${quote(path)}` : `D ${quote(path)}`)),
    'get-mark :1'
  ]
  // The ref keeps Git from cleaning up the shown commit; the chat's checkpoints take it with them.
  const args = ['fast-import', '--quiet', '--force', '--date-format=now']
  git.signal?.throwIfAborted()
  // Milliseconds, and cut off it would leave its pack or a lock on the ref behind.
  const unstopped = { ...git, signal: undefined }
  const stdin = `${commit.join('\n')}\n`
  return (await runCheckpointGit(unstopped, args, { stdin })).stdout.trim()
}
