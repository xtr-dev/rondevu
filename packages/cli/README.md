# @xtr-dev/rondevu-cli

The Rondevu command line, and the same actions as an MCP server for coding agents. It signs you in,
sets a directory up to host apps, and makes invite links. The apps themselves use
[`@xtr-dev/rondevu-client`](https://www.npmjs.com/package/@xtr-dev/rondevu-client).

```bash
npx @xtr-dev/rondevu-cli login     # opens nothing itself: prints a URL to approve in your browser
npx @xtr-dev/rondevu-cli init      # in your app's directory
npx @xtr-dev/rondevu-cli docs      # how to host and connect from code
```

## Commands

| Command | |
| --- | --- |
| `rondevu login` | Sign in. Prints a URL and a code; approve on the website and the command finishes. `--start` prints them and returns, `--wait` finishes a sign-in started that way. |
| `rondevu logout` | Sign out and revoke this machine's token. |
| `rondevu whoami` | Who is signed in, and the project set up in this directory. |
| `rondevu init` | Find or create a project named after the directory, create a secret key for this machine, and write `.rondevu/`. `--project`, `--org`, `--create-org` override the defaults. |
| `rondevu projects` | List the projects you can see. |
| `rondevu link --app <name>` | Create an invite link for an app hosted from this directory. `--ttl <seconds>` sets its lifetime. `--web` makes a link that opens in a browser, for a host that serves a web app. |
| `rondevu usage` | Relay usage against the monthly allowance. |
| `rondevu docs` | The guide to using Rondevu from an app. |
| `rondevu mcp` | Run as an MCP server on stdin and stdout. |

Every command takes `--dir <path>` to act on another directory and `--json` for machine-readable output.

## What `init` writes

| File | Contents | Commit it? |
| --- | --- | --- |
| `.rondevu/project.json` | Project and organisation id. | Yes |
| `.rondevu/credentials.json` | The project's secret key for this machine. | No |
| `.rondevu/identity.json` | The host's identity, created the first time the app runs. | No |
| `.rondevu/.gitignore` | Keeps the two files above out of git. | Yes |

An app picks these up with `loadConfig()` from `@xtr-dev/rondevu-client/node`. The secret key is written
to disk and never printed, so it stays out of terminal scrollback and out of an agent's context.

## For coding agents (MCP)

Add the server to an MCP client, for example in Claude Code:

```bash
claude mcp add rondevu -- npx -y @xtr-dev/rondevu-cli mcp
```

Tools: `docs`, `status`, `login_start`, `login_complete`, `init_project`, `list_projects`,
`create_invite_link`, `usage`. An agent should call `docs` first. Signing in takes two calls because a
person has to approve it: `login_start` returns a URL and a code to show them, and `login_complete`
waits for the approval.

## Where the sign-in is stored

In `~/.config/rondevu/auth.json` (`%APPDATA%\rondevu` on Windows), readable by you only. A sign-in lasts
90 days and can be ended from any machine on the website's account page.

| Environment variable | |
| --- | --- |
| `RONDEVU_SERVER` | Use a local or self-hosted server instead of the hosted service. |
| `RONDEVU_TOKEN` | A CLI token to use instead of the stored sign-in, for CI. |
| `RONDEVU_CONFIG_DIR` | Where to keep `auth.json`. |
