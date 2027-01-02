import type { Stats } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { mapWithConcurrency } from '#shared/concurrency/map-with-concurrency'
import { runCheckpointGit, type CheckpointGitTarget } from './git-checkpoint-env'
import {
  isGitAttributesPath,
  listLfsFilteredPaths,
  readLfsFilterNames
} from './git-checkpoint-lfs-filters'
import { resolveContainedHostTarget } from './git-checkpoint-path-containment'

const NONE = '000000'
const FOLDER = '040000'
const SUBMODULE = '160000'

/** A file to put back as it was: `old` is its mode and object, or null if it wasn't there. */
type TakenBackFile = { path: string; old: string | null }

/**
 * The files that differ between two snapshots of a folder although nobody touched them on disk since
 * `sinceMs`, such as one that is only ignored or tracked now. Git LFS files are always among them,
 * because a snapshot holds the committed one, not the one on disk. Paths are relative to the folder.
 */
export async function takeBackUntouchedFiles(
  target: CheckpointGitTarget,
  input: { before: string; now: string; sinceMs: number | null }
): Promise<TakenBackFile[]> {
  const { before, now, sinceMs } = input
  const args = ['diff-tree', '-r', '-t', '-z', '--no-abbrev', '--no-renames', '--relative']
  const [diff, lfsFilters] = await Promise.all([
    runCheckpointGit(target, [...args, before, now], { maxBuffer: 64 * 1024 ** 2 }),
    readLfsFilterNames(target)
  ])
  const fields = diff.stdout.split('\0')
  const all = fields.slice(0, -1).flatMap((path, at) => {
    const [oldMode = '', mode = '', oldOid = '', oid = ''] = (fields[at - 1] ?? '')
      .slice(1)
      .split(' ')
    return at % 2 === 0 ? [] : [{ oldMode, mode, oldOid, oid, path }]
  })
  const files = all.filter(({ oldMode, mode }) => oldMode !== FOLDER && mode !== FOLDER)
  const added = all.filter(({ oldMode }) => oldMode === NONE)
  const newFolders = new Set(added.filter(({ mode }) => mode === FOLDER).map(({ path }) => path))
  const addedNames = new Set(added.map(({ path }) => path.toLowerCase()))
  const goneOids = new Set(files.filter(({ mode }) => mode === NONE).map(({ oldOid }) => oldOid))
  const attributesChanged = files.some(({ path }) => isGitAttributesPath(path))

  const looks = new Map<string, Promise<Stats | null>>()
  const look = (path: string): Promise<Stats | null> => {
    const at = resolveContainedHostTarget(target.cwd, path, target.wslDistro)
    const stats =
      looks.get(path) ?? (at ? lstat(at.hostPath).catch(() => null) : Promise.resolve(null))
    looks.set(path, stats)
    return stats
  }
  const isUntouched = async ({ oldMode, mode, oid, path }: (typeof files)[number]) => {
    const names = path.split('/')
    const folders = names.slice(1).map((_, at) => names.slice(0, at + 1).join('/'))
    if (mode === NONE) {
      // Still on disk, so Git only stopped looking at it. Without regard to case, a disk also finds
      // a renamed file by its old name.
      const inFolders = await Promise.all(folders.map(look))
      const file = await look(path)
      return (
        file?.isDirectory() === false &&
        inFolders.every((folder) => folder?.isDirectory()) &&
        !addedNames.has(path.toLowerCase())
      )
    }
    // Only new attributes make Git store an untouched file differently.
    const mayBeUntouched = oldMode === NONE ? !goneOids.has(oid) : attributesChanged
    if (sinceMs === null || mode === SUBMODULE || !mayBeUntouched) {
      return false
    }
    // Moving a folder here renews only its own time, not that of its files.
    const moved = [path, ...folders.filter((folder) => newFolders.has(folder))]
    const stats = await Promise.all(moved.map(look))
    return stats.every((at) => at && at.mtimeMs < sinceMs && at.ctimeMs < sinceMs)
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
