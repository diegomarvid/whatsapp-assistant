import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { daemonNodePathForInstall, inspectDaemonNode, installNodeRefusal, isFatalDaemonNodeProblem, nodePathFromLaunchAgent, nodePathFromSystemdUnit, restartNodeRefusal } from './daemon-node.js'
import { run, tryRun } from './exec.js'
import { launchAgentLabel, launchAgentPlist } from './launch-agent.js'
import { paths, projectRoot } from './runtime-paths.js'
import { ensureRuntimeDirectories, fileExists } from './state-dirs.js'
import { systemdServiceName, systemdUserUnit, systemdUserUnitPath } from './systemd-service.js'

const { stateRoot, logsDir } = paths
export const launchAgentPath = path.join(os.homedir(), 'Library', 'LaunchAgents', `${launchAgentLabel}.plist`)
export const systemdUnitPath = systemdUserUnitPath({ home: os.homedir() })

function launchctlDomain() {
  return `gui/${process.getuid()}`
}

export function linuxServiceDiagnostics() {
  const manager = tryRun('systemctl', ['--user', 'show-environment'])
  const linger = tryRun('loginctl', ['show-user', String(process.getuid()), '-p', 'Linger', '--value'])
  return {
    type: 'systemd-user',
    name: systemdServiceName,
    unitExists: null,
    userManager: manager.status === 0 ? 'available' : null,
    linger: linger.status === 0 ? linger.stdout.trim() === 'yes' : null,
  }
}

function assertSetupPrerequisites() {
  const nodeMajor = Number(process.versions.node.split('.')[0])
  if (nodeMajor < 22) throw new Error(`WhatsApp Assistant requires Node.js 22 or newer; found ${process.version}. Install Node 22+, open a new shell, then rerun \`wa setup\`.`)
  if (process.platform !== 'linux') return
  const manager = tryRun('systemctl', ['--user', 'show-environment'])
  if (manager.status !== 0) {
    throw new Error('A systemd user manager is required for VPS persistence. Log in as the final non-root user (do not run `wa` with sudo), then run `systemctl --user status` and retry `wa setup`. On a system without systemd, run the bridge with your own supervisor.')
  }
}

export function lingerInstruction() {
  return `sudo loginctl enable-linger "${os.userInfo().username}"`
}

export function daemonDisplayName() {
  return process.platform === 'linux' ? systemdServiceName : launchAgentLabel
}

export async function installDaemon() {
  assertSetupPrerequisites()
  // Never a versioned Homebrew Cellar path: it stops starting after `brew upgrade`.
  const nodePath = daemonNodePathForInstall()
  // Checked before writing anything or stopping a running bridge: a binary
  // that cannot start would only leave launchd/systemd crash-looping it.
  const node = inspectDaemonNode(nodePath, { probe: true })
  if (isFatalDaemonNodeProblem(node)) throw new Error(installNodeRefusal(node))
  await ensureRuntimeDirectories()
  const serverPath = path.join(projectRoot, 'src', 'server.js')
  const entryPath = process.env.WA_DAEMON_ENTRY || serverPath
  const entryArguments = process.env.WA_DAEMON_ENTRY ? ['__daemon'] : []
  const workingDirectory = process.env.WA_DAEMON_CWD || path.dirname(serverPath)
  const bridgePort = process.env.WA_BRIDGE_PORT || null
  if (process.platform === 'linux') {
    await fs.mkdir(path.dirname(systemdUnitPath), { recursive: true, mode: 0o700 })
    const unit = systemdUserUnit({ nodePath, entryPath, entryArguments, stateRoot, logsDir, workingDirectory, bridgePort })
    await fs.writeFile(systemdUnitPath, unit, { mode: 0o600 })
    run('systemctl', ['--user', 'daemon-reload'])
    run('systemctl', ['--user', 'enable', '--now', systemdServiceName])
    return
  }
  if (process.platform !== 'darwin') throw new Error(`No managed daemon is available for ${process.platform}. Run the bridge with \`npm start\` under your process supervisor.`)
  await fs.mkdir(path.dirname(launchAgentPath), { recursive: true })
  const plist = launchAgentPlist({
    nodePath,
    serverPath,
    stateRoot,
    logsDir,
    entryPath,
    entryArguments,
    workingDirectory,
    bridgePort,
  })
  await fs.writeFile(launchAgentPath, plist, { mode: 0o600 })
  tryRun('launchctl', ['bootout', launchctlDomain(), launchAgentPath])
  run('launchctl', ['bootstrap', launchctlDomain(), launchAgentPath])
}

// The Node.js binary the installed daemon file names (null when no daemon is
// installed or the file cannot be read), inspected for the next start.
export async function configuredDaemonNode({ probe = false } = {}) {
  let nodePath = null
  if (process.platform === 'linux') {
    const unit = await fs.readFile(systemdUnitPath, 'utf8').catch(() => null)
    nodePath = unit && nodePathFromSystemdUnit(unit)
  } else if (process.platform === 'darwin') {
    const plist = await fs.readFile(launchAgentPath, 'utf8').catch(() => null)
    nodePath = plist && nodePathFromLaunchAgent(plist)
    if (plist && !nodePath) {
      // A binary plist (e.g. after `defaults write`) is not XML text.
      const extracted = tryRun('plutil', ['-extract', 'ProgramArguments.0', 'raw', '-o', '-', launchAgentPath])
      nodePath = extracted.status === 0 ? extracted.stdout.trim() || null : null
    }
  }
  return nodePath ? inspectDaemonNode(nodePath, { probe }) : null
}

export async function daemonStatus() {
  if (process.platform === 'linux') {
    const result = tryRun('systemctl', ['--user', 'status', '--no-pager', systemdServiceName])
    if (result.status !== 0) {
      console.log(`Daemon not installed or not running. Run: wa daemon install`)
      return
    }
    console.log(result.stdout.trim())
    return
  }
  if (process.platform !== 'darwin') throw new Error(`No managed daemon is available for ${process.platform}.`)
  const result = tryRun('launchctl', ['print', `${launchctlDomain()}/${launchAgentLabel}`])
  if (result.status !== 0) {
    console.log(`Daemon not installed or not running. Run: wa daemon install`)
    return
  }
  console.log(result.stdout.trim())
}

// Returns { action: 'installed' | 'restarted' | 'rewritten', ... }. Before a
// restart, the configured Node.js binary gets the same inspection as doctor:
// a broken one is never restarted into a crash loop. If `wa setup` would write
// a binary that starts, the daemon is rewritten with it (which restarts it);
// otherwise the restart is refused and the running bridge is left alone.
export async function restartDaemon() {
  const linux = process.platform === 'linux'
  if (!linux && process.platform !== 'darwin') throw new Error(`No managed daemon is available for ${process.platform}.`)
  if (!await fileExists(linux ? systemdUnitPath : launchAgentPath)) {
    await installDaemon()
    return { action: 'installed' }
  }
  const configured = await configuredDaemonNode({ probe: true })
  if (isFatalDaemonNodeProblem(configured)) {
    const installPath = daemonNodePathForInstall()
    const candidate = installPath === configured.path ? null : inspectDaemonNode(installPath, { probe: true })
    if (!candidate || isFatalDaemonNodeProblem(candidate)) throw new Error(restartNodeRefusal(configured, candidate))
    await installDaemon()
    // launchctl bootout + bootstrap already restarted it; `enable --now` does
    // not restart a unit that is still running from memory.
    if (linux) run('systemctl', ['--user', 'restart', systemdServiceName])
    return { action: 'rewritten', previous: configured, nodePath: installPath }
  }
  if (linux) run('systemctl', ['--user', 'restart', systemdServiceName])
  else run('launchctl', ['kickstart', '-k', `${launchctlDomain()}/${launchAgentLabel}`])
  return { action: 'restarted' }
}

export async function uninstallDaemon() {
  if (process.platform === 'linux') {
    tryRun('systemctl', ['--user', 'disable', '--now', systemdServiceName])
    await fs.rm(systemdUnitPath, { force: true })
    tryRun('systemctl', ['--user', 'daemon-reload'])
    return
  }
  if (process.platform !== 'darwin') throw new Error(`No managed daemon is available for ${process.platform}.`)
  tryRun('launchctl', ['bootout', launchctlDomain(), launchAgentPath])
  await fs.rm(launchAgentPath, { force: true })
}
