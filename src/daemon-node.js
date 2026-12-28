import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Which Node.js binary the managed daemon runs, and whether it still starts.
//
// Homebrew installs every formula version under <prefix>/Cellar/<formula>/<version>
// and keeps <prefix>/opt/<formula> pointing at the current one. Node resolves
// symlinks in process.execPath, so a daemon written from it pinned the versioned
// path. After `brew upgrade` that binary loses its dylibs or disappears: the
// bridge keeps running from memory and only fails on its next start, when
// launchd/systemd crash-loop it. The daemon must name the stable opt path.
const CELLAR_BINARY = /^(.+)\/Cellar\/([^/]+)\/([^/]+)\/bin\/([^/]+)$/

export function homebrewCellarBinary(binaryPath) {
  const match = CELLAR_BINARY.exec(String(binaryPath || ''))
  if (!match) return null
  const [, prefix, formula, version, binary] = match
  return { prefix, formula, version, binary, optPath: `${prefix}/opt/${formula}/bin/${binary}` }
}

function isExecutableFile(filename) {
  try {
    fs.accessSync(filename, fs.constants.X_OK)
    return fs.statSync(filename).isFile()
  } catch {
    return false
  }
}

// The opt path only replaces the versioned one when it exists, is executable
// and still belongs to the same formula; anything else is left untouched.
export function stableDaemonNodePath(nodePath) {
  const cellar = homebrewCellarBinary(nodePath)
  if (!cellar) return nodePath
  try {
    const formulaRoot = fs.realpathSync(`${cellar.prefix}/Cellar/${cellar.formula}`)
    const target = fs.realpathSync(cellar.optPath)
    if (target.startsWith(`${formulaRoot}${path.sep}`) && isExecutableFile(cellar.optPath)) return cellar.optPath
  } catch {}
  return nodePath
}

export function daemonNodePathForInstall({ env = process.env, execPath = process.execPath } = {}) {
  return stableDaemonNodePath(env.WA_DAEMON_NODE || execPath)
}

function unescapeXml(value) {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

// First ProgramArguments entry of an XML LaunchAgent, also after a hand edit
// reformatted it (whitespace between the tags).
export function nodePathFromLaunchAgent(plist) {
  const match = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(String(plist || ''))
  return match ? unescapeXml(match[1]) : null
}

// First ExecStart token of a systemd unit, reversing systemd-service.js quoting.
export function nodePathFromSystemdUnit(unit) {
  const match = /^ExecStart=[-@:+!]*(?:"((?:[^"\\]|\\.)*)"|(\S+))/m.exec(String(unit || ''))
  if (!match) return null
  return match[1] !== undefined ? match[1].replace(/\\(.)/g, '$1') : match[2]
}

function firstLine(text) {
  return String(text || '').split('\n').map((line) => line.trim()).find(Boolean)?.slice(0, 300) || null
}

// Runs `<node> --version` with the minimal environment launchd/systemd gives
// the daemon (it never inherits the shell's), so a broken binary shows up the
// way it would on the next restart. A timeout is "unknown", never "broken".
function probeVersion(nodePath, timeoutMs) {
  const result = spawnSync(nodePath, ['--version'], {
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { PATH: `${path.dirname(nodePath)}:/usr/local/bin:/usr/bin:/bin`, HOME: os.homedir() },
  })
  if (result.error?.code === 'ETIMEDOUT') return { runs: null, version: null, error: `no answer to --version within ${timeoutMs} ms` }
  if (result.error) return { runs: false, version: null, error: result.error.code || result.error.message }
  if (result.status === 0) return { runs: true, version: firstLine(result.stdout), error: null }
  const exit = result.signal ? `exited with ${result.signal}` : `exited with code ${result.status}`
  return { runs: false, version: null, error: firstLine(result.stderr) || exit }
}

// Problems, worst first: missing, not_executable and fails_to_start stop the
// next daemon start; versioned_homebrew_path still works but breaks on a later
// `brew upgrade`.
export function inspectDaemonNode(nodePath, { probe = false, timeoutMs = 3000 } = {}) {
  if (!nodePath) return null
  const cellar = homebrewCellarBinary(nodePath)
  const stable = cellar ? stableDaemonNodePath(nodePath) : nodePath
  const exists = fs.existsSync(nodePath)
  const executable = exists && isExecutableFile(nodePath)
  const report = {
    path: nodePath,
    exists,
    executable,
    versionedHomebrewPath: Boolean(cellar),
    stablePath: stable === nodePath ? null : stable,
  }
  if (probe && executable) Object.assign(report, probeVersion(nodePath, timeoutMs))
  report.problem = !exists
    ? 'missing'
    : !executable
      ? 'not_executable'
      : report.runs === false
        ? 'fails_to_start'
        : cellar
          ? 'versioned_homebrew_path'
          : null
  return report
}

export function isFatalDaemonNodeProblem(report) {
  return ['missing', 'not_executable', 'fails_to_start'].includes(report?.problem)
}

// One actionable sentence for doctor/status. installPath is what `wa setup`
// would write now: if it is the same broken binary, rewriting cannot help.
export function daemonNodeAdvice(report, { installPath } = {}) {
  if (!report?.problem) return null
  const formula = homebrewFormula(report.path)
  const rewrite = installPath && installPath === report.path && isFatalDaemonNodeProblem(report)
    ? `\`wa setup\` would write that same path: repair that Node.js installation${formula ? ` (\`brew reinstall ${formula}\`)` : ''}, then run \`wa daemon restart\`.`
    : `Run \`wa setup\` (or \`wa daemon install\`) to rewrite the daemon with ${installPath ? `\`${installPath}\`` : 'the Node.js running this CLI'}; WhatsApp stays linked and no QR is needed.`
  const where = `The daemon's Node.js binary \`${report.path}\``
  if (report.problem === 'missing') return `${where} no longer exists, so the bridge cannot start (a running bridge keeps going from memory until its next restart). ${rewrite}`
  if (report.problem === 'not_executable') return `${where} is not executable, so the bridge cannot start. ${rewrite}`
  if (report.problem === 'fails_to_start') return `${where} fails to start (${report.error}), so launchd/systemd will crash-loop the bridge on its next start (usually an upgrade replaced a library it links against). ${rewrite}`
  return `${where} is a versioned Homebrew path; the next \`brew upgrade\` can leave it unable to start${report.stablePath ? ` (stable path: \`${report.stablePath}\`)` : ''}. ${rewrite}`
}

export function daemonNodeProblemPhrase(report) {
  if (report?.problem === 'missing') return 'no longer exists'
  if (report?.problem === 'not_executable') return 'is not executable'
  if (report?.problem === 'fails_to_start') return `fails to start (${report.error})`
  return null
}

function repairNode(report) {
  const formula = homebrewFormula(report.path)
  return `repair that Node.js installation${formula ? ` (\`brew reinstall ${formula}\`)` : ''} or point WA_DAEMON_NODE at a working one`
}

// Why `wa setup` / `wa daemon install` refuse: the binary they would write
// cannot start either, so installing would only crash-loop the bridge.
export function installNodeRefusal(report) {
  return `Not installing the daemon: the Node.js binary it would run, \`${report.path}\`, ${daemonNodeProblemPhrase(report)}. ${repairNode(report)[0].toUpperCase()}${repairNode(report).slice(1)}, then retry. The daemon file and any running bridge were left alone.`
}

// Why `wa daemon restart` refuses: the configured binary is broken and
// rewriting the daemon cannot fix it (same path, or the candidate is broken too).
export function restartNodeRefusal(configured, candidate) {
  const where = `the daemon's Node.js binary \`${configured.path}\` ${daemonNodeProblemPhrase(configured)}`
  const fix = !candidate || candidate.path === configured.path
    ? `\`wa setup\` would write that same path: ${repairNode(configured)}, then run \`wa daemon restart\`.`
    : `The Node.js \`wa setup\` would write instead, \`${candidate.path}\`, ${daemonNodeProblemPhrase(candidate)} too: ${repairNode(candidate)}, then run \`wa daemon restart\`.`
  return `Not restarting: ${where}, so the bridge would crash-loop. ${fix} The running bridge was left alone.`
}

// <prefix>/Cellar/<formula>/... or <prefix>/opt/<formula>/bin/... next to a Cellar.
function homebrewFormula(binaryPath) {
  const cellar = homebrewCellarBinary(binaryPath)
  if (cellar) return cellar.formula
  const opt = /^(.+)\/opt\/([^/]+)\/bin\/[^/]+$/.exec(String(binaryPath || ''))
  return opt && fs.existsSync(`${opt[1]}/Cellar`) ? opt[2] : null
}
