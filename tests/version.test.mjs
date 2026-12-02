import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'vite'
import { parse } from 'yaml'

test('frontend embeds its release tag and falls back to dev for unversioned builds', async () => {
  const previous = process.env.VITE_APP_VERSION
  try {
    for (const tag of ['v1.5.6', 'v2.0.0', '']) {
      process.env.VITE_APP_VERSION = tag
      const output = await build({
        configFile: false,
        envDir: false,
        logLevel: 'silent',
        build: {
          write: false,
          minify: false,
          lib: {
            entry: fileURLToPath(new URL('../src/models/version.ts', import.meta.url)),
            formats: ['es'],
            fileName: 'version',
          },
        },
      })
      const outputs = Array.isArray(output) ? output : [output]
      const chunk = outputs.flatMap((result) => result.output).find((item) => item.type === 'chunk' && item.isEntry)
      assert.ok(chunk)
      const module = await import(`data:text/javascript;base64,${Buffer.from(chunk.code).toString('base64')}`)
      assert.equal(module.appVersion, tag || 'dev')
    }
  } finally {
    if (previous === undefined) delete process.env.VITE_APP_VERSION
    else process.env.VITE_APP_VERSION = previous
  }
})

test('Docker releases use one Forgejo tag for the image, version label, and frontend build', () => {
  const workflow = parse(readFileSync(new URL('../.gitea/workflows/docker-release.yml', import.meta.url), 'utf8'))
  const steps = workflow.jobs.release.steps
  const metadata = steps.find((step) => step.id === 'meta').with
  const imageBuild = steps.find((step) => step.id === 'build').with
  assert.match(metadata.tags, /type=raw,value=\$\{\{ github\.ref_name \}\}/)
  assert.match(metadata.labels, /org\.opencontainers\.image\.version=\$\{\{ github\.ref_name \}\}/)
  assert.match(imageBuild['build-args'].trim(), /^APP_VERSION=\$\{\{ github\.ref_name \}\}$/)
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8')
  assert.match(dockerfile, /ARG APP_VERSION=dev\nRUN VITE_APP_VERSION="\$APP_VERSION" bun run build/)
  assert.match(steps.find((step) => step.name === 'Create Forgejo release entry').with.tag, /github\.ref_name/)
})
