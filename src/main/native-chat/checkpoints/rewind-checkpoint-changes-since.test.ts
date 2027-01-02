import { execFileSync } from 'node:child_process'
import type * as FsPromises from 'node:fs/promises'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { installRealWorkerThreadChildProcesses } from '../../worker-thread-child-process/worker-thread-child-process-real.test-fixtures'
import { RewindCheckpointService } from './rewind-checkpoint-service'
import { sqliteCheckpointStorage } from './rewind-checkpoint-sqlite-storage.test-fixture'

installRealWorkerThreadChildProcesses()

/** Holds up each look at a file of a folder named `slow`, as on a network drive. */
const slow = vi.hoisted((): { look: () => Promise<void> } => ({ look: async () => {} }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  const lstat = async (file: string) => {
    if (path.basename(path.dirname(file)) === 'slow') {
      await slow.look()
    }
    return actual.lstat(file)
  }
  return { ...actual, lstat }
})

let repo = ''
afterEach(() => rmSync(repo, { recursive: true, force: true }))

function openChat(files: readonly string[]) {
  repo = mkdtempSync(path.join(tmpdir(), 'orca-changes-since-'))
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  const write = (file: string): void => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true })
    writeFileSync(path.join(repo, file), file)
  }
  git('init', '-q')
  files.forEach(write)
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const service = new RewindCheckpointService(sqliteCheckpointStorage().storage, logger)
  const at = (itemId: string) => ({ sessionId: 'chat', itemId })
  const send = (itemId: string) =>
    service.captureTurnBaseline({ ...at(itemId), cwd: path.join(repo, 'app'), wslDistro: null })
  const changesSince = (itemId: string) =>
    service.changesSince({ ...at(itemId), checkpointFolderHolds: () => true })
  return { git, write, service, at, send, changesSince }
}

it('lists the files of an older folder that was moved over another one', async () => {
  const { git, send, changesSince } = openChat(['app/vendor/old.js', 'built/new.js'])
  await send('message')
  rmSync(path.join(repo, 'app/vendor'), { recursive: true })
  renameSync(path.join(repo, 'built'), path.join(repo, 'app/vendor'))

  const since = await changesSince('message')
  const commit = 'commitOid' in since ? since.commitOid : since.reason
  expect(git('diff', '--name-status', '--no-renames', `${commit}^`, commit).split('\n')).toEqual([
    'A\tapp/vendor/new.js',
    'D\tapp/vendor/old.js'
  ])
})

it('ends at once when a message is sent, which keeps its own checkpoint', async () => {
  const files = Array.from({ length: 100 }, (_, at) => `app/slow/${at}`)
  const { write, service, at, send, changesSince } = openChat(files)
  await send('first')
  writeFileSync(path.join(repo, '.git/info/exclude'), 'slow')
  write('app/new.txt')
  const looking = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<void>()
  slow.look = vi.fn(() => {
    looking.resolve()
    return answer.promise
  })
  const pressed = expect(changesSince('first')).rejects.toThrow('aborted')
  await looking.promise
  const sent = send('second')
  await pressed
  answer.resolve()
  await sent

  expect(vi.mocked(slow.look).mock.calls.length).toBeLessThan(files.length)
  const checkpoint = { ...at('second'), isWorkspaceBusy: async () => false }
  expect(await service.checkRewindCheckpoint(checkpoint)).toEqual({ canRestoreFiles: true })
})
