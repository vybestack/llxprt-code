/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { execSync, spawn, exec, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { parse } from 'shell-quote';
import type { Config, SandboxConfig } from '@vybestack/llxprt-code-core';
import { FatalSandboxError } from '@vybestack/llxprt-code-core';
import { debugLogger } from '@vybestack/llxprt-code-telemetry';
import type {
  PortForwardingResult,
  CredentialProxyBridgeResult,
  SshAgentResult,
} from './sandbox-ssh.js';
import { containerMountSources } from './sandbox-capability.js';
import {
  buildCapabilityFileCapture,
  CAPABILITY_CONTAINER_DIR,
  CAPABILITY_FD_REOPEN,
  CAPABILITY_VARIABLE_RESET,
  shellSingleQuote,
} from './sandbox-capability-container.js';
import {
  getContainerPath,
  mountGitConfigFiles,
  buildSandboxEnvArgs,
  isSandboxDebugModeEnabled,
  shouldAllocateSandboxTty,
  shouldUseCurrentUserInSandbox,
  resolveSandboxContainerHome,
  parseImageName,
  sandboxPorts,
  resolveDebugPort,
} from './sandbox-env.js';
import { canonicalizeExistingPath } from './sandbox-path-canonicalization.js';
import {
  buildContainerDeviceArgs,
  preflightSandboxDevices,
  resolveSandboxDevices,
} from './sandbox-devices.js';
import { addSandboxOwnershipLabels } from './sandbox-owner-labels.js';
import { Storage } from '@vybestack/llxprt-code-storage';
import type { DependencyVolumeLifecycle } from './sandbox-node-modules.js';
import type { SandboxLaunchLifecycle } from './sandbox-lifecycle.js';
import type { SourceDependencyPreparationPlan } from './sandbox-dependency-preparation.js';
import {
  setupCredentialProxy,
  type CredentialProxyBridgeCleanup,
} from './sandbox-credential-proxy.js';
import {
  awaitSandboxProxyReady,
  resolveSandboxProxyPort,
  resolveSandboxProxyUrl,
} from './sandbox-network-proxy.js';

export { containerMountSources, setupCredentialProxy };
export type { CredentialProxyBridgeCleanup };

const execAsync = promisify(exec);

export interface ProxyContainerHandle {
  process: ChildProcess;
  command: string;
  /**
   * True once this launcher began removing the sidecar on purpose (a host
   * stop signal, process exit or a failed launch), so a close that follows is
   * the stop taking effect and not the sidecar failing.
   */
  isStopRequested: () => boolean;
}

export interface ContainerSandboxPrepared {
  args: string[];
  finalEntrypoint: string[];
  proxyCommand: string | undefined;
  userFlag: string;
  image: string;
  containerName: string;
  workdir: string;
  portForwardingResult: PortForwardingResult | undefined;
  credentialProxyBridgeResult: CredentialProxyBridgeResult | undefined;
  credentialProxyBridgeCleanup: CredentialProxyBridgeCleanup | undefined;
  dependencyVolumeLifecycle: DependencyVolumeLifecycle;
  /** Set for a source checkout: the separate dependency preparation run. */
  sourceDependencyPreparation?: SourceDependencyPreparationPlan | undefined;
  reservedTunnelPorts: Set<number>;
  sshResult: SshAgentResult;
}

const LOCAL_DEV_SANDBOX_IMAGE_NAME = 'llxprt-code-sandbox';
const SANDBOX_NETWORK_NAME = 'llxprt-code-sandbox';
const SANDBOX_PROXY_NAME = 'llxprt-code-sandbox-proxy';

export { LOCAL_DEV_SANDBOX_IMAGE_NAME };

/**
 * Privilege-hardening flags applied to EVERY Docker/Podman sandbox container
 * run, including the proxy sidecar: drop every Linux capability and forbid
 * privilege escalation. Centralized here so no `run` argv can omit it. User
 * SANDBOX_FLAGS are still applied afterward (in buildContainerRunArgs), so a
 * user can add a specific capability back. See
 * project-plans/issue-2902-sandbox-privilege-hardening.md.
 */
const BASE_CONTAINER_HARDENING_FLAGS = [
  '--cap-drop=ALL',
  '--security-opt',
  'no-new-privileges',
] as const;

/** Rewrites the loopback hostname of a proxy URL to the sandbox proxy name. */
function rewriteProxyHostname(proxyUrl: string): string {
  try {
    const parsed = new URL(proxyUrl);
    if (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '::1' ||
      parsed.hostname === '[::1]'
    ) {
      parsed.hostname = SANDBOX_PROXY_NAME;
      return parsed.toString();
    }
    return proxyUrl;
  } catch {
    return proxyUrl;
  }
}

function isNonEmptyEnvValue(value: string | undefined): value is string {
  return value !== undefined && value !== '';
}

function appendDeviceArgs(args: string[], config: SandboxConfig): void {
  if (config.devices === undefined || config.devices.length === 0) {
    return;
  }
  const resolved = resolveSandboxDevices(config.devices);
  preflightSandboxDevices(resolved);
  args.push(...buildContainerDeviceArgs(resolved));
}

/**
 * The policy flags every sandbox container run shares, in launch order:
 * privilege hardening, the user's SANDBOX_FLAGS, resource limits and the
 * network-off setting. The main container and the source-checkout dependency
 * preparation container both start from this list so they cannot drift apart.
 */
export function buildContainerPolicyArgs(): string[] {
  const args: string[] = [];
  // Privilege hardening defaults: applied before SANDBOX_FLAGS so a user can
  // still add specific capabilities back via SANDBOX_FLAGS. See
  // project-plans/issue-2902-sandbox-privilege-hardening.md.
  args.push(...BASE_CONTAINER_HARDENING_FLAGS);
  if (process.env.SANDBOX_FLAGS) {
    const flags = parse(process.env.SANDBOX_FLAGS, process.env).filter(
      (f): f is string => typeof f === 'string',
    );
    args.push(...flags);
  }
  const resourceCpus =
    process.env.LLXPRT_SANDBOX_CPUS ?? process.env.SANDBOX_CPUS;
  if (isNonEmptyEnvValue(resourceCpus)) args.push('--cpus', resourceCpus);
  const resourceMemory =
    process.env.LLXPRT_SANDBOX_MEMORY ?? process.env.SANDBOX_MEMORY;
  if (isNonEmptyEnvValue(resourceMemory)) args.push('--memory', resourceMemory);
  const resourcePids =
    process.env.LLXPRT_SANDBOX_PIDS ?? process.env.SANDBOX_PIDS;
  if (isNonEmptyEnvValue(resourcePids)) args.push('--pids-limit', resourcePids);
  const networkMode =
    process.env.LLXPRT_SANDBOX_NETWORK ?? process.env.SANDBOX_NETWORK;
  if (networkMode === 'off') {
    args.push('--network', 'none');
  } else if (
    networkMode === 'proxied' &&
    !process.env.LLXPRT_SANDBOX_PROXY_COMMAND?.trim()
  ) {
    throw new FatalSandboxError(
      'Sandbox network mode "proxied" requires a non-empty LLXPRT_SANDBOX_PROXY_COMMAND.',
    );
  }
  return args;
}

/** Builds docker/podman run args. */
export function buildContainerRunArgs(
  config: SandboxConfig,
  image: string,
  workdir: string,
  containerWorkdir: string,
  sessionTmpdir: string,
): string[] {
  const args = ['run', '-i', '--rm', '--init', '--workdir', containerWorkdir];
  args.push(...buildContainerPolicyArgs());
  appendDeviceArgs(args, config);
  if (shouldAllocateSandboxTty()) args.push('-t');
  args.push('--volume', `${workdir}:${containerWorkdir}`);
  // Issue #3081: mount the host config directory at path parity and pin
  // LLXPRT_CONFIG_HOME to the mount destination. The legacy dot-llxprt
  // destination under the container home was dropped: the in-container CLI
  // resolves its config through Storage, so nothing was mounted where it
  // looks and every sandboxed launch saw an empty config. Pinning
  // LLXPRT_CONFIG_HOME also short-circuits the in-container startup
  // migration. The host dir is resolved dynamically through Storage (not the
  // module-load-time constant) so the legacy-fallback path in cli.tsx that
  // sets LLXPRT_CONFIG_HOME at runtime is honoured by the mount too. The
  // startup lifecycle (cli.tsx) creates this directory long before any
  // sandbox launch, so no defensive mkdir is needed here. Data/cache/log
  // stay container-local (ephemeral); only the config directory crosses the
  // boundary — mounting the data directory would push raw OAuth/provider
  // credentials across the sandbox boundary (#2946). Their roots are pinned
  // from the real container HOME inside the entrypoint (sandbox-entrypoint.ts)
  // so they follow the image's default user home; they cannot be left unset
  // because resolveGlobalDataDir/CacheDir/LogDir fall back to
  // LLXPRT_CONFIG_HOME. The config mount needs the :z SELinux shared label
  // under podman (matching the SSH-agent socket mount in setupSshAgentLinux)
  // so a labelled container process can read/write it on SELinux hosts.
  const hostConfigDir = Storage.getGlobalConfigDir();
  const containerConfigDir = getContainerPath(hostConfigDir);
  const configMountLabel = config.command === 'podman' ? ':z' : '';
  args.push(
    '--volume',
    `${hostConfigDir}:${containerConfigDir}${configMountLabel}`,
  );
  args.push('--env', `LLXPRT_CONFIG_HOME=${containerConfigDir}`);
  const containerHome = resolveSandboxContainerHome();
  mountGitConfigFiles(args, os.homedir(), containerHome);
  // Issue #3440: mount only the per-session subdirectory so host-only
  // capability directories under the runtime root remain unreadable in the
  // container, preserving issue #1954 AC1.
  args.push('--volume', `${sessionTmpdir}:${getContainerPath(sessionTmpdir)}`);
  return args;
}

export function parseCustomMount(
  spec: string,
): readonly [string, string?, string?] {
  const fromStart = /^[A-Za-z]:[\\/]/.test(spec) ? 2 : 0;
  const fromEnd = spec.indexOf(':', fromStart);
  if (fromEnd === -1) return [spec];

  const from = spec.slice(0, fromEnd);
  const remainder = spec.slice(fromEnd + 1);
  const mode = /:(ro|rw)$/.exec(remainder);
  if (mode !== null) {
    return [from, remainder.slice(0, -mode[0].length), mode[1]];
  }

  const targetStart = /^[A-Za-z]:[\\/]/.test(remainder) ? 2 : 0;
  const unsupportedMode = remainder.indexOf(':', targetStart);
  if (unsupportedMode !== -1) {
    throw new FatalSandboxError(
      `Unsupported mount mode '${remainder.slice(unsupportedMode + 1)}' in '${spec}'; expected 'ro' or 'rw'`,
    );
  }
  return [from, remainder];
}

/** Adds custom SANDBOX_MOUNTS volume flags. */
function addCustomMounts(
  args: string[],
  mountsEnv: string,
  mountsEnvName: string,
): void {
  for (let mount of mountsEnv.split(',')) {
    const trimmed = mount.trim();
    if (trimmed !== '') {
      const [from, target, options] = parseCustomMount(trimmed);
      const to = target !== undefined && target !== '' ? target : from;
      const opts = options !== undefined && options !== '' ? options : 'ro';
      mount = `${from}:${to}:${opts}`;
      if (!path.isAbsolute(from)) {
        throw new FatalSandboxError(
          `Path '${from}' listed in ${mountsEnvName} must be absolute`,
        );
      }
      // Fail fast when the source cannot be resolved against the real
      // filesystem: absent at validation, removed or replaced between
      // discovery and resolution, cyclic, or malformed sources all surface
      // as the same classified preparation error naming the path (#3475).
      canonicalizeExistingPath(
        from,
        `validate the mount source listed in ${mountsEnvName}`,
      );
      debugLogger.error(`${mountsEnvName}: ${from} -> ${to} (${opts})`);
      args.push('--volume', mount);
    }
  }
}

/**
 * Env var names that SANDBOX_ENV may not override because the sandbox
 * infrastructure pins them authoritatively. `LLXPRT_CONFIG_HOME` is pinned by
 * `buildContainerRunArgs` to point at the config bind mount; a SANDBOX_ENV
 * value would come later in the argv and win under docker/podman last-wins
 * semantics, silently detaching the in-container CLI from its mounted config.
 * The data/cache/log roots are exported unconditionally from the container
 * `$HOME` inside the entrypoint (#3081) so they follow the image's real home;
 * reserving them here ensures a SANDBOX_ENV entry cannot also emit a host-side
 * `--env` that would shadow the entrypoint export under last-wins semantics.
 */
const RESERVED_SANDBOX_ENV_KEYS = new Set([
  'LLXPRT_CONFIG_HOME',
  'LLXPRT_DATA_HOME',
  'LLXPRT_CACHE_HOME',
  'LLXPRT_LOG_HOME',
  // #3464: the checkpoint store mount identity is pinned by the launcher; a
  // SANDBOX_ENV override could detach the entrypoint links (or point the
  // marker gate) at attacker-chosen paths inside the container.
  'LLXPRT_SANDBOX_PROJECT_KEY',
  'LLXPRT_SANDBOX_CHECKPOINT_STORE',
  'GIT_CEILING_DIRECTORIES',
]);

function parseSandboxEnvVars(): string[] {
  const entries: string[] = [];
  for (const raw of process.env.SANDBOX_ENV?.split(',') ?? []) {
    const env = raw.trim();
    if (env === '') {
      continue;
    }
    if (!env.includes('=')) {
      throw new FatalSandboxError(
        'SANDBOX_ENV must be a comma-separated list of key=value pairs',
      );
    }
    const envName = env.substring(0, env.indexOf('='));
    if (RESERVED_SANDBOX_ENV_KEYS.has(envName)) {
      throw new FatalSandboxError(
        `SANDBOX_ENV may not override reserved key '${envName}' (pinned by sandbox infrastructure)`,
      );
    }
    entries.push(env);
  }
  return entries;
}

/** Validates SANDBOX_ENV before sandbox image, network, or bridge side effects. */
export function validateContainerSandboxEnv(): void {
  parseSandboxEnvVars();
}

/** The `--env` pairs for the user's SANDBOX_ENV entries. */
export function buildUserSandboxEnvArgs(): string[] {
  const args: string[] = [];
  for (const env of parseSandboxEnvVars()) {
    const envName = env.substring(0, env.indexOf('='));
    debugLogger.log(`SANDBOX_ENV: ${envName}=<redacted>`);
    args.push('--env', env);
  }
  return args;
}

function addSandboxEnvVars(args: string[]): void {
  args.push(...buildUserSandboxEnvArgs());
}

/** Adds custom SANDBOX_MOUNTS volume flags. */
export function addContainerVolumeMounts(args: string[]): void {
  const mountsEnv =
    process.env.LLXPRT_SANDBOX_MOUNTS ?? process.env.SANDBOX_MOUNTS;
  const mountsEnvName =
    process.env.LLXPRT_SANDBOX_MOUNTS !== undefined
      ? 'LLXPRT_SANDBOX_MOUNTS'
      : 'SANDBOX_MOUNTS';
  if (mountsEnv !== undefined) {
    addCustomMounts(args, mountsEnv, mountsEnvName);
  }
}

/**
 * Writes the empty podman auth file inside a fresh 0700 directory so a file or
 * symlink another local user planted in the shared temp dir can neither be
 * overwritten nor substituted. The directory is removed when the CLI exits.
 */
function createEmptyAuthFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llxprt-podman-auth-'));
  const file = path.join(dir, 'empty_auth.json');
  fs.writeFileSync(file, '{}', { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
  process.once('exit', () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of a scratch directory at process exit.
    }
  });
  return file;
}

/** Adds environment variable flags for non-secret config, term, proxy, etc. */
export function addContainerEnvVars(
  args: string[],
  config: SandboxConfig,
  containerName: string,
  nodeArgs: string[],
  workdir: string,
): void {
  const envMap: Record<string, string | undefined> = {
    GOOGLE_GENAI_USE_VERTEXAI: process.env.GOOGLE_GENAI_USE_VERTEXAI,
    GOOGLE_GENAI_USE_GCA: process.env.GOOGLE_GENAI_USE_GCA,
    GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
    GOOGLE_CLOUD_LOCATION: process.env.GOOGLE_CLOUD_LOCATION,
    GEMINI_MODEL: process.env.GEMINI_MODEL,
    TERM: process.env.TERM,
    COLORTERM: process.env.COLORTERM,
    GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES?.split(
      path.delimiter,
    )
      .map(getContainerPath)
      .join(':'),
  };
  for (const [key, val] of Object.entries(envMap)) {
    if (val !== undefined) {
      args.push('--env', `${key}=${val}`);
    }
  }

  args.push(...buildSandboxEnvArgs(process.env));
  args.push('--env', 'GIT_DISCOVERY_ACROSS_FILESYSTEM=1');

  const virtualEnv = process.env.VIRTUAL_ENV;
  // #3462: an in-workspace venv is backed by a per-run engine-owned volume
  // planned together with the private dependency storage in
  // planPrivateDependencyMounts; only the in-container destination is pinned
  // here and no host directory is created or bound for it.
  if (
    virtualEnv !== undefined &&
    virtualEnv.length > 0 &&
    virtualEnv.toLowerCase().startsWith(workdir.toLowerCase())
  ) {
    args.push('--env', `VIRTUAL_ENV=${getContainerPath(virtualEnv)}`);
  }

  if (process.env.SANDBOX_ENV !== undefined) {
    addSandboxEnvVars(args);
  }

  const existingNodeOptions = process.env.NODE_OPTIONS ?? '';
  const allNodeOptions = [
    ...(existingNodeOptions !== '' ? [existingNodeOptions] : []),
    ...nodeArgs,
  ].join(' ');
  if (allNodeOptions.length > 0) {
    args.push('--env', `NODE_OPTIONS="${allNodeOptions}"`);
  }
  args.push('--env', `SANDBOX=${containerName}`);

  if (config.command === 'podman') {
    args.push('--authfile', createEmptyAuthFile());
  }
}

/**
 * The proxy environment a proxied container receives, with the loopback proxy
 * host rewritten to the sidecar's name. Empty when no proxy command is set.
 */
export function buildProxiedNetworkEnvArgs(): string[] {
  if (!isNonEmptyEnvValue(process.env.LLXPRT_SANDBOX_PROXY_COMMAND)) return [];
  const args: string[] = [];
  const proxy = rewriteProxyHostname(resolveSandboxProxyUrl(process.env));
  args.push('--env', `HTTPS_PROXY=${proxy}`);
  args.push('--env', `https_proxy=${proxy}`);
  args.push('--env', `HTTP_PROXY=${proxy}`);
  args.push('--env', `http_proxy=${proxy}`);
  const noProxy = process.env.NO_PROXY ?? process.env.no_proxy;
  if (noProxy !== undefined) {
    args.push('--env', `NO_PROXY=${noProxy}`);
    args.push('--env', `no_proxy=${noProxy}`);
  }
  return args;
}

/** Name of the internal network a proxied sandbox joins. */
export const SANDBOX_INTERNAL_NETWORK_NAME = SANDBOX_NETWORK_NAME;

/** Sets up container networking, including proxy env and network creation. */
export function setupContainerNetworking(
  args: string[],
  config: SandboxConfig,
  isPodmanMacOS: boolean,
): string | undefined {
  const proxyCommand = process.env.LLXPRT_SANDBOX_PROXY_COMMAND;
  if (isNonEmptyEnvValue(proxyCommand)) {
    args.push(...buildProxiedNetworkEnvArgs());
    // execSync resolves the command against the process STARTUP env in Bun,
    // so PATH mutations made in-process (e.g. by tests) are ignored unless
    // the current env is passed explicitly.
    execSync(
      `${config.command} network inspect ${SANDBOX_NETWORK_NAME} || ${config.command} network create --internal ${SANDBOX_NETWORK_NAME}`,
      { env: process.env },
    );
    args.push('--network', SANDBOX_NETWORK_NAME);
    execSync(
      `${config.command} network inspect ${SANDBOX_PROXY_NAME} || ${config.command} network create ${SANDBOX_PROXY_NAME}`,
      { env: process.env },
    );
  }

  if (!isPodmanMacOS) {
    for (const p of sandboxPorts()) {
      args.push('--publish', `${p}:${p}`);
    }
  }
  if (isSandboxDebugModeEnabled(process.env.DEBUG) && !isPodmanMacOS) {
    const debugPort = resolveDebugPort();
    args.push(`--publish`, `${debugPort}:${debugPort}`);
  }

  return proxyCommand;
}

/** Assigns a unique container name based on image name. */
export function assignContainerName(
  args: string[],
  config: SandboxConfig,
  image: string,
): string {
  const imageName = parseImageName(image);
  const containerNameCheck = execSync(
    `${config.command} ps -a --format "{{.Names}}"`,
    { env: process.env },
  )
    .toString()
    .trim();
  // Concurrent sandbox launches (e.g. several agents started at once) all
  // observe the same `ps -a` snapshot and would race to the same indexed
  // name; the loser aborts with "name already in use by <container id>".
  // The PID discriminator makes each concurrent launch claim a distinct
  // name, while the suffix loop still skips names held by stale containers
  // left over from a previous process that reused the PID.
  let containerName = `${imageName}-${process.pid}`;
  let suffix = 0;
  // Exact-match lookup: a substring check would treat the existing
  // `sandbox-0.11.0-111` as occupying `sandbox-0.11.0-11` too.
  const containerNames = containerNameCheck.split('\n').filter(Boolean);
  const existingNames = new Set(containerNames);
  while (existingNames.has(containerName)) {
    containerName = `${imageName}-${process.pid}-${++suffix}`;
  }
  addSandboxOwnershipLabels(args);
  args.push('--name', containerName, '--hostname', containerName);
  return containerName;
}

/**
 * Minimum capabilities required on the current-user path, proven by
 * leave-one-out testing against the sandbox image: groupadd/useradd need CHOWN
 * to write /etc/gshadow and /etc/shadow, and SETUID/SETGID create the matching
 * UID/GID and let su drop to them. DAC_OVERRIDE and FOWNER are NOT required.
 * Removing any one of these three breaks groupadd/useradd or su. See
 * project-plans/issue-2902-sandbox-privilege-hardening.md. Do not add more.
 */
const CURRENT_USER_CAPABILITIES = ['CHOWN', 'SETUID', 'SETGID'] as const;

/**
 * Single-quotes a value for the container entrypoint shell: every embedded
 * quote becomes '\'' (close quote, escaped quote, reopen), the standard
 * safe-representation for sh. The same escaping is applied to the wrapped
 * inner script below, so quoted values nest correctly.
 */
const shQuote = shellSingleQuote;

export interface ContainerUserOptions {
  /**
   * Where the capability directory is mounted in the container; must match
   * the `capabilityMountDir` the wrapped entrypoint was generated with.
   * Production uses the fixed private path.
   */
  readonly capabilityMountDir?: string;
}

/** Configures user/UID for the container and modifies entrypoint if needed. */
export async function setupContainerUser(
  args: string[],
  finalEntrypoint: string[],
  options: ContainerUserOptions = {},
): Promise<string> {
  let userFlag = '';

  if (shouldUseCurrentUserInSandbox()) {
    // Root is required here: this branch runs groupadd/useradd to create the
    // host user inside the container, then su to drop to that user's uid/gid.
    // Creating the user and writing /etc/shadow needs the capabilities below;
    // su is then invoked as root (already uid 0), so no-new-privileges does
    // not block it.
    args.push('--user', 'root');
    for (const cap of CURRENT_USER_CAPABILITIES) {
      args.push(`--cap-add=${cap}`);
    }
    const uid = execSync('id -u', { env: process.env }).toString().trim();
    const gid = execSync('id -g', { env: process.env }).toString().trim();

    const username = 'gemini';
    // Use the shared container-home resolution so the HOME pinned here and the
    // LLXPRT_*_HOME roots set by buildContainerRunArgs agree (#3081).
    const homeDir = resolveSandboxContainerHome();
    // `useradd -d` never creates the home dir, and the fresh container does
    // not have the host user's home path; without it the su'd user cannot
    // create $HOME/.local/... (the parent is root-owned), so the root setup
    // must create the selected home before the drop. The path comes from the
    // host, so it is single-quoted for the shell whatever it contains.
    const quotedHome = shQuote(homeDir);
    const setupUserCommands = [
      `groupadd -f -g ${gid} ${username}`,
      `id -u ${username} &>/dev/null || useradd -o -u ${uid} -g ${gid} -d ${quotedHome} -s /bin/bash ${username}`,
      `mkdir -p ${quotedHome} && chown ${uid}:${gid} ${quotedHome}`,
    ].join(' && ');

    // Current-user path (AC3, #3573): root tries to open and unlink the
    // capability file first, runs setup with fd 3 closed, then reopens fd 3
    // on a pipe and su forwards it through a clean env. Root without
    // CAP_DAC_OVERRIDE cannot read a file owned by the host uid (rootful
    // Docker), so when root cannot open it the file stays for the inner
    // entrypoint stanza, which runs as the user su drops to. On rootless
    // Podman the host uid is container root, so root opens it here and the
    // dropped user needs no access. No capability is added for either case.
    const capabilityMountDir =
      options.capabilityMountDir ?? CAPABILITY_CONTAINER_DIR;
    const scriptIdx = finalEntrypoint.length - 1;
    const escapedInnerScript = finalEntrypoint[scriptIdx].replace(
      /'/g,
      "'\\''",
    );
    finalEntrypoint[scriptIdx] = [
      ...CAPABILITY_VARIABLE_RESET,
      'unset LLXPRT_CAPABILITY_TOKEN LLXPRT_CAPABILITY_FD',
      buildCapabilityFileCapture(capabilityMountDir, 'opportunistic'),
      `{ ${setupUserCommands}; } 3<&-`,
      'if [ -n "${__llxprt_cap}" ]; then',
      `  ${CAPABILITY_FD_REOPEN}`,
      '  unset __llxprt_cap',
      '  export LLXPRT_CAPABILITY_FD=3',
      `  exec su -p ${username} -c '${escapedInnerScript}'`,
      'else',
      '  unset __llxprt_cap LLXPRT_CAPABILITY_FD',
      `  exec su -p ${username} -c '${escapedInnerScript}'`,
      'fi',
    ].join('\n');
    userFlag = `--user ${uid}:${gid}`;
    args.push('--env', `HOME=${homeDir}`);
  }

  return userFlag;
}

/** Spawns proxy container and waits for it to be ready. */
export async function startProxyContainer(
  config: SandboxConfig,
  proxyCommand: string,
  userFlag: string,
  image: string,
  workdir: string,
  lifecycle?: SandboxLaunchLifecycle,
): Promise<ProxyContainerHandle> {
  // The host probes this endpoint for readiness and the sandboxed child is
  // handed the same port on the sidecar's hostname, so the published mapping
  // has to follow the configured endpoint rather than a fixed number.
  const proxyUrl = resolveSandboxProxyUrl(process.env);
  const proxyPort = resolveSandboxProxyPort(proxyUrl);
  const proxyContainerArgs = [
    'run',
    '--rm',
    '--init',
    ...BASE_CONTAINER_HARDENING_FLAGS,
    ...userFlag.split(' ').filter((f) => f.length > 0),
    '--name',
    SANDBOX_PROXY_NAME,
    '--network',
    SANDBOX_PROXY_NAME,
    '-p',
    `${proxyPort}:${proxyPort}`,
    '-v',
    `${process.cwd()}:${workdir}`,
    '--workdir',
    workdir,
    image,
    'sh',
    '-lc',
    proxyCommand,
  ];
  const proxyProcess = spawn(config.command, proxyContainerArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const proxyContainerCommand = `${config.command} ${proxyContainerArgs.join(' ')}`;
  // #3469: the stop is idempotent and detaches its own process handlers, so
  // whichever path fires first (failed-launch release or process exit) owns
  // the removal and the other becomes a no-op.
  let proxyContainerStopped = false;
  const stopProxyContainer = () => {
    if (proxyContainerStopped) return;
    proxyContainerStopped = true;
    process.off('exit', stopProxyContainer);
    process.off('SIGINT', stopProxyContainer);
    process.off('SIGTERM', stopProxyContainer);
    debugLogger.log('stopping proxy container ...');
    execSync(`${config.command} rm -f ${SANDBOX_PROXY_NAME}`, {
      env: process.env,
    });
  };
  process.on('exit', stopProxyContainer);
  process.on('SIGINT', stopProxyContainer);
  process.on('SIGTERM', stopProxyContainer);
  // #3469: register ownership before the readiness wait; an internal
  // readiness failure already self-stops, and the registered release then
  // no-ops.
  lifecycle?.own(
    'proxy-sidecar',
    'proxy sidecar container',
    stopProxyContainer,
  );
  proxyProcess.stderr.on('data', (data) => {
    debugLogger.error(data.toString().trim());
  });
  debugLogger.log('waiting for proxy to start ...');
  const PROXY_READY_TIMEOUT_MS = 30000;
  try {
    await awaitSandboxProxyReady(proxyUrl, PROXY_READY_TIMEOUT_MS);
  } catch (err) {
    stopProxyContainer();
    throw new FatalSandboxError(
      `Proxy container failed to become ready within ${PROXY_READY_TIMEOUT_MS}ms: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  await execAsync(
    `${config.command} network connect ${SANDBOX_NETWORK_NAME} ${SANDBOX_PROXY_NAME}`,
  );
  return {
    process: proxyProcess,
    command: proxyContainerCommand,
    isStopRequested: () => proxyContainerStopped,
  };
}

/**
 * What the proxy sidecar's close handler observed, read by the launch path.
 */
export interface ProxyContainerWatch {
  /** Throws the fatal error for a sidecar that exited without being asked to. */
  throwIfFailed(): void;
  /**
   * Ends `sandboxProcess` when the sidecar fails, at once when it already
   * has. The launch path raises the failure itself after the child closes.
   */
  endOnFailure(sandboxProcess: ChildProcess): void;
}

const NO_PROXY_CONTAINER_FAILURE: ProxyContainerWatch = {
  throwIfFailed: () => {},
  endOnFailure: () => {},
};

/**
 * Records an unasked exit of the proxy sidecar. The launch attaches this as
 * soon as the sidecar is up, so an exit during source-checkout dependency
 * preparation (before any sandbox child exists) is still seen. A throw from
 * the close listener would end the host at once, before the release of the
 * resources the launch owns, so the failure is only recorded here and raised
 * by the launch path.
 */
export function watchProxyContainer(
  proxyContainer: ProxyContainerHandle | undefined,
): ProxyContainerWatch {
  if (proxyContainer === undefined) return NO_PROXY_CONTAINER_FAILURE;
  let failure: FatalSandboxError | undefined;
  let sandboxChild: ChildProcess | undefined;
  proxyContainer.process.on('close', (code, signal) => {
    // An intended stop ends the sidecar while the sandboxed child is still
    // handling the same signal. The host keeps waiting for that child and
    // exits with its status; only a sidecar that dies unasked is fatal.
    if (proxyContainer.isStopRequested()) return;
    failure = new FatalSandboxError(
      `Proxy container command '${proxyContainer.command}' exited with code ${code}, signal ${signal}`,
    );
    // The sandbox child is not detached, so there is no process group with its
    // id to signal; address the child itself.
    sandboxChild?.kill('SIGTERM');
  });
  return {
    throwIfFailed: () => {
      if (failure !== undefined) throw failure;
    },
    endOnFailure: (sandboxProcess) => {
      sandboxChild = sandboxProcess;
      if (failure !== undefined) sandboxProcess.kill('SIGTERM');
    },
  };
}

/** Wires all cleanup handlers into the sandbox process lifecycle. */
export function wireCleanupHandlers(
  sandboxProcess: ChildProcess,
  _cliConfig: Config | undefined,
  sshResult: SshAgentResult,
  portForwardingResult: PortForwardingResult | undefined,
  credentialProxyBridgeCleanup: CredentialProxyBridgeCleanup | undefined,
  setCredentialProxyBridgeCleanup: (c: (() => void) | undefined) => void,
): void {
  sandboxProcess.on('error', (err) => {
    debugLogger.error('Sandbox process error:', err);
  });

  if (sshResult.cleanup !== undefined) {
    const stopTunnel = sshResult.cleanup;
    process.on('exit', stopTunnel);
    process.on('SIGINT', stopTunnel);
    process.on('SIGTERM', stopTunnel);
    sandboxProcess.on('close', stopTunnel);
  }

  if (portForwardingResult?.cleanup !== undefined) {
    sandboxProcess.on('close', portForwardingResult.cleanup);
  }

  if (credentialProxyBridgeCleanup !== undefined) {
    // #3524: wireCleanupHandlers runs immediately after the sandbox process
    // has spawned, so this is where the no-handshake fallback countdown
    // starts — before the spawn the container cannot have mounted the
    // capability directory.
    credentialProxyBridgeCleanup.armCapabilityFileFallback?.();
    let bridgeCleanedUp = false;
    const runBridgeCleanup = (): void => {
      if (bridgeCleanedUp) return;
      // AC10: always set idempotency, detach listeners, and clear stored
      // cleanup in finally so no path can skip bookkeeping even when the
      // callback throws. The cleanup error re-throws after bookkeeping.
      try {
        credentialProxyBridgeCleanup();
      } finally {
        bridgeCleanedUp = true;
        process.off('exit', runBridgeCleanup);
        sandboxProcess.off('close', runBridgeCleanup);
        setCredentialProxyBridgeCleanup(undefined);
      }
    };
    // No SIGINT/SIGTERM registration: the signal forwarder keeps the host
    // alive until the child closes, and a child that handles the signal and
    // keeps running still needs the bridge. The close handler releases it.
    process.on('exit', runBridgeCleanup);
    sandboxProcess.on('close', runBridgeCleanup);
  }
}

/** Handles stdin pause/raw-mode before spawning, and restores after. */
export function handleStdinForSandbox(): {
  stdinWasPaused: boolean;
  stdinHadRawMode: boolean;
} {
  const stdinWasPaused = process.stdin.isPaused();
  const stdinHadRawMode =
    process.stdin.isTTY === true &&
    typeof process.stdin.isRaw === 'boolean' &&
    process.stdin.isRaw;
  if (process.stdin.isTTY) {
    try {
      process.stdin.setRawMode(false);
    } catch {
      /* ignore */
    }
    try {
      process.stdin.pause();
    } catch {
      /* ignore */
    }
  }
  return { stdinWasPaused, stdinHadRawMode };
}

/** Restores stdin state after sandbox exits. */
export function restoreStdinAfterSandbox(
  sandboxProcess: ChildProcess,
  stdinWasPaused: boolean,
  stdinHadRawMode: boolean,
  cliConfig?: Config,
): void {
  sandboxProcess.on('close', () => {
    if (process.stdin.isTTY === false) {
      return;
    }
    if (!stdinWasPaused) {
      try {
        process.stdin.resume();
      } catch {
        /* ignore */
      }
    }
    if (stdinHadRawMode) {
      try {
        process.stdin.setRawMode(true);
      } catch (err) {
        if (cliConfig?.getDebugMode() === true) {
          debugLogger.error('[sandbox] Failed to restore raw mode:', err);
        }
      }
    }
  });
}
