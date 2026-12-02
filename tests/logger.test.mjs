import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const source = readFileSync(new URL('../logger.ts', import.meta.url), 'utf8')
const loggerUrl = new URL('../logger.ts', import.meta.url).href

test('logger redacts nested credentials and sensitive fields', () => {
  const javascript = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const logs = []
  const context = {
    process: { env: { LOG_LEVEL: 'debug', NO_COLOR: '1', stdout: { isTTY: false } } },
    console: { log: (line) => logs.push(line), warn: (line) => logs.push(line), error: (line) => logs.push(line) },
    exports: {},
    Date,
  }
  runInNewContext(javascript, context)
  context.exports.logger.info('request', {
    authorization: 'Bearer private',
    nested: { password: 'private', count: 2 },
    entries: [{ cookie: 'private' }],
  })
  assert.equal(logs.length, 1)
  assert.match(logs[0], /"authorization":"\[REDACTED\]"/)
  assert.match(logs[0], /"password":"\[REDACTED\]"/)
  assert.match(logs[0], /"cookie":"\[REDACTED\]"/)
  assert.match(logs[0], /"count":2/)
  assert.doesNotMatch(logs[0], /private/)
})

test('logger filters below threshold and routes errors to stderr', () => {
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    process.env.LOG_LEVEL = 'warn'
    process.env.NO_COLOR = '1'
    const lines = { out: [], err: [] }
    console.log = (line) => lines.out.push(line)
    console.warn = (line) => lines.err.push(line)
    console.error = (line) => lines.err.push(line)
    const { logger } = await import(${JSON.stringify(loggerUrl)})
    logger.debug('hidden')
    logger.info('hidden')
    logger.warn('visible')
    logger.error('failure')
    process.stdout.write(JSON.stringify(lines))
  `,
    ],
    { encoding: 'utf8' },
  )
  assert.equal(result.status, 0, result.stderr)
  const lines = JSON.parse(result.stdout)
  assert.equal(lines.out.length, 0)
  assert.equal(lines.err.length, 2)
  assert.match(lines.err[0], /visible/)
  assert.match(lines.err[1], /failure/)
})
