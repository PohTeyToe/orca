import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { installRealWorkerThreadChildProcesses } from '../../worker-thread-child-process/worker-thread-child-process-real.test-fixtures'
import type * as CaptureModule from './git/git-checkpoint-capture'
import { RewindCheckpointService } from './rewind-checkpoint-service'
import { sqliteCheckpointStorage } from './rewind-checkpoint-sqlite-storage.test-fixture'

installRealWorkerThreadChildProcesses()

const stall = vi.hoisted((): { onStalled: (() => void) | null } => ({ onStalled: null }))
vi.mock('./git/git-checkpoint-capture', async (importOriginal) => {
  const actual = await importOriginal<typeof CaptureModule>()
  const captureGitCheckpoint: typeof actual.captureGitCheckpoint = (target, ref, options) => {
    if (!stall.onStalled || !ref.endsWith('changes-since')) {
      return actual.captureGitCheckpoint(target, ref, options)
    }
    stall.onStalled()
    return new Promise((_, reject) =>
      target.signal?.addEventListener('abort', () => reject(target.signal?.reason))
    )
  }
  return { ...actual, captureGitCheckpoint }
})

const folders: string[] = []
afterEach(() => {
  stall.onStalled = null
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true })
  }
})

function openChat(files: Record<string, string>) {
  const repo = mkdtempSync(path.join(tmpdir(), 'orca-changes-since-'))
  folders.push(repo)
  const git = (...args: string[]): string => {
    const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com']
    return execFileSync('git', [...identity, ...args], { cwd: repo, encoding: 'utf8' }).trim()
  }
  const write = (changed: Record<string, string>): void => {
    for (const [file, content] of Object.entries(changed)) {
      mkdirSync(path.dirname(path.join(repo, file)), { recursive: true })
      writeFileSync(path.join(repo, file), content)
    }
  }
  const commitAll = (): void => {
    git('add', '-A')
    git('commit', '-qm', 'commit')
  }
  git('init', '-q')
  write(files)
  commitAll()
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const service = new RewindCheckpointService(sqliteCheckpointStorage().storage, logger)
  const chat = { sessionId: 'chat', checkpointFolderHolds: () => true }
  const send = (itemId: string) =>
    service.captureTurnBaseline({
      sessionId: 'chat',
      itemId,
      cwd: path.join(repo, 'app'),
      wslDistro: null
    })
  const changesSince = (itemId: string) => service.changesSince({ ...chat, itemId })
  return { git, write, commitAll, service, send, changesSince }
}

it('lists what changed on disk in the chat folder, not what Git tracks or commits', async () => {
  const { git, write, commitAll, send, changesSince } = openChat({
    'app/.env': 'secret',
    'app/edited.txt': '1',
    'app/.gitignore': '*.log',
    '.gitattributes': '*.bin filter=lfs'
  })
  write({ 'app/old.log': 'mine', 'app/mine.bin': 'mine', 'outside.txt': 'mine' })
  await send('message')
  write({ 'app/.gitignore': '.env', 'app/edited.txt': '2', 'app/new.txt': '1' })
  git('rm', '-q', '--cached', 'app/.env')
  commitAll()

  const since = await changesSince('message')
  const commit = 'commitOid' in since ? since.commitOid : since.reason
  expect(git('diff', '--name-status', `${commit}^`, commit).split('\n')).toEqual([
    'M\tapp/.gitignore',
    'M\tapp/edited.txt',
    'A\tapp/new.txt'
  ])
})

it('ends when a message is sent, which keeps its own checkpoint', async () => {
  const { service, send, changesSince } = openChat({ 'app/a.txt': '1' })
  await send('first')
  const stalled = new Promise<void>((resolve) => (stall.onStalled = resolve))
  const pressed = expect(changesSince('first')).rejects.toThrow('aborted')
  await stalled
  await send('second')

  await pressed
  const checkpoint = { sessionId: 'chat', itemId: 'second', isWorkspaceBusy: async () => false }
  expect(await service.checkRewindCheckpoint(checkpoint)).toEqual({ canRestoreFiles: true })
})

it('leaves none of the files in Git once its message is rewound and the chat deleted', async () => {
  const { git, write, service, send, changesSince } = openChat({ 'app/a.txt': '1' })
  write({ 'app/unfinished.txt': 'private' })
  await send('first')
  await changesSince('first')
  await service.pruneAfterRewind('chat', ['first'])
  await service.deleteSessionCheckpoints('chat')

  expect(git('for-each-ref', 'refs/orca')).toBe('')
})
