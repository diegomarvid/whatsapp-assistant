import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  daemonNodeAdvice, daemonNodePathForInstall, homebrewCellarBinary, inspectDaemonNode,
  nodePathFromLaunchAgent, nodePathFromSystemdUnit, stableDaemonNodePath,
} from '../src/daemon-node.js'
import { launchAgentPlist } from '../src/launch-agent.js'
import { systemdUserUnit } from '../src/systemd-service.js'

const WORKING_NODE = '#!/bin/sh\necho v26.6.0\n'
// What the 2026-12-28 incident looked like: the old Cellar node linked a
// libllhttp that `brew upgrade` had replaced, and dyld aborted it at launch.
const DYLD_BROKEN_NODE = '#!/bin/sh\necho "dyld[4242]: Library not loaded: /opt/homebrew/opt/llhttp/lib/libllhttp.9.4.dylib" >&2\necho "  Referenced from: node" >&2\nexit 134\n'

async function tempDir(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

async function writeExecutable(filename, body = WORKING_NODE, mode = 0o755) {
  await fs.mkdir(path.dirname(filename), { recursive: true })
  await fs.writeFile(filename, body, { mode })
  await fs.chmod(filename, mode)
  return filename
}

// <prefix>/Cellar/<formula>/<version>/bin/node for each version, and
// <prefix>/opt/<formula> -> ../Cellar/<formula>/<optVersion> as Homebrew links it.
async function fakeHomebrew(prefix, { formula = 'node', versions = ['26.5.0', '26.6.0'], optVersion = versions.at(-1) } = {}) {
  for (const version of versions) await writeExecutable(path.join(prefix, 'Cellar', formula, version, 'bin', 'node'))
  if (optVersion) {
    await fs.mkdir(path.join(prefix, 'opt'), { recursive: true })
    await fs.symlink(path.join('..', 'Cellar', formula, optVersion), path.join(prefix, 'opt', formula))
  }
  return {
    cellarNode: (version) => path.join(prefix, 'Cellar', formula, version, 'bin', 'node'),
    optNode: path.join(prefix, 'opt', formula, 'bin', 'node'),
  }
}

test('a versioned Homebrew Cellar path is recognised on macOS and Linuxbrew prefixes', () => {
  assert.deepEqual(homebrewCellarBinary('/opt/homebrew/Cellar/node/26.5.0/bin/node'), {
    prefix: '/opt/homebrew', formula: 'node', version: '26.5.0', binary: 'node', optPath: '/opt/homebrew/opt/node/bin/node',
  })
  assert.equal(homebrewCellarBinary('/usr/local/Cellar/node@22/22.11.0_1/bin/node').optPath, '/usr/local/opt/node@22/bin/node')
  assert.equal(homebrewCellarBinary('/home/linuxbrew/.linuxbrew/Cellar/node/26.5.0/bin/node').optPath, '/home/linuxbrew/.linuxbrew/opt/node/bin/node')
  for (const stable of [
    '/opt/homebrew/opt/node/bin/node',
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    '/usr/bin/node',
    '/Users/example/.nvm/versions/node/v22.11.0/bin/node',
    '/opt/homebrew/Cellar/whatsapp-assistant/0.15.0/libexec/bin/wa',
    '',
    null,
  ]) assert.equal(homebrewCellarBinary(stable), null, String(stable))
})

test('the daemon is written with the stable opt path of the same formula', async (t) => {
  const prefix = path.join(await tempDir(t, 'wa-brew-'), 'homebrew')
  const brew = await fakeHomebrew(prefix)
  assert.equal(stableDaemonNodePath(brew.cellarNode('26.5.0')), brew.optNode, 'an older version follows the formula')
  assert.equal(stableDaemonNodePath(brew.cellarNode('26.6.0')), brew.optNode, 'the linked version too')
  await fs.rm(path.dirname(path.dirname(brew.cellarNode('26.5.0'))), { recursive: true })
  assert.equal(stableDaemonNodePath(brew.cellarNode('26.5.0')), brew.optNode, 'also after `brew cleanup` removed the old version')
})

test('Linuxbrew Cellar paths map to their opt path as well', async (t) => {
  const prefix = path.join(await tempDir(t, 'wa-linuxbrew-'), '.linuxbrew')
  const brew = await fakeHomebrew(prefix, { formula: 'node@22', versions: ['22.11.0', '22.12.0_1'] })
  assert.equal(stableDaemonNodePath(brew.cellarNode('22.11.0')), brew.optNode)
})

test('non-Homebrew paths are written unchanged', () => {
  for (const nodePath of ['/usr/local/bin/node', '/usr/bin/node', '/Users/example/.nvm/versions/node/v22.11.0/bin/node', '/opt/homebrew/opt/node/bin/node']) {
    assert.equal(stableDaemonNodePath(nodePath), nodePath)
  }
})

test('the versioned path is kept when no usable opt path of the same formula exists', async (t) => {
  const root = await tempDir(t, 'wa-brew-')
  const missingOpt = await fakeHomebrew(path.join(root, 'no-opt'), { optVersion: null })
  assert.equal(stableDaemonNodePath(missingOpt.cellarNode('26.5.0')), missingOpt.cellarNode('26.5.0'), 'opt missing')

  // opt/node pointing into another formula's keg is not "the same node".
  const otherPrefix = path.join(root, 'other-formula')
  await writeExecutable(path.join(otherPrefix, 'Cellar', 'node', '26.5.0', 'bin', 'node'))
  await writeExecutable(path.join(otherPrefix, 'Cellar', 'node@22', '22.11.0', 'bin', 'node'))
  await fs.mkdir(path.join(otherPrefix, 'opt'), { recursive: true })
  await fs.symlink(path.join('..', 'Cellar', 'node@22', '22.11.0'), path.join(otherPrefix, 'opt', 'node'))
  const pinned = path.join(otherPrefix, 'Cellar', 'node', '26.5.0', 'bin', 'node')
  assert.equal(stableDaemonNodePath(pinned), pinned, 'opt belongs to another formula')

  const notExecutable = await fakeHomebrew(path.join(root, 'not-executable'))
  await fs.chmod(notExecutable.optNode, 0o644)
  assert.equal(stableDaemonNodePath(notExecutable.cellarNode('26.5.0')), notExecutable.cellarNode('26.5.0'), 'opt not executable')
})

test('WA_DAEMON_NODE and process.execPath both resolve to the stable path, in ProgramArguments, ExecStart and PATH', async (t) => {
  const prefix = path.join(await tempDir(t, 'wa-brew-'), 'homebrew')
  const brew = await fakeHomebrew(prefix)
  const optBin = path.dirname(brew.optNode)
  assert.equal(daemonNodePathForInstall({ env: {}, execPath: brew.cellarNode('26.6.0') }), brew.optNode)
  assert.equal(daemonNodePathForInstall({ env: { WA_DAEMON_NODE: brew.cellarNode('26.5.0') }, execPath: '/usr/bin/node' }), brew.optNode)
  assert.equal(daemonNodePathForInstall({ env: { WA_DAEMON_NODE: '/custom/node' }, execPath: brew.cellarNode('26.6.0') }), '/custom/node')

  const nodePath = daemonNodePathForInstall({ env: {}, execPath: brew.cellarNode('26.5.0') })
  const plist = launchAgentPlist({ nodePath, serverPath: '/pkg/src/server.js', stateRoot: '/state', logsDir: '/state/logs' })
  assert.equal(nodePathFromLaunchAgent(plist), brew.optNode)
  assert.ok(plist.includes(`<key>PATH</key><string>${optBin}:/usr/local/bin:/usr/bin:/bin</string>`))
  assert.ok(!plist.includes('/Cellar/'))
  const unit = systemdUserUnit({ nodePath, entryPath: '/pkg/bin/wa.js', entryArguments: ['__daemon'], stateRoot: '/state', logsDir: '/state/logs' })
  assert.equal(nodePathFromSystemdUnit(unit), brew.optNode)
  assert.ok(unit.includes(`Environment="PATH=${optBin}:/usr/local/bin:/usr/bin:/bin"`))
})

test('the configured node is read back from generated and hand-edited daemon files', () => {
  const plist = launchAgentPlist({ nodePath: '/opt/homebrew/Cellar/node/26.5.0/bin/node', serverPath: '/pkg/src/server.js', stateRoot: '/state', logsDir: '/state/logs' })
  assert.equal(nodePathFromLaunchAgent(plist), '/opt/homebrew/Cellar/node/26.5.0/bin/node')
  const reformatted = `<plist version="1.0">\n<dict>\n\t<key>ProgramArguments</key>\n\t<array>\n\t\t<string>/Users/a&amp;b/node</string>\n\t\t<string>/pkg/src/server.js</string>\n\t</array>\n</dict>\n</plist>\n`
  assert.equal(nodePathFromLaunchAgent(reformatted), '/Users/a&b/node')
  assert.equal(nodePathFromLaunchAgent('<plist><dict><key>Label</key><string>x</string></dict></plist>'), null)

  const unit = systemdUserUnit({ nodePath: '/home/my user/n$de/bin/node', entryPath: '/pkg/bin/wa.js', stateRoot: '/state', logsDir: '/state/logs' })
  assert.equal(nodePathFromSystemdUnit(unit), '/home/my user/n$de/bin/node')
  assert.equal(nodePathFromSystemdUnit('[Service]\nExecStart=/usr/bin/node /pkg/bin/wa.js __daemon\n'), '/usr/bin/node')
  assert.equal(nodePathFromSystemdUnit('[Service]\nType=simple\n'), null)
})

test('inspection names a missing, non-executable or unstartable daemon binary', async (t) => {
  const root = await tempDir(t, 'wa-node-')
  const missing = inspectDaemonNode(path.join(root, 'Cellar', 'node', '26.5.0', 'bin', 'node'), { probe: true })
  assert.equal(missing.exists, false)
  assert.equal(missing.problem, 'missing')

  const plain = await writeExecutable(path.join(root, 'plain', 'node'), WORKING_NODE, 0o644)
  assert.equal(inspectDaemonNode(plain, { probe: true }).problem, 'not_executable')

  const broken = await writeExecutable(path.join(root, 'broken', 'node'), DYLD_BROKEN_NODE)
  const report = inspectDaemonNode(broken, { probe: true })
  assert.equal(report.runs, false)
  assert.equal(report.problem, 'fails_to_start')
  assert.match(report.error, /^dyld\[4242\]: Library not loaded: .*libllhttp\.9\.4\.dylib$/)
  assert.equal(inspectDaemonNode(broken).problem, null, 'without probe only the filesystem is checked')

  const working = await writeExecutable(path.join(root, 'working', 'node'))
  assert.deepEqual(inspectDaemonNode(working, { probe: true }), {
    path: working, exists: true, executable: true, versionedHomebrewPath: false, stablePath: null, runs: true, version: 'v26.6.0', error: null, problem: null,
  })

  const slow = await writeExecutable(path.join(root, 'slow', 'node'), '#!/bin/sh\nexec sleep 5\n')
  const timedOut = inspectDaemonNode(slow, { probe: true, timeoutMs: 200 })
  assert.equal(timedOut.runs, null)
  assert.equal(timedOut.problem, null, 'a slow answer is unknown, not broken')
  assert.equal(inspectDaemonNode(null), null)
})

test('a working versioned Cellar binary is reported with its stable replacement', async (t) => {
  const prefix = path.join(await tempDir(t, 'wa-brew-'), 'homebrew')
  const brew = await fakeHomebrew(prefix)
  const report = inspectDaemonNode(brew.cellarNode('26.5.0'), { probe: true })
  assert.equal(report.runs, true)
  assert.equal(report.versionedHomebrewPath, true)
  assert.equal(report.stablePath, brew.optNode)
  assert.equal(report.problem, 'versioned_homebrew_path')
  const advice = daemonNodeAdvice(report, { installPath: brew.optNode })
  assert.match(advice, /versioned Homebrew path/)
  assert.ok(advice.includes(`\`wa setup\` (or \`wa daemon install\`) to rewrite the daemon with \`${brew.optNode}\``))
})

test('advice says how to fix each problem, and not to rewrite the same broken path', () => {
  const missing = { path: '/opt/homebrew/Cellar/node/26.5.0/bin/node', problem: 'missing' }
  assert.match(daemonNodeAdvice(missing, { installPath: '/opt/homebrew/opt/node/bin/node' }), /no longer exists.*Run `wa setup`.*no QR is needed/)
  const broken = { path: '/opt/homebrew/Cellar/node/26.5.0/bin/node', problem: 'fails_to_start', error: 'dyld[1]: Library not loaded: libllhttp.9.4.dylib' }
  assert.match(daemonNodeAdvice(broken, { installPath: '/opt/homebrew/opt/node/bin/node' }), /fails to start \(dyld\[1\]: Library not loaded: libllhttp\.9\.4\.dylib\).*Run `wa setup`/)
  const same = daemonNodeAdvice(broken, { installPath: broken.path })
  assert.match(same, /would write that same path/)
  assert.match(same, /brew reinstall node/)
  assert.equal(daemonNodeAdvice({ path: '/usr/bin/node', problem: null }), null)
  assert.equal(daemonNodeAdvice(null), null)
})
