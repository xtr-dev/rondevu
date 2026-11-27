#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import {
  CliError,
  completeLogin,
  createInviteLink,
  initProject,
  listProjects,
  logout,
  startLogin,
  status,
  usage,
} from './core.js';
import { GUIDE } from './guide.js';
import { runMcpServer } from './mcp.js';

const VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

const HELP = `rondevu ${VERSION}: make apps reachable peer-to-peer

Usage: rondevu <command> [options]

  login                 Sign in. Prints a URL to open in a browser, then waits for approval.
    --start             Only print the URL and code (as JSON with --json) and return.
    --wait              Only wait for a sign-in started with --start.
    --server <url>      Sign in to a self-hosted or local server instead of the hosted service.
  logout                Sign out and revoke this machine's token.
  whoami                Show who is signed in and the project set up in this directory.
  init                  Set this directory up to host apps: project, secret key, config files.
    --project <name>    Project name (default: the directory name).
    --org <name|id>     Organisation to use, when you belong to several.
    --create-org <name> Create a new organisation and use it.
  projects              List the projects you can see.
  link --app <name>     Create an invite link for an app hosted from this directory.
    --ttl <seconds>     How long the link stays valid (default: 24 hours).
    --web               The app serves a web app (started with the http option): the link opens it in a browser.
  usage                 Show relay usage against the monthly allowance.
  docs                  Print the guide to using Rondevu from an app. Agents: read this first.
  mcp                   Run as an MCP server on stdin/stdout, offering the same actions as tools.

Options for every command:
  --dir <path>          Act on this directory instead of the current one.
  --json                Print machine-readable JSON.
  --help, --version
`;

function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      start: { type: 'boolean' },
      wait: { type: 'boolean' },
      server: { type: 'string' },
      project: { type: 'string' },
      org: { type: 'string' },
      'create-org': { type: 'string' },
      app: { type: 'string' },
      ttl: { type: 'string' },
      web: { type: 'boolean' },
      dir: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  const command = positionals[0];
  /** Prints the result: as JSON when asked, otherwise the given human-readable text. */
  const output = (data: unknown, text: string) => console.log(values.json ? JSON.stringify(data, null, 2) : text);

  if (values.version) return console.log(VERSION);
  if (values.help || !command || command === 'help') return console.log(HELP);

  switch (command) {
    case 'login': {
      if (!values.wait) {
        const prompt = await startLogin({ server: values.server });
        output(prompt, `Open this page to approve the sign-in:\n\n  ${prompt.url}\n\nCheck that it shows the code ${prompt.code}.`);
        if (values.start) return;
        console.error('\nWaiting for approval…');
      }
      // The sign-in expires after ten minutes; waiting any longer would only delay the error.
      const result = await completeLogin({ waitSeconds: 600 });
      if (!result) throw new CliError('The sign-in was not approved in time. Run `rondevu login` again.');
      return output({ signedIn: true, email: result.email }, `Signed in as ${result.email}.`);
    }
    case 'logout':
      await logout();
      return output({ signedIn: false }, 'Signed out.');
    case 'whoami': {
      const state = await status(values.dir);
      const lines = [
        state.signedIn ? `Signed in as ${state.email} on ${state.server}` : `Not signed in (${state.server}). Run \`rondevu login\`.`,
        ...(state.organisations ?? []).map((org) => `  ${org.name} (${org.role})`),
        state.project
          ? `Project in this directory: ${state.project.id}${state.project.hasKey ? '' : ' (no secret key; run `rondevu init`)'}`
          : 'No project in this directory. Run `rondevu init`.',
      ];
      return output(state, lines.join('\n'));
    }
    case 'init': {
      const result = await initProject({
        dir: values.dir,
        project: values.project,
        org: values.org,
        createOrg: values['create-org'],
      });
      return output(
        result,
        `${result.reused ? 'Using existing' : 'Created'} project "${result.projectName}" (${result.project}) in ${result.organisation}.\n` +
          `Wrote ${result.files.join(', ')}.\n\nNext: \`rondevu docs\` shows how to host an app with this project.`,
      );
    }
    case 'projects': {
      const projects = await listProjects();
      return output(
        projects,
        projects.length === 0
          ? 'No projects yet. Run `rondevu init` in an app directory.'
          : projects.map((project) => `${project.id}  ${project.name}  (${project.organisation})`).join('\n'),
      );
    }
    case 'link': {
      if (!values.app) throw new CliError('Pass the app name: `rondevu link --app <name>`.');
      const ttlSeconds = values.ttl === undefined ? undefined : Number(values.ttl);
      if (ttlSeconds !== undefined && !Number.isInteger(ttlSeconds)) throw new CliError('--ttl must be a whole number of seconds.');
      const result = await createInviteLink({ dir: values.dir, app: values.app, ttlSeconds, web: values.web });
      return output(result, result.link);
    }
    case 'usage': {
      const rows = await usage(values.dir);
      return output(
        rows,
        rows
          .map(
            (row) =>
              `${row.organisation}: ${formatBytes(row.relayUsedBytes)} of ${formatBytes(row.relayLimitBytes)} relayed in ${row.period} (${row.plan} plan)` +
              (row.relayExceeded ? '. Allowance used up: only direct connections work until next month.' : ''),
          )
          .join('\n'),
      );
    }
    case 'docs':
      return console.log(GUIDE);
    case 'mcp':
      return runMcpServer(VERSION);
    default:
      throw new CliError(`Unknown command "${command}". Run \`rondevu --help\`.`);
  }
}

main().catch((error: Error) => {
  // Expected failures get a plain message; anything else keeps its stack trace for a bug report.
  console.error(error instanceof CliError || (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS') ? `rondevu: ${error.message}` : error);
  process.exitCode = 1;
});
