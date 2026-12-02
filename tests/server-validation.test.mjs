import assert from 'node:assert/strict'
import { createHash, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import { preservePasswords, publicConfig } from '../server/config-store.ts'
import { exportConfigJson } from '../src/models/config.ts'
import { validateConfig as validateConfigShape } from '../src/models/config-validation.ts'
import { loadFunction } from './coverage-helper.mjs'

const server = ts.createSourceFile(
  fileURLToPath(new URL('../server.ts', import.meta.url)),
  readFileSync(new URL('../server.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
)
const validateConfig = (value) => validateConfigShape(value, (name) =>
  name === 'SERVER_PASSWORD' ? 'environment-secret' : undefined)

test('config validation supplies defaults and strips trailing URL slash', () => {
  const result = validateConfig({
    schema_version: 1,
    servers: [
      {
        id: 'home-dns',
        name: ' Home DNS ',
        url: 'https://dns.example/',
        username: 'admin',
        password: 'secret',
        enabled: true,
      },
    ],
  })
  assert.deepEqual(JSON.parse(JSON.stringify(result.config)), {
    schema_version: 1,
    query_log_retention_days: 30,
    servers: [
      {
        id: 'home-dns',
        name: 'Home DNS',
        url: 'https://dns.example',
        username: 'admin',
        password: 'secret',
        enabled: true,
      },
    ],
  })
  assert.deepEqual(Array.from(result.errors), [])
})

test('config validation reports structural, duplicate, credential, and retention errors', () => {
  assert.deepEqual(Array.from(validateConfig(null).errors), ['Configuration must be an object.'])
  assert.match(
    validateConfig({ schema_version: 2, servers: 'bad', query_log_retention_days: 0 }).errors.join(' '),
    /schema_version/,
  )
  const result = validateConfig({
    schema_version: 1,
    query_log_retention_days: 3651,
    servers: [
      { id: 'Bad ID', name: '', url: 'ftp://dns.example/#fragment', username: 3, enabled: 'yes' },
      { id: 'dup', name: 'DNS', url: 'http://dns.example', username: '', enabled: true },
      { id: 'dup', name: 'DNS 2', url: 'http://dns.example', username: '', password_env: 'BAD-NAME', enabled: true },
    ],
  })
  const errors = Array.from(result.errors)
  assert.ok(errors.some((error) => error.includes('whole number between 1 and 3650')))
  assert.ok(errors.some((error) => error.includes('lowercase slug')))
  assert.ok(errors.some((error) => error.includes('must be unique')))
  assert.ok(errors.some((error) => error.includes('HTTP(S) URL')))
  assert.ok(errors.some((error) => error.includes('password_env')))
  assert.equal(result.config, undefined)
})

test('config validation reads legacy environment passwords and honors clear_password', () => {
  const result = validateConfig({
    schema_version: 1,
    servers: [
      {
        id: 'legacy',
        name: 'Legacy',
        url: 'http://dns.example',
        username: '',
        password_env: 'SERVER_PASSWORD',
        enabled: true,
      },
      {
        id: 'cleared',
        name: 'Cleared',
        url: 'http://dns.example',
        username: '',
        password: 'old',
        clear_password: true,
        enabled: true,
      },
    ],
  })
  assert.equal(result.config.servers[0].password, 'environment-secret')
  assert.equal(result.config.servers[1].password, '')
})

test('config writes retain passwords for unchanged server URLs and never expose them', () => {
  const url = 'http://dns.example'
  const config = {
    schema_version: 1,
    query_log_retention_days: 30,
    servers: [
      { id: 'keep', url, password: '', enabled: true },
      { id: 'clear', url, password: '', enabled: true },
      { id: 'changed', url: 'https://new.example', password: '', enabled: true },
      { id: 'replace', url: 'https://new.example', password: 'new-secret', enabled: true },
    ],
  }
  const saved = preservePasswords(
    config,
    [
      { id: 'keep', url, password: 'saved-secret' },
      { id: 'clear', url, password: 'old-secret' },
      { id: 'changed', url, password: 'old-secret' },
      { id: 'replace', url, password: 'old-secret' },
    ],
    {
      servers: [{ id: 'keep' }, { id: 'clear', clear_password: true }],
    },
  )
  assert.equal(saved.servers[0].password, 'saved-secret')
  assert.equal(saved.servers[1].password, '')
  assert.equal(saved.servers[2].password, '')
  assert.equal(saved.servers[3].password, 'new-secret')
  assert.deepEqual(JSON.parse(JSON.stringify(publicConfig(saved))).servers, [
    { ...config.servers[0], password_configured: true },
    { ...config.servers[1], password_configured: false },
    { ...config.servers[2], password_configured: false },
    { ...config.servers[3], password: '', password_configured: true },
  ])
})

test('configuration exports round-trip without credentials or password edit flags', () => {
  const server = { id: 'dns', name: 'DNS', url: 'https://dns.example', username: 'operator', enabled: true }
  const config = {
    schema_version: 1,
    query_log_retention_days: 15,
    servers: [{ ...server, password: 'secret', password_configured: true, clear_password: false }],
  }
  const exported = JSON.parse(exportConfigJson(config))
  assert.deepEqual(exported, { ...config, servers: [server] })
  assert.deepEqual(validateConfigShape(exported), {
    config: { ...config, servers: [{ ...server, password: '' }] },
    errors: [],
  })
  assert.match(validateConfigShape({ ...config, servers: [{ ...server, password_env: 'SERVER_PASSWORD' }] }).errors.join(' '), /password_env/)
})

test('normalizers reject invalid domains and clients while preserving valid identifiers', () => {
  const normalizeDomain = loadFunction(server, 'normalizeDomain', { URL })
  const normalizeClient = loadFunction(server, 'normalizeClient')
  assert.equal(normalizeDomain(' EXAMPLE.org. '), 'example.org')
  for (const value of ['', 'localhost', 'https://example.org', 'bad domain.example', 'a/b.example'])
    assert.equal(normalizeDomain(value), null)
  assert.equal(normalizeClient(' 192.0.2.1 '), '192.0.2.1')
  assert.equal(normalizeClient('bad client'), null)
  assert.equal(normalizeClient('x'.repeat(256)), null)
})

test('write token validation requires configured long token and exact bearer value', () => {
  const tokenIsValid = loadFunction(server, 'isValidConfigWriteToken', {
    configWriteToken: 'a'.repeat(32),
    configWriteTokenHash: createHash('sha256').update('a'.repeat(32)).digest(),
    createHash,
    timingSafeEqual,
  })
  const valid = loadFunction(server, 'hasValidWriteToken', { isValidConfigWriteToken: tokenIsValid })
  assert.equal(valid(new Request('http://localhost', { headers: { Authorization: `Bearer ${'a'.repeat(32)}` } })), true)
  assert.equal(valid(new Request('http://localhost', { headers: { Authorization: 'Bearer wrong' } })), false)
  assert.equal(valid(new Request('http://localhost', { headers: { Authorization: `Basic ${'a'.repeat(32)}` } })), false)
})

test('session cookies are Secure outside explicit development mode', () => {
  const shouldUseSecureSessionCookie = loadFunction(server, 'shouldUseSecureSessionCookie')
  assert.equal(shouldUseSecureSessionCookie('development'), false)
  assert.equal(shouldUseSecureSessionCookie('test'), true)
  assert.equal(shouldUseSecureSessionCookie(undefined), true)

  const secureCookie = loadFunction(server, 'sessionCookie', {
    managerSessionCookie: 'adg-manager-session',
    secureSessionCookie: true,
  })
  const developmentCookie = loadFunction(server, 'sessionCookie', {
    managerSessionCookie: 'adg-manager-session',
    secureSessionCookie: false,
  })
  assert.match(secureCookie('id', 60), /; Secure$/)
  assert.doesNotMatch(developmentCookie('id', 60), /; Secure/)
})
