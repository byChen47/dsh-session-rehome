/**
 * 0.4 兼容性的自测：workspace 环境解析、日志里的 environment/change 改写。
 *
 *   node test/environment.test.mjs
 *
 * 不依赖任何用户数据，全部现场合成。
 */
import zlib from 'node:zlib'

const here = new URL('../index.js', import.meta.url)
const { internals } = await import(here.href)
const { rewriteLogPaths, workspaceDirectory, workspaceEnvironmentId, describeEnvironmentSync } = internals

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

const CHECKSUM = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }
const frame = (text) => zlib.zstdCompressSync(Buffer.from(text, 'utf8'), CHECKSUM)
const decode = (buffer, index) => {
  const scan = internals.scanZstdFrames(buffer)
  return Buffer.from(zlib.zstdDecompressSync(buffer.subarray(scan.frames[index].start, scan.frames[index].end))).toString('utf8')
}

const OLD_ENV = 'env-11111111-1111-1111-1111-111111111111'
const NEW_ENV = 'env-22222222-2222-2222-2222-222222222222'
const FROM = 'D:\\work\\alpha'
const TO = 'D:\\work\\beta'
const header = { type: 'session', version: 4, id: 'session-11111111-2222-3333-4444-555555555555', createdAt: 1, cwd: FROM, isSeeded: false, delegationDepth: 0 }

const firstEnvironment = { type: 'environment/change', seq: 2, data: { id: OLD_ENV } }
const unrelated = { type: 'turn/start', seq: 3, data: { note: `the previous environment was ${OLD_ENV}`, file: 'D:\\work\\alpha\\a.txt' } }
const secondEnvironment = { type: 'environment/change', seq: 4, data: { id: OLD_ENV } }
const tail = { type: 'turn/end', seq: 5, data: {} }
const envLog = Buffer.concat([
  frame(JSON.stringify(header) + '\n'),
  frame(JSON.stringify(firstEnvironment) + '\n'),
  frame(JSON.stringify(unrelated) + '\n'),
  frame(JSON.stringify(secondEnvironment) + '\n'),
  frame(JSON.stringify(tail) + '\n'),
])

// ---- environment/change 改写 ------------------------------------------------
const rewritten = rewriteLogPaths(envLog, [], true, NEW_ENV)
check('both recorded environments are seen', rewritten.environments === 2, String(rewritten.environments))
check('both recorded environments are rewritten', rewritten.environmentChanged === 2, String(rewritten.environmentChanged))
check('the original last environment is reported for the append decision', rewritten.lastEnvironmentId === OLD_ENV, String(rewritten.lastEnvironmentId))
check('the header frame stays byte-identical', envLog.subarray(internals.scanZstdFrames(envLog).frames[0].start, internals.scanZstdFrames(envLog).frames[0].end).equals(rewritten.buffer.subarray(internals.scanZstdFrames(rewritten.buffer).frames[0].start, internals.scanZstdFrames(rewritten.buffer).frames[0].end)))
check('an unrelated event that merely mentions the old environment id is byte-identical', envLog.subarray(internals.scanZstdFrames(envLog).frames[2].start, internals.scanZstdFrames(envLog).frames[2].end).equals(rewritten.buffer.subarray(internals.scanZstdFrames(rewritten.buffer).frames[2].start, internals.scanZstdFrames(rewritten.buffer).frames[2].end)))
check('the untouched tail frame stays byte-identical', envLog.subarray(internals.scanZstdFrames(envLog).frames[4].start, internals.scanZstdFrames(envLog).frames[4].end).equals(rewritten.buffer.subarray(internals.scanZstdFrames(rewritten.buffer).frames[4].start, internals.scanZstdFrames(rewritten.buffer).frames[4].end)))
check('the first environment event now points at the new environment', decode(rewritten.buffer, 1).includes(NEW_ENV) && !decode(rewritten.buffer, 1).includes(OLD_ENV))
check('event fields other than data.id are preserved', JSON.parse(decode(rewritten.buffer, 1)).seq === 2)
check('the second environment event now points at the new environment', decode(rewritten.buffer, 3).includes(NEW_ENV) && !decode(rewritten.buffer, 3).includes(OLD_ENV))
check('frame count is unchanged', internals.scanZstdFrames(rewritten.buffer).frames.length === 5)

const alreadyTarget = rewriteLogPaths(rewritten.buffer, [], true, NEW_ENV)
check('an already-target environment is a byte-for-byte no-op', alreadyTarget.changed === 0 && alreadyTarget.environmentChanged === 0 && alreadyTarget.buffer === rewritten.buffer)
check('an existing target still counts as a recorded environment', alreadyTarget.environments === 2 && alreadyTarget.lastEnvironmentId === NEW_ENV)

const noEnvLog = Buffer.concat([frame(JSON.stringify(header) + '\n'), frame(JSON.stringify(tail) + '\n')])
const noEnv = rewriteLogPaths(noEnvLog, [], true, NEW_ENV)
check('no environment event means no rewrite', noEnv.changed === 0 && noEnv.buffer === noEnvLog && noEnv.environments === 0 && noEnv.lastEnvironmentId === null)
const noTarget = rewriteLogPaths(envLog, [], true)
check('without a target environment, environment events are untouched', noTarget.changed === 0 && noTarget.buffer === envLog && noTarget.lastEnvironmentId === null)

const withPath = rewriteLogPaths(envLog, [['D:\\\\work\\\\alpha\\\\a.txt', 'D:\\\\work\\\\beta\\\\a.txt']], true, NEW_ENV)
check('path and environment rewrites combine in one pass', withPath.environmentChanged === 2 && withPath.environments === 2 && decode(withPath.buffer, 2).includes('D:\\\\work\\\\beta\\\\a.txt') && decode(withPath.buffer, 1).includes(NEW_ENV))

// ---- 非压缩日志 -------------------------------------------------------------
const textLog = Buffer.from([
  JSON.stringify(header),
  JSON.stringify(firstEnvironment),
  JSON.stringify(unrelated),
  JSON.stringify(tail),
  '',
].join('\n'), 'utf8')
const textWritten = rewriteLogPaths(textLog, [], false, NEW_ENV)
const textLines = textWritten.buffer.toString('utf8').split('\n')
check('plain JSONL logs rewrite only the environment event', textWritten.environmentChanged === 1 && JSON.parse(textLines[1]).data.id === NEW_ENV && JSON.parse(textLines[2]).data.note.includes(OLD_ENV))
check('plain JSONL report counts the environment event and keeps the old last id', textWritten.lastEnvironmentId === OLD_ENV && textWritten.environments === 1 && textWritten.changed === 1)

// ---- 0.4 workspace 环境解析 --------------------------------------------------
const envPath = 'D:\\work\\gamma'
const registry = {
  environments: {
    mainDirectory(id) {
      if (id === 'env-live') return envPath
      throw new Error('unknown environment ' + id)
    },
  },
}
const modern = { id: 'ws-1', title: 'gamma', defaultEnvironmentId: 'env-live', record: { defaultEnvironmentId: 'env-live', sessionIds: [] } }
check('modern workspace directory comes from its default environment', workspaceDirectory(registry, modern) === envPath)
check('a modern workspace has no path property, and none is needed', modern.path === undefined && workspaceEnvironmentId(modern) === 'env-live')
check('legacy workspace path still works', workspaceDirectory(registry, { id: 'ws-old', path: 'D:\\work\\legacy' }) === 'D:\\work\\legacy')
check('an unresolvable environment falls back to a legacy path', workspaceDirectory(registry, { defaultEnvironmentId: 'env-missing', path: 'D:\\work\\fallback' }) === 'D:\\work\\fallback')
check('a workspace with neither directory nor environment resolves to undefined', workspaceDirectory({}, { id: 'ws-none', title: 'none' }) === undefined)

// ---- 报告摘要 ---------------------------------------------------------------
const summary = describeEnvironmentSync(NEW_ENV, { paths: { environments: 2, environmentChanged: 1 }, appended: true, eventSeq: 7 })
check('environment summary reports the event counts and append', summary.workspaceEnvironmentId === NEW_ENV && summary.recordedEvents === 2 && summary.changedEvents === 1 && summary.appended === true && summary.eventSeq === 7)
const failed = describeEnvironmentSync(NEW_ENV, { paths: { environments: 2, environmentChanged: 2 }, appended: false, appendError: 'read-only' })
check('environment summary surfaces an append failure', failed.appended === false && failed.appendError === 'read-only' && failed.eventSeq === undefined)

const errors = results.filter((r) => !r.ok)
console.log(`\n${results.length - errors.length}/${results.length} checks passed`)
process.exit(errors.length === 0 ? 0 : 1)
