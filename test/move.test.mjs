/**
 * 0.4 编排自测：用真实临时日志 + 假的 Host 服务跑一遍 moveSession。
 *
 *   node test/move.test.mjs
 *
 * 覆盖：日志迁移、归属切换、environment/change 改写、活会话追加、排空写句柄、
 * 以及"目录没变但换了工作区"的 attach-only 分支。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'

const here = new URL('../index.js', import.meta.url)
const { internals } = await import(here.href)
const { encodeSegment, projectKey, scanZstdFrames, readHeaderFromBuffer, moveSession } = internals

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

const CHECKSUM = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }
const frame = (text) => zlib.zstdCompressSync(Buffer.from(text, 'utf8'), CHECKSUM)
const decodeLog = (buffer) => {
  const out = []
  for (const range of scanZstdFrames(buffer).frames) {
    const text = Buffer.from(zlib.zstdDecompressSync(buffer.subarray(range.start, range.end))).toString('utf8')
    for (const line of text.split('\n')) {
      if (line.trim() !== '') out.push(JSON.parse(line))
    }
  }
  return out
}

function makeHarness({ shareCwd = false, environmentEvents = true, targetOwnsEnvironment = false, targetDirectoryMissing = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'rehome-move-'))
  const sourceCwd = join(base, 'source-workspace')
  const targetCwd = shareCwd ? sourceCwd : join(base, 'target-workspace')
  mkdirSync(sourceCwd, { recursive: true })
  if (!shareCwd) mkdirSync(targetCwd, { recursive: true })
  const root = join(base, 'sessions')
  const id = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const oldEnvironment = 'env-old-11111111-1111-1111-1111-111111111111'
  const newEnvironment = 'env-new-22222222-2222-2222-2222-222222222222'
  const header = { type: 'session', version: 4, id, createdAt: 1, cwd: sourceCwd, isSeeded: false, delegationDepth: 0 }
  const events = []
  if (environmentEvents) events.push({ type: 'environment/change', seq: events.length, data: { id: targetOwnsEnvironment ? newEnvironment : oldEnvironment } })
  events.push({ type: 'turn/end', seq: events.length, data: {} })
  const log = Buffer.concat([frame(JSON.stringify(header) + '\n'), ...events.map((event) => frame(JSON.stringify(event) + '\n'))])
  const sourceDir = join(root, projectKey(sourceCwd), encodeSegment(id))
  mkdirSync(sourceDir, { recursive: true })
  const sourcePath = join(sourceDir, 'session.v4.jsonl.zstd')
  writeFileSync(sourcePath, log)

  const targetPath = join(root, projectKey(targetCwd), encodeSegment(id), 'session.v4.jsonl.zstd')
  const operations = []
  const handle = {
    header,
    buffered: [],
    drainLive: async () => { operations.push('drainLive') },
    flush: async () => { operations.push('flush') },
  }
  const persistence = {
    root,
    tracker: { writers: new Map([[id, handle]]) },
    stat: async () => ({ header: handle.header }),
    list: async () => [{ header: handle.header }],
  }
  const makeWorkspace = (workspaceId, title, environmentId, initialIds, cwd) => {
    const record = { title, defaultEnvironmentId: environmentId, sessionIds: [...initialIds], createdAt: 1, updatedAt: 1 }
    const workspace = {
      id: workspaceId,
      title,
      record,
      get defaultEnvironmentId() { return record.defaultEnvironmentId },
      get sessionIds() { return [...record.sessionIds] },
      attachCalls: [],
      detachCalls: [],
      async attachSession(sessionId) {
        operations.push(`attach:${workspaceId}`)
        workspace.attachCalls.push(sessionId)
        if (!record.sessionIds.includes(sessionId)) record.sessionIds.unshift(sessionId)
      },
      async detachSession(sessionId) {
        operations.push(`detach:${workspaceId}`)
        workspace.detachCalls.push(sessionId)
        record.sessionIds = record.sessionIds.filter((value) => value !== sessionId)
      },
      cwd,
    }
    return workspace
  }
  const source = makeWorkspace('ws-source', 'Source', 'env-source', [id], sourceCwd)
  const target = makeWorkspace('ws-target', 'Target', newEnvironment, [], targetCwd)
  const registry = {
    headers: new Map([[id, { ...header }]]),
    reindexed: [],
    environments: {
      mainDirectory(environmentId) {
        if (environmentId === 'env-source') return sourceCwd
        if (environmentId === newEnvironment) return targetDirectoryMissing ? undefined : targetCwd
        throw new Error('unknown environment ' + environmentId)
      },
    },
    list: () => [source, target],
    listStoredHeaders: async () => [{ ...handle.header }],
    replaceHeaderIndex(headers) {
      registry.reindexed.push(headers)
      registry.headers = new Map(headers.filter((item) => item?.id !== undefined).map((item) => [String(item.id), item]))
    },
  }
  const appended = []
  const live = {
    header,
    log: events.map((event) => ({ ...event })),
    append(type, data) {
      const event = { type, seq: live.log.length, data }
      live.log.push(event)
      appended.push(event)
      return event
    },
  }
  const ctx = {
    workspaceRegistry: registry,
    sessionPersistence: persistence,
    get(service) {
      if (service === 'agents') return { get: () => undefined }
      if (service === 'sessions') return { get: (sessionId) => (sessionId === id ? live : undefined) }
      if (service === 'workingDirectory') return undefined
      return undefined
    },
  }
  return {
    ctx, id, root, sourceCwd, targetCwd, source, target, sourcePath, targetPath,
    oldEnvironment, newEnvironment, handle, live, registry, operations, appended,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  }
}

// ---- 正常搬迁：新目录 + 旧环境 -> 目标环境 ----------------------------------
{
  const h = makeHarness()
  try {
    const report = await moveSession(h.ctx, h.id, 'ws-target', () => {}, 'none')
    check('normal move reports success and the new directory', report.ok === true && report.to === h.targetCwd && report.from === h.sourceCwd)
    check('normal move physically relocates the log', existsSync(h.targetPath) && !existsSync(h.sourcePath))
    const header = readHeaderFromBuffer(readFileSync(h.targetPath), true)
    check('relocated header cwd is the target directory', header?.cwd === h.targetCwd, JSON.stringify(header?.cwd))
    const events = decodeLog(readFileSync(h.targetPath))
    const envEvent = events.find((event) => event.type === 'environment/change')
    check('the stored environment/change follows the target workspace environment', envEvent?.data?.id === h.newEnvironment, JSON.stringify(envEvent))
    check('the file event count is preserved', events.length === 3, String(events.length))
    check('the target workspace accounts the session and the source does not', h.target.record.sessionIds.includes(h.id) && !h.source.record.sessionIds.includes(h.id))
    check('the old workspace was detached before the new one was attached', h.source.detachCalls.includes(h.id) && h.target.attachCalls.includes(h.id) && h.operations.indexOf('detach:ws-source') < h.operations.indexOf('attach:ws-target'))
    check('the live session and write handle now point at the new directory', h.handle.header.cwd === h.targetCwd && h.live.header.cwd === h.targetCwd)
    check('the live session appended the target environment', h.appended.length === 1 && h.appended[0].type === 'environment/change' && h.appended[0].data.id === h.newEnvironment)
    check('the report records the appended environment event', report.environment?.appended === true && report.environment?.workspaceEnvironmentId === h.newEnvironment && report.paths?.environments === 1)
    check('the writer was drained and flushed before and after the move', h.operations.filter((op) => op === 'drainLive').length === 2 && h.operations.filter((op) => op === 'flush').length === 2)
    check('the workspace header index was rebuilt', h.registry.reindexed.length === 1)
    check('no agent means no working-directory call, but the move still succeeds', report.workingDirectory?.applied === false && report.workingDirectory?.reason === 'session-has-no-agent')
  } finally {
    h.cleanup()
  }
}

// ---- 没有环境记录：不造事件，下一轮由 session-environment 按目标默认环境记录 ----
{
  const h = makeHarness({ environmentEvents: false })
  try {
    const report = await moveSession(h.ctx, h.id, 'ws-target', () => {}, 'none')
    const events = decodeLog(readFileSync(h.targetPath))
    check('a session without environment records is still moved', report.ok === true && existsSync(h.targetPath))
    check('no environment event is invented for a cold session', !events.some((event) => event.type === 'environment/change'))
    check('no live environment append happens without a recorded environment', h.appended.length === 0 && report.environment?.appended === false && report.environment?.recordedEvents === 0)
  } finally {
    h.cleanup()
  }
}

// ---- 已经记着目标环境：不重复追加 -------------------------------------------
{
  const h = makeHarness({ targetOwnsEnvironment: true })
  try {
    const report = await moveSession(h.ctx, h.id, 'ws-target', () => {}, 'none')
    check('a session already following the target environment is moved', report.ok === true)
    check('an already-correct environment event is not rewritten or appended', report.paths?.changed === 0 && report.environment?.appended === false && h.appended.length === 0)
    check('the untouched environment event keeps the target id', decodeLog(readFileSync(h.targetPath)).find((event) => event.type === 'environment/change')?.data?.id === h.newEnvironment)
  } finally {
    h.cleanup()
  }
}

// ---- 目录没变、工作区换了：attach-only 也要换跟随环境 ------------------------
{
  const h = makeHarness({ shareCwd: true })
  try {
    const report = await moveSession(h.ctx, h.id, 'ws-target', () => {}, 'none')
    check('same directory still takes the attach-only branch', report.attachOnly === true && report.ok === true)
    check('attach-only moves the accounting to the target workspace', h.target.record.sessionIds.includes(h.id) && !h.source.record.sessionIds.includes(h.id))
    check('attach-only leaves the log in place', existsSync(h.sourcePath) && h.sourcePath === h.targetPath)
    const events = decodeLog(readFileSync(h.sourcePath))
    check('attach-only rewrites the stored environment to the target environment', events.find((event) => event.type === 'environment/change')?.data?.id === h.newEnvironment)
    check('attach-only appends the target environment to the live session', h.appended.length === 1 && h.appended[0].data.id === h.newEnvironment)
    check('attach-only reports the environment sync', report.environment?.appended === true && report.paths?.environments === 1)
  } finally {
    h.cleanup()
  }
}

// ---- 目标工作区找不到默认目录：在动任何东西之前拒绝 --------------------------
{
  const h = makeHarness({ targetDirectoryMissing: true })
  try {
    let failure
    try {
      await moveSession(h.ctx, h.id, 'ws-target', () => {}, 'none')
    } catch (error) {
      failure = error
    }
    check('a target workspace without a resolvable directory is refused with workspace-missing', failure?.code === 'workspace-missing' && failure?.status === 409)
    check('the refusal leaves the log, accounting and environment untouched', existsSync(h.sourcePath) && !existsSync(h.targetPath) && h.source.record.sessionIds.includes(h.id) && h.appended.length === 0)
  } finally {
    h.cleanup()
  }
}

const errors = results.filter((r) => !r.ok)
console.log(`\n${results.length - errors.length}/${results.length} checks passed`)
process.exit(errors.length === 0 ? 0 : 1)
