/**
 * Commander adapter for the `dsh` command line.
 *
 * The launcher parses only what it owns — which profile to boot, which extra
 * patch overlays to apply, and the config dumps — and hands **everything after
 * its own flags** to the booted tree verbatim, where injected app plugins parse
 * their own flag families and print their own `--help` (see
 * `@deepseek-ai/dsh-cmdline`). Launcher flags therefore come first: the first
 * token this parser does not recognize starts the inner arguments, so
 * `dsh --profile tui --resume abc` boots the tui profile with `--resume abc`,
 * and `dsh --profile web -h` prints the web app's help, not this one's.
 *
 * `dsh <name>` abbreviates `dsh --profile <name>`; `plugin` manages a profile's
 * plugin dependencies by forwarding to pnpm.
 * @module @deepseek-ai/dsh/args
 */

import { Command, CommanderError, InvalidArgumentError } from 'commander'
import type { AccountCommand } from './account-cli.ts'

/** Boot a named profile and hand it the invocation's inner arguments. */
interface ProfileInvocation {
  mode: 'profile'
  profile: string
  /** Shipped template that replaces the named profile. */
  fromDefaultProfile?: string | undefined
  /** Extra patch-list overlays applied after the profile's own layer, in argv order. */
  patches: string[]
  /** Everything after the launcher's own flags, verbatim, for injected app plugins. */
  args: string[]
}

/** Print a composed profile tree and exit without booting. */
interface DumpConfigInvocation {
  mode: 'dump-config'
  profile: string
  /** Shipped template that replaces the named profile. */
  fromDefaultProfile?: string | undefined
  /** Omit the profile's user layer and --patch overlays; print bundle layers only. */
  defaultOnly: boolean
  patches: string[]
}

/** Print declared plugin schemas without mounting the profile. */
interface DumpConfigSchemaInvocation {
  mode: 'dump-config-schema'
  profile: string
  /** Shipped template that replaces the named profile. */
  fromDefaultProfile?: string | undefined
  patches: string[]
}

/** Manage a profile's plugins: forward `args` to pnpm inside the profile directory. */
interface PluginInvocation {
  mode: 'plugin'
  profile: string
  /** Raw pnpm arguments, verbatim. */
  args: string[]
}

/** The resolved `dsh` invocation. Help, version, and errors exit inside {@link parseDshArgs}. */
export type DshInvocation =
  | { mode: 'account'; command: AccountCommand }
  | { mode: 'status'; json: boolean }
  | { mode: 'doctor'; json: boolean }
  | { mode: 'init' }
  | { mode: 'gateway'; port: number; proxyPort?: number; proxyHost?: string; login: boolean }
  | ProfileInvocation
  | DumpConfigInvocation
  | DumpConfigSchemaInvocation
  | PluginInvocation

/** Launcher flags for profile boot and configuration dumps. */
interface BootOptions {
  patch?: string[]
  dumpConfig?: boolean
  dumpDefaultConfig?: boolean
  dumpConfigSchema?: boolean
  fromDefaultProfile?: string
}

/**
 * Repeatable single-value collector: `--patch a.yml --patch b.yml`. Never
 * variadic — a variadic `--patch` would swallow the inner arguments.
 */
const collect = (value: string, previous: string[] = []): string[] => [...previous, value]

function selectProfile(value: string, previous?: string): string {
  if (previous !== undefined) throw new InvalidArgumentError('select a profile only once')
  return value
}

function rejectElectronProfile(program: Command, profile: string): void {
  if (profile.toLowerCase() === 'desktop') {
    program.error('error: profile "desktop" is managed exclusively by the Electron application')
  }
}

/** The launcher's own help text; each app prints its own. */
const HELP_EXAMPLES = `
Examples:
  ds-dot init                               interactive setup wizard (provider, admin password, remote guide)
  ds-dot status [--json]                    show Gateway runtime, accounts, and model status
  ds-dot doctor [--json]                    run environment and configuration diagnostics
  ds-dot gateway [--port 0] [--proxy 3091]  serve the local and optional remote/proxy Gateway
  ds-dot account list [--json]              list all provisioned accounts
  ds-dot account create <user> [--name ...] create a new member account locally
  ds-dot account passwd [user]              set or change an account password (default: admin)
  ds-dot account disable|enable <user>      disable or re-enable a member account
  ds-dot account sessions [user] [--revoke <id|all>]
                                            list or revoke active device sessions
  ds-dot timers --help                      manage one-shot account timers
  ds-dot inbox --help                       manage the current account event inbox
  ds-dot gateway login                      issue a single-use local login credential
  dsh web                                   boot the web profile (same as: dsh --profile web)
  dsh headless "run the tests"              answer one task, print the result, and exit
`

/**
 * Resolve a boot or dump invocation from the launcher flags and the leftover
 * inner arguments.
 * @param program - the command whose options were parsed.
 * @param profile - the profile these flags boot.
 * @param options - the launcher flags commander collected.
 * @param args - the leftover arguments, in argv order.
 * @returns the resolved invocation.
 */
function resolveBoot(program: Command, profile: string, options: BootOptions, args: string[]): DshInvocation {
  const patches = options.patch ?? []
  if (patches.includes('')) program.error('error: --patch needs a path')
  if (options.fromDefaultProfile === '') program.error('error: --from-default-profile needs a name')
  const dumps = [options.dumpConfig, options.dumpDefaultConfig, options.dumpConfigSchema].filter(Boolean)
  if (dumps.length === 0) {
    return { mode: 'profile', profile, fromDefaultProfile: options.fromDefaultProfile, patches, args }
  }
  if (dumps.length > 1) {
    program.error('error: --dump-config, --dump-default-config, and --dump-config-schema are mutually exclusive')
  }
  // The dump is boot-free: it never runs app command-line providers, so it
  // cannot show what those flags would decide, and printing a tree that differs
  // from the same invocation's boot would mislead.
  if (args.length > 0) {
    program.error(`error: config dumps take no app arguments, got ${args.map(argument => JSON.stringify(argument)).join(' ')}`)
  }
  if (options.dumpConfigSchema === true) {
    return { mode: 'dump-config-schema', profile, fromDefaultProfile: options.fromDefaultProfile, patches }
  }
  const defaultOnly = options.dumpDefaultConfig === true
  if (defaultOnly && patches.length > 0) {
    program.error('error: --dump-default-config prints the bundle layers and takes no --patch')
  }
  return { mode: 'dump-config', profile, fromDefaultProfile: options.fromDefaultProfile, defaultOnly, patches }
}

/**
 * Resolve argv into one invocation, or print and exit for help, version, or an
 * error.
 * @param argv - arguments after the Node binary and script.
 * @param version - version string printed by `--version`.
 * @param manageDesktopProfile - permit Desktop's installed carrier to manage its reserved profile's plugins.
 * @returns the resolved invocation.
 */
export function parseDshArgs(argv: readonly string[], version: string, manageDesktopProfile = false): DshInvocation {
  const first = argv[0]
  let resolved: DshInvocation | undefined
  // Annotated, not inferred: the actions below call back into `program`, and an
  // inferred type would be circular through its own chain.
  const program: Command = new Command()
  program
    .name('dsh')
    .version(version, '-V, --version', 'output the version number')
    .usage('[--profile] <name> [options] [app-args...]\n       dsh plugin --profile <name> <pnpm-args...>')
    .description('dsh: boot a DeepSeek Harness profile — an ordered stack of plugin-bundle patch layers under your own overrides.')
    .addHelpText('after', HELP_EXAMPLES)
    .exitOverride()
    // The launcher's flags come first and end at the first token it does not
    // know; everything from there on belongs to the booted app, including
    // its -h. `dsh -h` with no profile still prints this help, below.
    .helpOption(false)
    .helpCommand(false)
    .allowUnknownOption()
    .passThroughOptions()
    .enablePositionalOptions()
    .argument('[args...]', 'arguments for the booted profile\'s app (see: dsh --profile <name> --help)')
    .option('--profile <name>', 'the profile under $DSH_HOME/profiles to boot', selectProfile)
    .option('--from-default-profile <name>', 'replace a custom profile with a fresh copy of a shipped profile template')
    .option('--patch <path>', 'extra patch-list overlay applied after the profile layer (repeatable)', collect)
    .option('--dump-config', 'print the composed profile tree and exit')
    .option('--dump-config-schema', 'print JSON Schema for profile entries and patches without mounting')
    .option('--dump-default-config', 'print the profile tree without its user layer or --patch overlays and exit')
    .action((args: string[], options: BootOptions & { profile?: string }) => {
      // With the app owning -h, the launcher's own help is what a bare
      // `dsh -h` (no profile to hand it to) must print.
      if (options.profile === undefined) {
        if (args.some(argument => argument === '-h' || argument === '--help')) program.help()
        program.error('error: --profile <name> is required')
      }
      const profile = options.profile
      if (profile === '') program.error('error: --profile needs a name')
      rejectElectronProfile(program, profile)
      resolved = resolveBoot(program, profile, options, args)
    })

  if (first === 'account') {
    const account = program.command('account').description('manage local and remote accounts')
      .helpOption('-h, --help', 'show this help')
    account.command('list').description('list all provisioned accounts')
      .option('--json', 'output JSON', false)
      .allowExcessArguments(false)
      .action(({ json }: { json: boolean }) => { resolved = { mode: 'account', command: { action: 'list', json } } })
    account.command('create').description('create a new member account')
      .argument('<username>', 'unique username')
      .option('--name <displayName>', 'display name')
      .option('--json', 'output JSON', false)
      .allowExcessArguments(false)
      .action((username: string, opts: { name?: string; json: boolean }) => {
        resolved = { mode: 'account', command: { action: 'create', username, displayName: opts.name, json: opts.json } }
      })
    account.command('passwd').description('set or update an account password (default: admin)')
      .argument('[username]', 'target username (default: admin)')
      .allowExcessArguments(false)
      .action((username?: string) => { resolved = { mode: 'account', command: { action: 'passwd', username } } })
    account.command('set-password').description('set the default account password locally')
      .allowExcessArguments(false)
      .action(() => { resolved = { mode: 'account', command: { action: 'passwd' } } })
    account.command('disable').description('disable a member account and revoke its sessions')
      .argument('<username>', 'target username')
      .allowExcessArguments(false)
      .action((username: string) => { resolved = { mode: 'account', command: { action: 'disable', username } } })
    account.command('enable').description('re-enable a disabled account')
      .argument('<username>', 'target username')
      .allowExcessArguments(false)
      .action((username: string) => { resolved = { mode: 'account', command: { action: 'enable', username } } })
    account.command('sessions').description('list or revoke active device sessions')
      .argument('[username]', 'target username (default: admin)')
      .option('--revoke <deviceIdOrAll>', 'revoke a device ID or "all"')
      .option('--json', 'output JSON', false)
      .allowExcessArguments(false)
      .action((username: string | undefined, opts: { revoke?: string; json: boolean }) => {
        resolved = { mode: 'account', command: { action: 'sessions', username, revoke: opts.revoke, json: opts.json } }
      })
  }

  if (first === 'status') {
    program.command('status').description('show Gateway runtime, accounts, and model status')
      .helpOption('-h, --help', 'show this help')
      .option('--json', 'output JSON', false)
      .allowExcessArguments(false)
      .action(({ json }: { json: boolean }) => { resolved = { mode: 'status', json } })
  }

  if (first === 'doctor') {
    program.command('doctor').description('run environment and configuration diagnostics')
      .helpOption('-h, --help', 'show this help')
      .option('--json', 'output JSON', false)
      .allowExcessArguments(false)
      .action(({ json }: { json: boolean }) => { resolved = { mode: 'doctor', json } })
  }

  if (first === 'init') {
    program.command('init').description('interactive setup wizard')
      .helpOption('-h, --help', 'show this help')
      .allowExcessArguments(false)
      .action(() => { resolved = { mode: 'init' } })
  }

  if (first === 'gateway') {
    const gateway = program.command('gateway').description('serve the ds-dot loopback Gateway')
      .helpOption('-h, --help', 'show this help')
      .option('--port <port>', 'listen port (0 selects an available port)', '0')
      .option('--proxy [port]', 'enable the remote/proxy listener (default 3091)')
      .option('--proxy-host <host>', 'bind host for the proxy listener (default 127.0.0.1)')
      .action(({ port, proxy, proxyHost }: { port: string; proxy?: true | string; proxyHost?: string }) => {
        if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) gateway.error('invalid Gateway port')
        const proxyPort = proxy === true ? '3091' : proxy
        if (proxyPort !== undefined && (!/^\d{1,5}$/.test(proxyPort) || Number(proxyPort) > 65535)) gateway.error('invalid proxy port')
        if (proxyHost !== undefined) {
          if (proxyPort === undefined) gateway.error('--proxy-host requires --proxy')
          if (!/^[^\s/\\\x00-\x1f\x7f]{1,255}$/.test(proxyHost)) gateway.error('invalid proxy host')
        }
        resolved = { mode: 'gateway', port: Number(port), login: false }
        if (proxyPort !== undefined) {
          resolved.proxyPort = Number(proxyPort)
          if (proxyHost !== undefined) resolved.proxyHost = proxyHost
        }
      })
    gateway.command('login').description('print a one-time credential valid for 60 seconds')
      .action(() => { resolved = { mode: 'gateway', port: 0, login: true } })
  }

  if (first === 'plugin') {
    const plugin = program.command('plugin').description('manage a profile\'s plugins by forwarding the remaining arguments to pnpm in the profile directory')
    plugin
      // Commander copies the launcher's disabled help option into subcommands. The
      // forwarder restores its own help and stops reading options at forwarded pnpm input.
      .helpOption('-h, --help', 'show this help')
      .passThroughOptions()
      .requiredOption('--profile <name>', 'the profile whose plugins to manage (initialized on first use)', selectProfile)
      .allowUnknownOption()
      .argument('[args...]', 'pnpm arguments, forwarded verbatim (add <pkg>, remove <pkg>, why <pkg>, ...)')
      .action((args: string[], options: { profile: string }) => {
        if (options.profile === '') program.error('error: --profile needs a name')
        if (!manageDesktopProfile) rejectElectronProfile(plugin, options.profile)
        if (args.length === 0) program.error('error: plugin needs pnpm arguments to forward (e.g. add <package>)')
        resolved = { mode: 'plugin', profile: options.profile.toLowerCase() === 'desktop' ? 'desktop' : options.profile, args }
      })
  }

  try {
    const topLevelCommands = new Set(['plugin', 'gateway', 'account', 'status', 'doctor', 'init'])
    const expanded = first !== undefined && !first.startsWith('-') && !topLevelCommands.has(first)
      ? ['--profile', ...argv]
      : argv
    program.parse(expanded, { from: 'user' })
  } catch (error) {
    return process.exit(error instanceof CommanderError ? error.exitCode : 1)
  }
  /* v8 ignore next -- an action resolves or Commander throws */
  if (resolved === undefined) throw new Error('dsh: no invocation resolved')
  return resolved
}
