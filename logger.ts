type LogLevel = 'debug' | 'info' | 'warn' | 'error'
type LogFields = Record<string, unknown>

const priorities: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }
const requestedLevel = (process.env.LOG_LEVEL ?? 'info').toLowerCase()
const validLevel = Object.hasOwn(priorities, requestedLevel)
const threshold: number = validLevel ? priorities[requestedLevel as LogLevel] : priorities.info

function redact(value: unknown, key = ''): unknown {
  if (/(authorization|token|password|secret|credential|cookie|body|config)/i.test(key)) return '[REDACTED]'
  if (Array.isArray(value)) return value.map((item) => redact(item))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, childValue]) => [childKey, redact(childValue, childKey)]),
    )
  }
  return value
}

function write(level: LogLevel, event: string, fields: LogFields = {}) {
  if (priorities[level] < threshold) return
  const timestamp = new Date().toISOString()
  const details = Object.keys(fields).length ? ` ${JSON.stringify(redact(fields))}` : ''
  const colorEnabled =
    process.env.FORCE_COLOR !== '0' &&
    !process.env.NO_COLOR &&
    (Boolean(process.stdout.isTTY) || Boolean(process.env.FORCE_COLOR))
  const colors: Record<LogLevel, string> = { debug: '\x1b[90m', info: '\x1b[36m', warn: '\x1b[33m', error: '\x1b[31m' }
  const reset = colorEnabled ? '\x1b[0m' : ''
  const dim = colorEnabled ? '\x1b[90m' : ''
  const bold = colorEnabled ? '\x1b[1m' : ''
  const entry = `${dim}[${timestamp}]${reset} ${colors[level]}${level.toUpperCase().padEnd(5)}${reset} ${bold}${event}${reset}${details}`
  if (level === 'error') console.error(entry)
  else if (level === 'warn') console.warn(entry)
  else console.log(entry)
}

export const logger = {
  debug: (event: string, fields?: LogFields) => write('debug', event, fields),
  info: (event: string, fields?: LogFields) => write('info', event, fields),
  warn: (event: string, fields?: LogFields) => write('warn', event, fields),
  error: (event: string, fields?: LogFields) => write('error', event, fields),
}

if (!validLevel) {
  write('warn', 'invalid_log_level', { configured_level: requestedLevel, fallback_level: 'info' })
}
