import { spawnSync } from 'node:child_process'

export const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3')

// Core tests run without the optional Office environment. The document acceptance run requires it.
export function documentTestOptions(...modules) {
  const available = spawnSync(python, ['-s', '-c',
    'from importlib.util import find_spec\nimport sys\nsys.exit(not all(any(find_spec(n) for n in group.split("|")) for group in sys.argv[1:]))',
    ...modules], { stdio: 'ignore' }).status === 0
  if (available) return {}
  const reason = 'Missing optional Python dependencies: ' + modules.join(', ')
  if (process.env.SKYDIVE_TEST_DOCUMENTS === '1') throw Error(reason)
  return { skip: reason }
}
