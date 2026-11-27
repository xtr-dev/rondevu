import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { CliError, completeLogin, createInviteLink, initProject, listProjects, startLogin, status, usage } from './core.js';
import { GUIDE } from './guide.js';

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

/**
 * Runs a tool and reports the outcome as text. Expected failures (not signed in,
 * no project set up) come back as an error result with a message that says what
 * to do next, so the agent can recover instead of seeing a protocol failure.
 */
async function respond(run: () => Promise<unknown>): Promise<ToolResult> {
  try {
    const result = await run();
    return { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }] };
  } catch (error) {
    const message = error instanceof CliError ? error.message : `Unexpected error: ${(error as Error).message}`;
    return { content: [{ type: 'text', text: message }], isError: true };
  }
}

const directory = z
  .string()
  .optional()
  .describe('Absolute path of the app directory. Defaults to the directory the MCP server was started in.');

/** Serves the Rondevu tools to an MCP client over stdin and stdout. */
export async function runMcpServer(version: string): Promise<void> {
  const server = new McpServer({ name: 'rondevu', version });

  server.registerTool(
    'docs',
    {
      title: 'Rondevu guide',
      description:
        'Read this first. Explains how to make an app reachable peer-to-peer with Rondevu: setup, the serve() and connect() API, sending data, errors and limits.',
    },
    () => respond(async () => GUIDE),
  );

  server.registerTool(
    'status',
    {
      title: 'Sign-in and project status',
      description: 'Reports whether the user is signed in to Rondevu, their organisations, and whether a directory has a project set up.',
      inputSchema: { directory },
    },
    ({ directory: dir }) => respond(() => status(dir)),
  );

  server.registerTool(
    'login_start',
    {
      title: 'Start sign-in',
      description:
        'Starts signing in to Rondevu. Returns a URL and a code. Show both to the user and ask them to open the URL and approve; then call login_complete. No password is involved.',
    },
    () => respond(() => startLogin()),
  );

  server.registerTool(
    'login_complete',
    {
      title: 'Finish sign-in',
      description:
        'Waits for the user to approve the sign-in started by login_start. Returns the signed-in email, or says the approval is still pending, in which case call it again.',
      inputSchema: {
        waitSeconds: z.number().int().min(0).max(120).optional().describe('How long to wait for the approval. Default 60.'),
      },
    },
    ({ waitSeconds }) =>
      respond(async () => {
        const result = await completeLogin({ waitSeconds: waitSeconds ?? 60 });
        return result ? { signedIn: true, email: result.email } : { signedIn: false, pending: true, hint: 'Not approved yet. Call login_complete again.' };
      }),
  );

  server.registerTool(
    'init_project',
    {
      title: 'Set up a project',
      description:
        'Sets a directory up to host apps: finds or creates a Rondevu project and writes its id and a new secret key under .rondevu/. The key goes to a git-ignored file and is not returned. Requires being signed in.',
      inputSchema: {
        directory,
        project: z.string().optional().describe('Project name. Defaults to the directory name. An existing project of that name is reused.'),
        organisation: z.string().optional().describe('Name or id of the organisation, when the user belongs to more than one.'),
        createOrganisation: z.string().optional().describe('Name of a new organisation to create and use. Only when the user has none or asked for a new one.'),
      },
    },
    ({ directory: dir, project, organisation, createOrganisation }) =>
      respond(() => initProject({ dir, project, org: organisation, createOrg: createOrganisation })),
  );

  server.registerTool(
    'list_projects',
    {
      title: 'List projects',
      description: 'Lists the Rondevu projects the signed-in user can see, with their organisations.',
    },
    () => respond(() => listProjects()),
  );

  server.registerTool(
    'create_invite_link',
    {
      title: 'Create an invite link',
      description:
        'Creates a link that lets someone connect to an app hosted from a directory set up with init_project. The host must be started with loadConfig() from that directory; it does not have to be running yet.',
      inputSchema: {
        directory,
        app: z.string().describe('App name, as passed to serve(). Lowercase letters, digits and hyphens.'),
        ttlSeconds: z.number().int().min(60).max(30 * 24 * 3600).optional().describe('How long the link stays valid. Default 24 hours.'),
        web: z.boolean().optional().describe('Set to true when the host serves a web app (it was started with the `http` option). The link then opens the app in a browser.'),
      },
    },
    ({ directory: dir, app, ttlSeconds, web }) => respond(() => createInviteLink({ dir, app, ttlSeconds, web })),
  );

  server.registerTool(
    'usage',
    {
      title: 'Relay usage',
      description: 'Shows how much of the monthly relay allowance has been used, for the organisation of the directory\'s project or for all of the user\'s organisations.',
      inputSchema: { directory },
    },
    ({ directory: dir }) => respond(() => usage(dir)),
  );

  await server.connect(new StdioServerTransport());
}
