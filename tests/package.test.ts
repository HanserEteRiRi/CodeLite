import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { test } from 'node:test'
import pkg from '../package.json' with { type: 'json' }

interface Packed {
  filename: string
  files: { path: string }[]
}

await test('npm 包可离线安装，并从其他工作区运行 codelite', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'code lite package-'))
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }))
  const home = join(temp, 'home')
  const prefix = join(temp, 'install')
  const workspace = join(temp, 'workspace')
  const skill = join(workspace, '.code-lite', 'skills', 'check-package')
  await mkdir(home)
  await mkdir(prefix)
  await mkdir(skill, { recursive: true })
  await writeFile(join(skill, 'SKILL.md'), '---\nname: check-package\ndescription: 检查安装包\n---\n正文')

  const env = { HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot }
  const npmCli = process.env.npm_execpath ?? (process.platform === 'win32'
    ? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    : undefined)
  function npm(cwd: string, ...args: string[]) {
    return execFileSync(npmCli ? process.execPath : 'npm', npmCli ? [npmCli, ...args] : args, {
      cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
      env: { ...env, PATH: process.env.PATH, npm_config_cache: join(temp, 'cache') },
    })
  }

  const root = dirname(import.meta.dirname)
  const output = npm(root, 'pack', '--silent', '--json', '--pack-destination', temp)
  const [packed] = JSON.parse(output) as Packed[]
  assert.ok(packed)
  const files = packed.files.map(file => file.path)
  const paths = files.filter(path => !path.startsWith('node_modules/'))
  const metadata = ['package.json', 'README.md', 'LICENSE']
  const modules = (await readdir(join(root, 'src'), { recursive: true }))
    .filter(path => path.endsWith('.ts') && !path.endsWith('.d.ts'))
    .map(path => 'dist/' + path.replaceAll(sep, '/').replace(/\.ts$/, '.js'))
  assert.deepEqual(paths.sort(), [...metadata, ...modules].sort())
  for (const name of Object.keys(pkg.dependencies)) assert.ok(files.includes(`node_modules/${name}/package.json`), name)

  npm(temp, 'install', '--prefix', prefix, '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
    join(temp, packed.filename))
  const installed = join(prefix, 'node_modules', pkg.name)
  await access(join(prefix, 'node_modules', '.bin', process.platform === 'win32' ? 'codelite.cmd' : 'codelite'))
  const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8')) as {
    bin: { codelite: string }
  }
  assert.equal(manifest.bin.codelite, 'dist/main.js')
  function run(...args: string[]) {
    return execFileSync(process.execPath, [join(installed, manifest.bin.codelite), ...args], {
      cwd: workspace, env, encoding: 'utf8',
    })
  }
  const help = run('--help')
  assert.match(help, /codelite chat/)
  assert.match(help, /codelite config setup/)
  assert.match(help, /codelite config test/)
  assert.doesNotMatch(help, /src\/main\.ts/)
  assert.equal(run('--version').trim(), pkg.version)
  assert.match(run('config', 'show'), /Anthropic Messages/)
  assert.match(run('skills', 'list'), /项目.*check-package.*检查安装包/)
})
