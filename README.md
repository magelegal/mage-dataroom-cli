# Mage CLI

Upload and organize a Mage ([magelegal.com](https://magelegal.com)) data room from your terminal, or from an AI agent.

Built for the people running diligence who want to fill a data room fast, and for the agents they hand the job to. Point it at a folder; it mirrors the structure into your deal's data room.

```bash
npx @magelegal/cli upload ./diligence --to "Corporate"
```

## Install

Run it on demand with `npx` (no install):

```bash
npx @magelegal/cli <command>
```

Or install the `mage` binary globally:

```bash
npm install -g @magelegal/cli
mage --help
```

Requires Node.js 20 or newer.

## Authentication

Sign in with your Mage account, no key to copy:

```bash
mage login
```

Your browser opens, you check that it shows the code in your terminal, and you press Allow. The CLI then **makes its own API key**, named `CLI — <hostname>` and listed under **Settings, API keys** like any other key, and asks which deal to use (or uses your only one). That key is what every command runs on from then on, so the login works until you revoke it (`mage logout`, or Revoke in Settings, API keys).

Over SSH (or with `--no-browser`) the CLI prints the approval URL instead of opening a browser. Visit it from any device, your phone included.

If you are in more than one firm in Mage, the CLI lists them and asks which one this computer is for. Without a terminal to ask in, it prints the list and stops: run `mage login --org <id>` with the firm's id.

Everything is stored at `~/.config/mage/config.json`, readable only by you (`0600`).

Signed in with version 0.7 or earlier? That login no longer works: run `mage login` once to sign in again.

### Using an existing key

Made a key under **Settings, API keys**? Store it directly:

```bash
mage login sk_…             # or: mage login --with-key  (hidden prompt, stays out of shell history)
```

### Headless / agent use

Set `MAGE_API_KEY` and `MAGE_ROOM_ID` and skip `login` entirely. This is the path for AI agents and CI:

```bash
export MAGE_API_KEY="sk_…"
export MAGE_ROOM_ID="<deal id from mage rooms>"
mage upload ./data-room
```

| Variable | Purpose |
| --- | --- |
| `MAGE_API_KEY` | API key (overrides any stored login) |
| `MAGE_ROOM_ID` | The deal to work in (overrides the one chosen with `mage use`) |
| `MAGE_API_URL` | Override the API base URL (default `https://api.magelegal.com`) |
| `MAGE_OAUTH_CLIENT_ID` | Override the OAuth client id (rare: it is discovered from the API) |

## Commands

| Command | Description |
| --- | --- |
| `mage login [key] [--room <deal>] [--no-browser] [--org <id>]` | Sign in via your browser (or store an API key) and choose a deal |
| `mage logout` | Sign out: revoke the CLI's key where possible and clear this machine |
| `mage rooms` | List the deals you can upload into |
| `mage use <deal>` | Switch which deal this machine uploads into |
| `mage upload <paths…> [--to <folder>]` | Upload files or whole folders, mirroring their structure |
| `mage ls [folder]` | List the data room's documents, grouped by folder |
| `mage requests` | Show the Request List by section: each request's number, title and status |
| `mage requests add <title> [--section <name>] [--description <text>]` | Add a request to the Request List |
| `mage requests respond <request> [files…] [--doc <document>…] [--text <text>] [--received] [--to <folder>]` | Respond to a request with new files, documents already in the data room, text, or any mix |
| `mage download [target] [dest]` | Download the data room, a folder, or one document, mirroring the folder structure |
| `mage mkdir <folder>` | Create an empty folder |
| `mage rm <target> [--folder] [--yes]` | Delete a document, or an empty folder with `--folder` |
| `mage version` | Print the CLI version |

Global flags: `--json` (machine-readable output on stdout) and `--api-url <url>`.

Every command above belongs to the **data room** (`mage --help` groups them under "Data room").

### Upload

A file lands in the folder you choose with `--to`; a directory mirrors its contents beneath it.

```bash
# One file into a folder (the folder is created if needed)
mage upload term-sheet.pdf --to "Financing"

# A whole tree: ./diligence/Corporate/charter.pdf  →  Corporate/charter.pdf
mage upload ./diligence

# The same tree, nested under a top-level folder
mage upload ./diligence --to "01-Diligence"
```

Uploads run in parallel. Every file in the walked tree is uploaded, including hidden files. Files begin processing on arrival; `mage ls` shows their status. A ZIP file of 256 MB or more is refused: unzip it and upload the folder, or upload it in Mage.

### List

```bash
mage ls                 # the whole data room, grouped by folder
mage ls "Corporate"     # one folder and its subfolders
mage ls --json          # raw document array for scripting
```

### Request List

The Request List names each document the deal team asks the company for. Each request has a number (such as `2.3`), a title, a section, and a status: Requested, In progress, Received, or Not applicable.

```bash
mage requests                                            # the whole list, by section
mage requests --json                                     # the requests as an array, for scripting
mage requests add "Board Minutes" --section "Corporate Matters"
mage requests respond 2.3 ./minutes --to "Corporate"     # upload files and link them
mage requests respond 2.3 --doc "Corporate/charter.pdf"  # link a document already in the data room
mage requests respond 2.4 --text "The company has no debt." --received
```

Name a request by its number or id. Name a document by its id, name, or folder/name, as `rm` and `download` do.

`requests add` files the new request under the section you name, as `mage requests` shows it, and Mage numbers it there. A section name the list doesn't have starts a new section.

`requests respond` responds to a request with text, files, or both. The CLI uploads and links the files, which marks the request Received. Each `--doc` links a document already in the data room, which also marks the request Received. Text replaces the earlier written response without changing the status. Add `--received` when the text answers the request.

Adding and responding need a key that can upload and organize; keys made by `mage login` can.

### Download

```bash
mage download                        # the whole data room → ./<deal-name>/
mage download . ./backup             # the whole data room → ./backup/
mage download "Corporate" ./corp     # one folder (recursive) → ./corp/
mage download "Corporate/charter.pdf"  # a single document, by folder/name (or by id)
mage download --json                 # machine-readable results for scripting
```

Folder structure is mirrored locally, files download five at a time, and every
file lands on the deal's activity. Downloading needs a key that can download;
keys made by `mage login` can.

### Delete

```bash
mage rm "Corporate/charter.pdf"     # a document, by folder/name (or by id)
mage rm "Drafts" --folder           # an empty folder
mage rm "old.pdf" --yes             # skip the confirmation prompt
```

`rm` asks for confirmation interactively. In a non-interactive shell (an agent or CI), pass `--yes` to proceed.

## Using it with an AI agent

Getting every document into a data room is the slowest part of running diligence. Hand your agent a key and a deal, and it does the gathering: it pulls the documents from wherever they live (your accounting system, your drive, your inbox) and uploads each one into the right folder.

```bash
export MAGE_API_KEY="sk_…"
export MAGE_ROOM_ID="<deal id>"
```

The same key drives the whole data room: `mage ls --json` to read the current state, `mage requests --json` to see which requests are still Requested, `mage mkdir` to lay out structure, `mage upload ./exports --to "Corporate"` to mirror local files in, and `mage requests respond 2.3 --doc "Corporate/minutes.pdf"` to respond to a request with a document already there. Every command speaks `--json`, so an agent can read structured results and decide what to do next.

### As an MCP server

`mage mcp` runs the same surface as a [Model Context Protocol](https://modelcontextprotocol.io) server over stdio, so MCP clients (Claude, Cursor, agent frameworks) can operate the data room natively instead of shelling out:

```json
{
  "mcpServers": {
    "mage-dataroom": {
      "command": "npx",
      "args": ["-y", "@magelegal/cli", "mcp"],
      "env": { "MAGE_API_KEY": "sk_…", "MAGE_ROOM_ID": "<deal id>" }
    }
  }
}
```

Tools: `list_documents`, `upload_documents` (files or whole directories), `create_folder`, `download_document` (needs a key that can download), `list_requests`, `create_request`, and `respond_to_request` (files, documents already in the data room, text, or a mix). Deletion is deliberately not exposed: an agent fills, organizes, and reads a data room; removing deal documents stays a human decision. An agent also can't upload from, or download into, a hidden folder (`~/.ssh`, a `.env` file) or the CLI's settings folder, and a folder it uploads goes without its hidden files; `mage upload` typed by a person is unchanged.

## What a key can and cannot do

A key acts as the person who made it, **on their deals only**: it reaches exactly the deals that person can open, checked on every request, so taking someone off a deal takes their keys off it too. Every key can view; when it is made, it can also be allowed to download and to upload and organize (make folders, delete documents, add requests to the Request List and respond to them). Keys made by `mage login` can do all three. A key can't change deal settings, people or sharing, and can't make another key. Revoking a key under **Settings, API keys** stops it at once.

## Development

```bash
bun install
bun test          # unit tests
bun run typecheck
bun run build     # bundles to dist/index.js
```

The CLI is a thin client over the Mage API; all document processing happens server-side.

## License

MIT
