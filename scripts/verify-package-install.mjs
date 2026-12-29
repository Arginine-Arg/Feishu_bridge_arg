#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const packageJson = JSON.parse(
  await readFile(join(repositoryRoot, 'package.json'), 'utf8'),
);
const temporaryRoot = await mkdtemp(join(tmpdir(), 'arg-bridge-package-'));

try {
  const archive = process.argv[2]
    ? resolve(process.argv[2])
    : await createArchive(temporaryRoot);
  const prefix = join(temporaryRoot, 'prefix');
  const checksum = await createChecksum(archive, temporaryRoot);

  await createInstallConflicts(prefix, temporaryRoot, packageJson.name);

  execFileSync(
    'sh',
    [
      join(repositoryRoot, 'scripts', 'install-global.sh'),
      '--archive',
      archive,
      '--checksum',
      checksum,
      '--prefix',
      prefix,
    ],
    { cwd: repositoryRoot, stdio: 'inherit' },
  );

  const installedRoot = join(
    prefix,
    'lib',
    'node_modules',
    packageJson.name,
  );
  const installedPackageJson = JSON.parse(
    await readFile(join(installedRoot, 'package.json'), 'utf8'),
  );
  const installedRequire = createRequire(
    pathToFileURL(join(installedRoot, 'package.json')),
  );
  if (installedPackageJson.version !== packageJson.version) {
    throw new Error(
      `installed ${installedPackageJson.version}; expected ${packageJson.version}`,
    );
  }

  const installedRootStats = await lstat(installedRoot);
  if (installedRootStats.isSymbolicLink()) {
    throw new Error(`installed package must not be a temporary symlink: ${installedRoot}`);
  }

  const command = join(prefix, 'bin', 'arg-bridge');
  const commandTarget = await realpath(command);
  const expectedTarget = join(installedRoot, 'bin', 'arg-bridge.mjs');
  if (commandTarget !== expectedTarget) {
    throw new Error(`command points to ${commandTarget}; expected ${expectedTarget}`);
  }

  const reportedVersion = execFileSync(command, ['--version'], {
    encoding: 'utf8',
  }).trim();
  if (reportedVersion !== packageJson.version) {
    throw new Error(
      `command reported ${reportedVersion}; expected ${packageJson.version}`,
    );
  }

  const rsiSettingsHelp = execFileSync(command, ['settings', '--help'], { encoding: 'utf8' });
  if (!rsiSettingsHelp.includes('--rsi')) throw new Error('installed CLI lacks Project RSI settings');
  await readFile(join(installedRoot, 'scripts', 'project-rsi-bridge.py'), 'utf8');

  const vendorServer = join(
    installedRoot,
    'vendor',
    'mixagents-broker',
    'plugin',
    'mixagents-broker',
    'dist',
    'mcp-server.js',
  );
  const vendorServerSource = await readFile(vendorServer, 'utf8');
  if (!vendorServerSource.includes('read_agent_events')) {
    throw new Error('installed vendored MixAgents Broker lacks read_agent_events');
  }
  await Promise.all([
    readFile(join(installedRoot, 'vendor', 'mixagents-broker', 'LICENSE'), 'utf8'),
    readFile(join(installedRoot, 'vendor', 'mixagents-broker', 'UPSTREAM.md'), 'utf8'),
    readFile(
      join(
        installedRoot,
        'vendor',
        'mixagents-broker',
        'patches',
        'events-v1-source.patch',
      ),
      'utf8',
    ),
    readFile(join(installedRoot, 'THIRD_PARTY_MIXAGENTS_NOTICE'), 'utf8'),
  ]);
  if (supportsLegacyInstalledMixAgentsBroker()) {
    const legacyBrokerServer = installedRequire.resolve(
      'mixagents-broker/dist/server.js',
    );
    if (!(await readFile(legacyBrokerServer)).length) {
      throw new Error('installed legacy MixAgents Broker entry is empty');
    }
  } else {
    process.stdout.write(
      'Legacy MixAgents Broker dependency skipped by npm: current Node is below 22.19.0\n',
    );
  }
  const installedModule = await import(
    pathToFileURL(join(installedRoot, 'dist', 'index.js')).href
  );
  const launch = installedModule.resolveBundledMixAgentsLaunchConfig();
  if (
    !launch ||
    launch.command !== process.execPath ||
    launch.args[0] !== join(
      installedRoot,
      'vendor',
      'mixagents-broker',
      'plugin',
      'mixagents-broker',
      'dist',
      'server.js',
    )
  ) {
    throw new Error('installed package did not resolve its vendored MixAgents Broker');
  }

  process.stdout.write(
    `Verified arg-bridge ${reportedVersion} tarball install at ${installedRoot}\n`,
  );
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}

async function createArchive(destination) {
  const output = execFileSync(
    'npm',
    ['pack', '--ignore-scripts', '--json', '--pack-destination', destination],
    { cwd: repositoryRoot, encoding: 'utf8' },
  );
  const result = JSON.parse(output);
  const filename = result[0]?.filename;
  if (!filename) {
    throw new Error('npm pack did not report an archive filename');
  }
  return join(destination, filename);
}

async function createChecksum(archive, destination) {
  const digest = createHash('sha256')
    .update(await readFile(archive))
    .digest('hex');
  const checksum = join(destination, 'archive.sha256');
  await writeFile(checksum, `${digest}  archive.tgz\n`);
  return checksum;
}

async function createInstallConflicts(prefix, destination, packageName) {
  const globalRoot = join(prefix, 'lib', 'node_modules');
  const binRoot = join(prefix, 'bin');
  const missingTarget = join(destination, 'removed-git-clone');
  await mkdir(globalRoot, { recursive: true });
  await mkdir(binRoot, { recursive: true });
  await symlink(missingTarget, join(globalRoot, packageName));
  await writeFile(
    join(binRoot, 'arg-bridge'),
    '#!/bin/sh\nexec node "/tmp/legacy-arg-bridge/dist/cli.js" "$@"\n',
    { mode: 0o755 },
  );
  await symlink(missingTarget, join(binRoot, 'lark-channel-bridge'));
}

function supportsLegacyInstalledMixAgentsBroker(version = process.versions.node) {
  const match = /^(\d+)\.(\d+)/u.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 22 || (major === 22 && minor >= 19);
}
