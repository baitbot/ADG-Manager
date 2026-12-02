import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = fileURLToPath(new URL('..', import.meta.url))
const temporaryRoot = existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir()

test('production Docker COPY inputs contain the complete API runtime module graph', async (t) => {
  const directory = await mkdtemp(join(temporaryRoot, 'adg-production-runtime-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const dockerfile = await readFile(join(root, 'Dockerfile'), 'utf8')
  const production = dockerfile.split(/^FROM base AS prod$/m)[1]
  assert.ok(production, 'Expected the production Docker stage')
  // Mirror this Dockerfile's local COPY inputs, excluding built assets/dependencies.
  // Do not copy the workspace: doing so would mask files missing from the image.
  for (const [, argumentsText] of production.matchAll(/^COPY (?!-)(.+)$/gm)) {
    const parts = argumentsText.trim().split(/\s+/)
    const destination = parts.pop()
    for (const source of parts) {
      const target = destination.endsWith('/') ? join(directory, destination, basename(source)) : join(directory, destination)
      await mkdir(dirname(target), { recursive: true })
      await cp(join(root, source), target, { recursive: true })
    }
  }
  await symlink(join(root, 'node_modules'), join(directory, 'node_modules'), 'dir')
  const result = spawnSync(process.execPath, ['--eval', `
    const { server } = await import('./server.ts');
    try {
      const base = 'http://127.0.0.1:' + server.port;
      const health = await fetch(base + '/api/health', { signal: AbortSignal.timeout(2000) });
      if (!health.ok || (await health.json()).status !== 'ok') throw new Error('Production health check failed');
      const dashboard = await fetch(base + '/api/dashboard', { signal: AbortSignal.timeout(2000) });
      if (dashboard.status !== 401) throw new Error('Production dashboard must require authentication');
    } finally { server.stop(true); }
  `], {
    cwd: directory,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      API_PORT: '0',
      CONFIG_FILE: join(directory, 'missing-config.yml'),
      QUERY_LOG_DB_FILE: join(directory, 'query-logs.sqlite'),
      SESSION_DB_FILE: join(directory, 'manager-sessions.sqlite'),
      CONFIG_WRITE_TOKEN: '',
      LOG_LEVEL: 'error',
    },
    encoding: 'utf8',
    timeout: 5_000,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
})
