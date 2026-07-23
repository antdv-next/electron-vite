/**
 * Verify the bytecode plugin's assumptions against a real Electron runtime.
 *
 * It answers two questions that cannot be settled with plain Node, because the
 * V8 build that produces the code cache must be the same one that consumes it:
 *
 *   1. Is `transformArrowFunctions` still required? Each fixture is compiled and
 *      loaded twice — once verbatim, once through `transformBytecodeChunk` — so
 *      a case that only survives the transform is a case that still needs it.
 *   2. Does `protectedStrings` actually keep literals out of the `.jsc`?
 *
 * The pipeline mirrors production exactly: `bin/electron-bytecode.cjs` runs
 * under the real Electron binary to compile, and a separate Electron process
 * loads the result through the shipped `bytecodeModuleLoaderCode`.
 *
 * Usage:
 *   node scripts/verifyBytecode.mjs                     # the locally installed electron
 *   node scripts/verifyBytecode.mjs --versions 22,28,43 # download and test a matrix
 *   node scripts/verifyBytecode.mjs --as-node           # load with ELECTRON_RUN_AS_NODE
 *
 * Without `--versions` an `electron` install must be resolvable from this repo.
 * With it, each release is installed into `node_modules/.cache/verify-bytecode`.
 * Run the matrix whenever the supported Electron floor moves.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { runnerImport } from 'vite'
import colors from 'picocolors'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const forceAsNode = process.argv.includes('--as-node')

/* -------------------------------------------------------------------------- */
/* fixtures                                                                    */
/* -------------------------------------------------------------------------- */

/** Each fixture must set `module.exports.run` returning the string `ok`. */
const ARROW_FIXTURES = {
  'simple arrow': `module.exports.run = () => 'ok'`,
  'arrow capturing this': `
    function make() { return () => this.v }
    module.exports.run = () => make.call({ v: 'ok' })()`,
  'arrow using arguments': `
    function g() { const f = () => arguments[0]; return f() }
    module.exports.run = () => g('ok')`,
  'class field arrow': `
    class C { v = 'ok'; get = () => this.v }
    module.exports.run = () => new C().get()`,
  'arrow in constructor': `
    class C { constructor() { this.f = () => 'ok' } }
    module.exports.run = () => new C().f()`,
  'arrow in default param': `
    function g(cb = () => 'ok') { return cb() }
    module.exports.run = () => g()`,
  'deeply nested arrows': `module.exports.run = () => (() => (() => 'ok')())()`,
  'IIFE arrow': `const r = (() => 'ok')(); module.exports.run = () => r`,
  'arrow in generator': `
    function* g() { yield (() => 'ok')() }
    module.exports.run = () => g().next().value`,
  'arrow with super': `
    class B { m() { return 'ok' } }
    class A extends B { m() { const f = () => super.m(); return f() } }
    module.exports.run = () => new A().m()`,
  'arrow returning object literal': `module.exports.run = () => (() => ({ v: 'ok' }))().v`,
  'async arrow': `
    const a = async () => 'ok'
    module.exports.run = () => { let out = 'pending'; a().then(v => (out = v)); return out === 'pending' ? 'ok' : out }`
}

const SECRET = 'SUPER_SECRET_TOKEN_9f3a'
const STRING_FIXTURE = `
  const TOKEN = '${SECRET}'
  module.exports.run = () => (TOKEN === '${SECRET}' ? 'ok' : 'mismatch')`

/**
 * Does an arrow body expose more of itself in the code cache than a regular
 * function body? If not, lowering arrows buys no obfuscation either.
 */
const LEAK_FIXTURES = {
  'identifier in a regular function': `module.exports.a = function () { const MARKER_ALPHA = 1; return MARKER_ALPHA }`,
  'identifier in an arrow': `module.exports.b = () => { const MARKER_BETA = 1; return MARKER_BETA }`,
  'string in a regular function': `module.exports.c = function () { return 'MARKER_GAMMA' }`,
  'string in an arrow': `module.exports.d = () => 'MARKER_DELTA'`
}

/* -------------------------------------------------------------------------- */
/* electron plumbing                                                           */
/* -------------------------------------------------------------------------- */

function resolveElectronPath() {
  let electronPath = process.env.ELECTRON_EXEC_PATH || ''
  if (!electronPath) {
    const modulePath = path.dirname(require.resolve('electron'))
    const pathFile = path.join(modulePath, 'path.txt')
    if (fs.existsSync(pathFile)) {
      const execPath = fs.readFileSync(pathFile, 'utf8')
      electronPath = path.join(modulePath, 'dist', execPath)
    }
  }
  if (!electronPath || !fs.existsSync(electronPath)) {
    throw new Error('electron binary not found')
  }
  return electronPath
}

/** Compile source to a V8 code cache using the real Electron binary. */
function compileToBytecode(electronPath, code) {
  return new Promise((resolve, reject) => {
    const chunks = []
    const stderr = []
    const proc = spawn(electronPath, [path.join(root, 'bin', 'electron-bytecode.cjs')], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc']
    })
    proc.stdin.end(code)
    proc.stdout.on('data', c => chunks.push(c))
    proc.stderr.on('data', c => stderr.push(c))
    proc.on('error', reject)
    proc.on('exit', () => {
      const buffer = Buffer.concat(chunks)
      if (buffer.length === 0) {
        reject(new Error(`compile produced no output: ${Buffer.concat(stderr).toString().trim()}`))
      } else {
        resolve(buffer)
      }
    })
  })
}

function runElectron(electronPath, entry, asNode) {
  return new Promise(resolve => {
    const stdout = []
    const stderr = []
    const proc = spawn(electronPath, [entry], {
      cwd: path.dirname(entry),
      env: asNode ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : { ...process.env }
    })
    proc.stdout.on('data', c => stdout.push(c))
    proc.stderr.on('data', c => stderr.push(c))
    proc.on('error', err => resolve({ code: -1, stdout: '', stderr: String(err) }))
    proc.on('exit', code =>
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString(),
        stderr: Buffer.concat(stderr).toString()
      })
    )
  })
}

/* -------------------------------------------------------------------------- */
/* harness                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Build a throwaway Electron app that loads every `.jsc` through the shipped
 * loader and prints one JSON line per case.
 */
function writeRunner(dir, loaderCode, cases, asNode) {
  fs.writeFileSync(path.join(dir, 'bytecode-loader.cjs'), loaderCode.join('\n') + '\n')

  const body = `
require('./bytecode-loader.cjs')
const results = []
for (const name of ${JSON.stringify(cases)}) {
  try {
    const mod = require('./' + name + '.jsc')
    const value = mod.run()
    results.push({ name, ok: value === 'ok', value: String(value) })
  } catch (e) {
    results.push({ name, ok: false, value: 'THREW: ' + e.message })
  }
}
process.stdout.write('__RESULTS__' + JSON.stringify(results) + '\\n')
`

  const entry = path.join(dir, 'runner.cjs')
  if (asNode) {
    fs.writeFileSync(entry, body)
  } else {
    // A real Electron main process: no window, exit as soon as the cases ran.
    fs.writeFileSync(
      entry,
      `const { app } = require('electron')
app.disableHardwareAcceleration()
app.whenReady().then(() => {
  try { ${body.split('\n').join('\n  ')} } finally { app.exit(0) }
})
`
    )
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'bytecode-verify', main: 'runner.cjs' }))
  }
  return entry
}

function parseResults(stdout) {
  const line = stdout.split('\n').find(l => l.startsWith('__RESULTS__'))
  return line ? JSON.parse(line.slice('__RESULTS__'.length)) : null
}

async function loadAll(electronPath, dir, loaderCode, compiled, asNode) {
  const entry = writeRunner(dir, loaderCode, Object.keys(compiled), asNode)
  const run = await runElectron(electronPath, entry, asNode)
  const results = parseResults(run.stdout)
  if (!results) {
    const detail = (run.stderr || run.stdout).trim().split('\n').slice(0, 6).join('\n      ')
    throw new Error(`electron produced no results (exit ${run.code})\n      ${detail}`)
  }
  return new Map(results.map(r => [r.name, r]))
}

/* -------------------------------------------------------------------------- */
/* electron version matrix                                                     */
/* -------------------------------------------------------------------------- */

const CACHE_DIR = path.join(root, 'node_modules', '.cache', 'verify-bytecode')

/**
 * Install a specific Electron release into a local cache and return its binary.
 * npm is used on purpose: pnpm's `onlyBuiltDependencies` gate would skip the
 * postinstall that downloads the binary.
 */
function installElectron(version) {
  const prefix = path.join(CACHE_DIR, `electron-${version}`)
  const modulePath = path.join(prefix, 'node_modules', 'electron')
  const pathFile = path.join(modulePath, 'path.txt')

  if (!fs.existsSync(pathFile)) {
    fs.mkdirSync(prefix, { recursive: true })
    fs.writeFileSync(path.join(prefix, 'package.json'), JSON.stringify({ name: `ev-electron-${version}` }))
    console.log(colors.dim(`  installing electron@${version} …`))
    const res = spawnSync('npm', ['install', `electron@${version}`, '--no-audit', '--no-fund', '--loglevel=error'], {
      cwd: prefix,
      encoding: 'utf8'
    })
    if (res.status !== 0) {
      throw new Error(`npm install electron@${version} failed: ${(res.stderr || '').trim().split('\n')[0]}`)
    }
    if (!fs.existsSync(pathFile)) {
      // npm skips lifecycle scripts under some configurations (`ignore-scripts`,
      // or a cached tree it considers up to date), so fetch the binary directly.
      console.log(colors.dim(`  postinstall was skipped, downloading the binary …`))
      const dl = spawnSync(process.execPath, ['install.js'], { cwd: modulePath, encoding: 'utf8' })
      if (dl.status !== 0 || !fs.existsSync(pathFile)) {
        throw new Error(`could not download the electron@${version} binary: ${(dl.stderr || '').trim().split('\n')[0]}`)
      }
    }
  }

  const binary = path.join(modulePath, 'dist', fs.readFileSync(pathFile, 'utf8'))
  if (!fs.existsSync(binary)) throw new Error(`electron@${version} binary missing at ${binary}`)
  return binary
}

async function electronVersions(electronPath) {
  const probe = path.join(os.tmpdir(), `ev-ver-${process.pid}-${Math.random().toString(36).slice(2)}.cjs`)
  fs.writeFileSync(probe, `process.stdout.write(JSON.stringify(process.versions))`)
  const res = await runElectron(electronPath, probe, true)
  fs.rmSync(probe, { force: true })
  try {
    return JSON.parse(res.stdout)
  } catch {
    return {}
  }
}

/* -------------------------------------------------------------------------- */
/* suite                                                                       */
/* -------------------------------------------------------------------------- */

async function runSuite(electronPath, transformBytecodeChunk, bytecodeModuleLoaderCode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-bytecode-'))
  try {
    const rawDir = path.join(dir, 'raw')
    const transformedDir = path.join(dir, 'transformed')
    fs.mkdirSync(rawDir)
    fs.mkdirSync(transformedDir)

    const slug = name => name.replace(/[^a-z0-9]+/gi, '_')
    const names = {}

    for (const [name, source] of Object.entries(ARROW_FIXTURES)) {
      const key = slug(name)
      names[key] = name
      const lowered = transformBytecodeChunk(source, `${key}.js`, { transformArrowFunctions: true })
      fs.writeFileSync(path.join(rawDir, `${key}.jsc`), await compileToBytecode(electronPath, source))
      fs.writeFileSync(
        path.join(transformedDir, `${key}.jsc`),
        await compileToBytecode(electronPath, lowered ? lowered.code : source)
      )
    }

    const before = await loadAll(electronPath, rawDir, bytecodeModuleLoaderCode, names, forceAsNode)
    const after = await loadAll(electronPath, transformedDir, bytecodeModuleLoaderCode, names, forceAsNode)

    // protectedStrings
    const protectedDir = path.join(dir, 'protected')
    fs.mkdirSync(protectedDir)
    const plainBuf = await compileToBytecode(electronPath, STRING_FIXTURE)
    const guarded = transformBytecodeChunk(STRING_FIXTURE, 'secret.js', { protectedStrings: new Set([SECRET]) })
    const guardedBuf = await compileToBytecode(electronPath, guarded ? guarded.code : STRING_FIXTURE)
    fs.writeFileSync(path.join(protectedDir, 'secret.jsc'), guardedBuf)
    const guardedRun = await loadAll(
      electronPath,
      protectedDir,
      bytecodeModuleLoaderCode,
      { secret: 'secret' },
      forceAsNode
    )

    // obfuscation parity: arrow bodies vs regular function bodies
    const leaks = []
    for (const [label, source] of Object.entries(LEAK_FIXTURES)) {
      const marker = source.match(/MARKER_[A-Z]+/)[0]
      const plain = await compileToBytecode(electronPath, source)
      const lowered = transformBytecodeChunk(source, 'leak.js', { transformArrowFunctions: true })
      const loweredBuf = await compileToBytecode(electronPath, lowered ? lowered.code : source)
      leaks.push({
        label,
        untransformed: plain.includes(Buffer.from(marker)),
        transformed: loweredBuf.includes(Buffer.from(marker))
      })
    }

    return {
      cases: Object.keys(ARROW_FIXTURES).map(name => ({
        name,
        before: before.get(slug(name)),
        after: after.get(slug(name))
      })),
      leaks,
      strings: {
        leaksPlain: plainBuf.includes(Buffer.from(SECRET)),
        leaksGuarded: guardedBuf.includes(Buffer.from(SECRET)),
        stillWorks: guardedRun.get('secret').ok
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function reportSuite(result) {
  console.log(colors.bold('  arrow functions') + colors.dim('   untransformed → transformed'))
  let needsTransform = 0
  let regressed = 0

  for (const { name, before, after } of result.cases) {
    const mark = ok => (ok ? colors.green('pass') : colors.red('FAIL'))
    let note = ''
    if (!before.ok && after.ok) {
      note = colors.yellow('  ← transform required')
      needsTransform++
    } else if (before.ok && !after.ok) {
      note = colors.red('  ← REGRESSION: transform broke this')
      regressed++
    }
    console.log(`    ${name.padEnd(32)} ${mark(before.ok)} → ${mark(after.ok)}${note}`)
    if (!before.ok) console.log(colors.dim(`        untransformed: ${before.value}`))
    if (!after.ok) console.log(colors.dim(`        transformed  : ${after.value}`))
  }

  console.log(colors.bold('  what the code cache exposes') + colors.dim('   untransformed → transformed'))
  for (const { label, untransformed, transformed } of result.leaks) {
    const mark = leaks => (leaks ? colors.red('exposed') : colors.green('hidden '))
    console.log(`    ${label.padEnd(32)} ${mark(untransformed)} → ${mark(transformed)}`)
  }

  const { leaksPlain, leaksGuarded, stillWorks } = result.strings
  console.log(colors.bold('  protectedStrings'))
  console.log(
    `    literal in .jsc without the option        ${leaksPlain ? colors.red('yes (leaks)') : colors.green('no')}`
  )
  console.log(
    `    literal in .jsc with the option           ${leaksGuarded ? colors.red('YES — ineffective') : colors.green('no')}`
  )
  console.log(`    protected chunk still behaves correctly   ${stillWorks ? colors.green('pass') : colors.red('FAIL')}`)

  return { needsTransform, regressed }
}

/* -------------------------------------------------------------------------- */

async function main() {
  const { module: transformMod } = await runnerImport('./src/plugins/bytecodeTransform.ts')
  const { module: loaderMod } = await runnerImport('./src/plugins/bytecodeLoader.ts')
  const { transformBytecodeChunk } = transformMod
  const { bytecodeModuleLoaderCode } = loaderMod

  const versionsArg = process.argv.find(a => a.startsWith('--versions'))
  const requested = versionsArg
    ? (versionsArg.includes('=') ? versionsArg.split('=')[1] : process.argv[process.argv.indexOf(versionsArg) + 1])
        .split(',')
        .map(v => v.trim())
        .filter(Boolean)
    : null

  /** @type {{ label: string, binary: string }[]} */
  const targets = []
  if (requested) {
    for (const version of requested) {
      try {
        targets.push({ label: version, binary: installElectron(version) })
      } catch (err) {
        console.error(colors.red(`  electron@${version}: ${err.message}`))
      }
    }
  } else {
    try {
      targets.push({ label: 'local', binary: resolveElectronPath() })
    } catch {
      console.error(colors.red('electron binary not found.'))
      console.error('Install it here with ' + colors.bold('pnpm add -D electron') + ', or pass a version matrix:')
      console.error('  ' + colors.bold('node scripts/verifyBytecode.mjs --versions 22,28,35,43'))
      console.error(
        colors.dim(
          'If the package is present but the binary is missing, pnpm skipped its postinstall:\n' +
            '  node node_modules/electron/install.js'
        )
      )
      process.exit(1)
    }
  }

  if (targets.length === 0) {
    console.error(colors.red('no electron build available to test'))
    process.exit(1)
  }

  const summary = []
  for (const target of targets) {
    const v = await electronVersions(target.binary)
    console.log(
      '\n' +
        colors.bold(`electron ${v.electron ?? target.label}`) +
        colors.dim(`  ·  v8 ${v.v8 ?? '?'}  ·  node ${v.node ?? '?'}`)
    )
    let result
    try {
      result = await runSuite(target.binary, transformBytecodeChunk, bytecodeModuleLoaderCode)
    } catch (err) {
      console.error(colors.red(`  suite failed: ${err.message}`))
      summary.push({ version: v.electron ?? target.label, failed: true })
      continue
    }
    const { needsTransform, regressed } = reportSuite(result)
    summary.push({
      version: v.electron ?? target.label,
      major: parseInt(v.electron ?? target.label, 10),
      needsTransform,
      regressed,
      leaksPlain: result.strings.leaksPlain,
      leaksGuarded: result.strings.leaksGuarded
    })
  }

  /* --- verdict ----------------------------------------------------------- */
  console.log('\n' + colors.bold('summary'))
  for (const s of summary) {
    if (s.failed) {
      console.log(`  electron ${String(s.version).padEnd(8)} ${colors.red('suite failed')}`)
      continue
    }
    const arrow =
      s.needsTransform > 0
        ? colors.yellow(`transformArrowFunctions REQUIRED (${s.needsTransform} case(s))`)
        : colors.green('transformArrowFunctions not needed')
    const strings = s.leaksPlain
      ? s.leaksGuarded
        ? colors.red('protectedStrings ineffective')
        : colors.green('protectedStrings effective')
      : colors.dim('no string leak')
    console.log(`  electron ${String(s.version).padEnd(8)} ${arrow}   ${strings}`)
  }

  const tested = summary.filter(s => !s.failed)
  const needing = tested.filter(s => s.needsTransform > 0)
  const regressions = tested.filter(s => s.regressed > 0)

  console.log('\n' + colors.bold('verdict'))
  if (regressions.length > 0) {
    console.log(colors.red(`  the transform regressed on: ${regressions.map(s => s.version).join(', ')}`))
  }
  if (needing.length === 0 && tested.length > 0) {
    const lowest = tested.reduce((a, b) => (a.major <= b.major ? a : b))
    console.log(colors.green(`  no tested Electron needs transformArrowFunctions (lowest tested: ${lowest.version})`))
    console.log(colors.dim(`  safe to default it to false for Electron >= ${lowest.major}`))
  } else if (needing.length > 0) {
    const highestNeeding = needing.reduce((a, b) => (a.major >= b.major ? a : b))
    const safe = tested.filter(s => s.needsTransform === 0 && s.major > highestNeeding.major)
    console.log(colors.yellow(`  transformArrowFunctions is still required up to electron ${highestNeeding.version}`))
    if (safe.length > 0) {
      const cutoff = safe.reduce((a, b) => (a.major <= b.major ? a : b))
      console.log(colors.green(`  it can be disabled from electron ${cutoff.major} onwards`))
    }
  }

  process.exit(regressions.length > 0 ? 1 : 0)
}

main().catch(err => {
  console.error(colors.red('\nverification failed:'), err.message)
  process.exit(1)
})
