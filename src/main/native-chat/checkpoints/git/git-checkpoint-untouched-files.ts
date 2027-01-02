import type { Stats } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { isDefinitiveAbsence } from '#shared/errors/definitive-filesystem-absence'
import { mapWithConcurrency } from '#shared/concurrency/map-with-concurrency'
import { runCheckpointGit, type CheckpointGitTarget } from './git-checkpoint-env'
import { listLfsFilteredPaths, readLfsFilterNames } from './git-checkpoint-lfs-filters'
import { resolveContainedHostTarget } from './git-checkpoint-path-containment'

const NONE = '000000'
const SUBMODULE = '160000'

/** A file to put back as it was: `old` is its mode and object, or null if it wasn't there. */
type TakenBackFile = { path: string; old: string | null }

/**
 * The files that differ between two snapshots of a folder but are proven untouched on disk since
 * `sinceMs`, such as one that is only ignored or tracked now. Files nobody can look at are among them:
 * those in a folder without access, and Git LFS files, of which a snapshot holds the committed one.
 * Paths are relative to the folder.
 */
export async function takeBackUntouchedFiles(
  target: CheckpointGitTarget,
  input: { before: string; now: string; sinceMs: number | null }
): Promise<TakenBackFile[]> {
  const { before, now, sinceMs } = input
  const args = ['diff-tree', '-r', '-z', '--no-abbrev', '--no-renames', '--relative']
  const [diff, lfsFilters] = await Promise.all([
    runCheckpointGit(target, [...args, before, now], { maxBuffer: 64 * 1024 ** 2 }),
    readLfsFilterNames(target)
  ])
  const fields = diff.stdout.split('\0')
  const files = fields.slice(0, -1).flatMap((path, at) => {
    const [oldMode = '', mode = '', oldOid = '', oid = ''] = (fields[at - 1] ?? '')
      .slice(1)
      .split(' ')
    return at % 2 === 0 ? [] : [{ oldMode, mode, oldOid, oid, path }]
  })
  const added = files.filter(({ oldMode }) => oldMode === NONE)
  const addedNames = new Set(added.map(({ path }) => path.toLowerCase()))

  /** Null once it is gone, undefined when that can't be told, such as in a folder without access. */
  const readStats = async (path: string): Promise<Stats | null | undefined> => {
    const at = resolveContainedHostTarget(target.cwd, path, target.wslDistro)
    return at
      ? lstat(at.hostPath).catch((error) => (isDefinitiveAbsence(error) ? null : undefined))
      : undefined
  }
  const looks = new Map<string, ReturnType<typeof readStats>>()
  const look = (path: string): ReturnType<typeof readStats> => {
    const stats = looks.get(path) ?? readStats(path)
    looks.set(path, stats)
    return stats
  }
  const isUntouched = async ({ oldMode, mode, path }: (typeof files)[number]) => {
    // A message may be waiting for this to end.
    target.signal?.throwIfAborted()
    const names = path.split('/')
    const folders = names.slice(1).map((_, at) => names.slice(0, at + 1).join('/'))
    const [file, ...inFolders] = await Promise.all([path, ...folders].map(look))
    if (mode === NONE) {
      // Still on disk, so Git only stopped looking at it. Without regard to case, a disk also finds
      // a renamed file by its old name.
      const isThere = file?.isDirectory() === false && inFolders.every((at) => at?.isDirectory())
      return file === undefined || (isThere && !addedNames.has(path.toLowerCase()))
    }
    // Moving a folder here renews only its own time, not that of its files.
    return (
      oldMode === NONE &&
      mode !== SUBMODULE &&
      sinceMs !== null &&
      [file, ...inFolders].every((at) => at && at.mtimeMs < sinceMs && at.ctimeMs < sinceMs)
    )
  }
  const paths = files.map(({ path }) => path)
  const lfs = await listLfsFilteredPaths(target, paths, ['lfs', ...lfsFilters])
  const takenBack = await mapWithConcurrency(files, 32, async (file) => {
    const { oldMode, oldOid, path } = file
    return lfs.has(path) || (await isUntouched(file))
      ? [{ path, old: oldMode === NONE ? null : `${oldMode} ${oldOid}` }]
      : []
  })
  return takenBack.flat()
}
