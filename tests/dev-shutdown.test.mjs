import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { assertPortAvailable } from '../dev.ts'

async function unusedPort() {
  const probe = createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  return port
}

async function until(condition) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.fail('Development children did not reach the expected state within five seconds.')
}

// Capture only descendants of the test-owned launcher for failure cleanup.
// Never discover or terminate unrelated listeners by their port or name.
function descendants(pid) {
  const table = spawnSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' })
    .stdout.trim()
    .split('\n')
    .map((row) => row.trim().split(/\s+/).map(Number))
  const owned = new Set([pid])
  for (let pass = 0; pass < table.length; pass += 1) {
    const before = owned.size
    for (const [child, parent] of table) if (owned.has(parent)) owned.add(child)
    if (before === owned.size) break
  }
  owned.delete(pid)
  return [...owned]
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(`development ${signal} releases API and web-child ports`, { timeout: 15_000 }, async (t) => {
    if (process.platform !== 'linux') return t.skip('Process cleanup proof uses Linux process IDs.')
    const apiPort = await unusedPort()
    const webPort = await unusedPort()
    const directory = await mkdtemp(join(tmpdir(), 'adg-dev-shutdown-'))
    // Run the actual launcher and API with a small web child. Bundler startup
    // is not part of this proof: exercise signal forwarding and escalation
    // deterministically without competing with any user listeners.
    const source = await readFile(resolve('dev.ts'), 'utf8')
    const devPath = join(directory, 'dev.ts')
    const webPath = join(directory, 'web.ts')
    await writeFile(
      webPath,
      `
      const port = Number(process.argv[process.argv.indexOf('--port') + 1])
      Bun.serve({ hostname: '0.0.0.0', port, fetch: () => new Response('Lifecycle test') })
      ${signal === 'SIGTERM' ? "process.on('SIGTERM', () => {})" : ''}
    `,
    )
    await writeFile(
      devPath,
      source
        .replace('const webPort = 5173', `const webPort = ${webPort}`)
        .replace("from './logger'", `from ${JSON.stringify(resolve('logger.ts'))}`)
        .replace("'server.ts'", JSON.stringify(resolve('server.ts')))
        .replace("'node_modules/vite/bin/vite.js'", JSON.stringify(webPath)),
    )
    const child = Bun.spawn([process.execPath, 'run', devPath], {
      cwd: directory,
      env: {
        ...process.env,
        NODE_ENV: 'development',
        HOST: '127.0.0.1',
        API_PORT: String(apiPort),
        LOG_LEVEL: 'error',
        CONFIG_FILE: join(directory, 'config.yml'),
        QUERY_LOG_DB_FILE: join(directory, 'logs.sqlite'),
        SESSION_DB_FILE: join(directory, 'sessions.sqlite'),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const output = []
    const readOutput = async (stream) => {
      for await (const chunk of stream) output.push(Buffer.from(chunk).toString())
    }
    const outputRead = Promise.all([readOutput(child.stdout), readOutput(child.stderr)])
    let children = []
    t.after(async () => {
      if (child.exitCode === null) child.kill('SIGKILL')
      await child.exited
      for (const pid of children) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {}
      }
      await outputRead
      await rm(directory, { recursive: true, force: true })
    })
    let lastProbe
    try {
      await until(async () => {
        assert.equal(
          child.exitCode,
          null,
          `Development launcher exited before starting both services. ${output.join('')}`,
        )
        children = descendants(child.pid)
        try {
          const api = await fetch(`http://127.0.0.1:${apiPort}/api/health`, { signal: AbortSignal.timeout(500) })
          const web = await fetch(`http://127.0.0.1:${webPort}/`, { signal: AbortSignal.timeout(500) })
          lastProbe = `API ${api.status}, Vite ${web.status}`
          return api.ok && web.ok
        } catch (error) {
          lastProbe = String(error)
          return false
        }
      })
    } catch (error) {
      const processState = spawnSync(
        'ps',
        ['-o', 'pid,ppid,stat,wchan,args', '-p', [child.pid, ...children].join(',')],
        { encoding: 'utf8' },
      ).stdout
      throw new Error(`${error.message}\nLast probe: ${lastProbe}\n${output.join('')}\n${processState}`)
    }
    child.kill(signal)
    await until(() => child.exitCode !== null)
    await until(async () => {
      try {
        await assertPortAvailable('127.0.0.1', apiPort, 'API')
        await assertPortAvailable('0.0.0.0', webPort, 'Vite')
        return true
      } catch {
        return false
      }
    })
  })
}
