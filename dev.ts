import { createServer } from 'node:net'
import { logger } from './logger'

const apiHost = process.env.HOST ?? '127.0.0.1'
const apiPort = Number(process.env.API_PORT ?? 3001)
const webPort = 5173

export async function assertPortAvailable(host: string, port: number, service: string) {
  await new Promise<void>((resolve, reject) => {
    const probe = createServer()
    probe.once('error', (error: NodeJS.ErrnoException) => {
      reject(new Error(`${service} cannot start: ${host}:${port} is already in use (${error.code ?? error.message}).`))
    })
    probe.listen({ host, port, exclusive: true }, () => {
      probe.close((error) => (error ? reject(error) : resolve()))
    })
  })
}

if (import.meta.main) {
  if (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65_535) {
    logger.error('dev_port_check_failed', {
      service: 'api',
      port: process.env.API_PORT ?? 3001,
      reason: 'invalid_port',
    })
    process.exit(1)
  }

  try {
    if (apiPort === webPort)
      throw new Error(`API and Vite are both configured to use port ${webPort}. Set API_PORT to a different port.`)
    await assertPortAvailable(apiHost, apiPort, 'API server')
    await assertPortAvailable('0.0.0.0', webPort, 'Vite')
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not verify development server ports.'
    logger.error('dev_port_check_failed', { api_host: apiHost, api_port: apiPort, vite_port: webPort })
    console.error(message)
    process.exit(1)
  }

  const childOptions = {
    stdout: 'inherit' as const,
    stderr: 'inherit' as const,
  }
  const api = Bun.spawn([process.execPath, '--watch', 'server.ts'], {
    ...childOptions,
    env: { ...process.env, NODE_ENV: 'development' },
  })
  const web = Bun.spawn(
    [process.execPath, 'node_modules/vite/bin/vite.js', '--host', '0.0.0.0', '--port', String(webPort), '--strictPort'],
    childOptions,
  )
  logger.info('dev_child_started', { child: 'api' })
  logger.info('dev_child_started', { child: 'vite' })

  let stopping = false
  let stopPromise: Promise<void> | undefined

  function signalChild(child: typeof api, signal: 'SIGTERM' | 'SIGKILL') {
    if (child.exitCode === null) child.kill(signal)
  }

  function stop(signal?: 'SIGINT' | 'SIGTERM'): Promise<void> {
    if (stopPromise !== undefined) return stopPromise
    stopping = true
    logger.info('dev_children_stopping', { signal: signal ?? 'child_exit' })
    stopPromise = (async () => {
      const childrenExited = Promise.all([api.exited, web.exited])
      signalChild(api, 'SIGTERM')
      signalChild(web, 'SIGTERM')
      const timeout = setTimeout(() => {
        signalChild(api, 'SIGKILL')
        signalChild(web, 'SIGKILL')
      }, 2_000)
      timeout.unref?.()
      await childrenExited
      clearTimeout(timeout)
      if (signal) process.exitCode = signal === 'SIGINT' ? 130 : 143
    })()
    return stopPromise
  }

  process.once('SIGINT', () => {
    void stop('SIGINT')
  })
  process.once('SIGTERM', () => {
    void stop('SIGTERM')
  })

  const result = await Promise.race([
    api.exited.then((exitCode) => ({ child: 'api', exitCode })),
    web.exited.then((exitCode) => ({ child: 'vite', exitCode })),
  ])
  if (!stopping) {
    logger[result.exitCode === 0 ? 'info' : 'error']('dev_child_exited', {
      child: result.child,
      exit_code: result.exitCode,
    })
    await stop()
    process.exitCode = result.exitCode
  } else if (stopPromise !== undefined) {
    await stopPromise
  }
}
