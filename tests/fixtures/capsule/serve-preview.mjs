// Zero-dependency local HTTP server for the runnable capsule state preview and browser checks.
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../../../', import.meta.url))

const ALLOWLIST = new Map([
  ['/', { path: 'tests/fixtures/capsule/preview.html', type: 'text/html' }],
  ['/preview.html', { path: 'tests/fixtures/capsule/preview.html', type: 'text/html' }],
  ['/ui/capsule.mjs', { path: 'ui/capsule.mjs', type: 'text/javascript' }],
  ['/ui/capsule.css', { path: 'ui/capsule.css', type: 'text/css' }],
])

export function startPreviewServer(port = 4179) {
  const server = createServer(async (req, res) => {
    const pathname = (req.url || '/').split('?')[0]
    const entry = ALLOWLIST.get(pathname)
    if (!entry || !['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(404).end()
      return
    }
    try {
      const data = await readFile(join(root, entry.path))
      res.writeHead(200, {
        'Content-Type': `${entry.type}; charset=utf-8`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      })
      res.end(req.method === 'HEAD' ? undefined : data)
    } catch {
      res.writeHead(500).end()
    }
  })
  return server.listen(port, '127.0.0.1')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = startPreviewServer(Number(process.env.PORT || 4179))
  server.once('listening', () => {
    console.log(`Capsule preview: http://127.0.0.1:${server.address().port}/preview.html`)
  })
}
