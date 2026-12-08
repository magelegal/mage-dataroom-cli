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

If you are in more than one organization in Mage, the CLI lists them and asks which one to sign in to. Without a terminal to ask in, it prints the list and stops: run `mage login --org <id>` with the organization's id. Sign in to each organization you want: every `mage login` adds that organization and keeps the others, commands run in the one you signed in to last, and `mage query --orgs all` asks them all. Switch with `mage use --org <id or name>`, or pick a deal there in one step with `mage use <deal> --org <id or name>`. `mage logout` signs out of every organization; `mage logout --org <id or name>` signs out of one.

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
| `mage logout [--org <organization>]` | Sign out: revoke the CLI's keys where possible and clear this machine, or sign out of one organization |
| `mage rooms` | List the deals you can upload into |
| `mage use [deal] [--org <organization>]` | Switch which deal this machine uploads into, or which organization it works in |
| `mage upload <paths…> [--to <folder>]` | Upload files or whole folders, mirroring their structure |
| `mage ls [folder]` | List the data room's documents, grouped by folder |
| `mage requests` | Show the Request List by section: each request's number, title and status |
| `mage requests add <title> [--section <name>] [--description <text>]` | Add a request to the Request List |
| `mage requests respond <request> [files…] [--doc <document>…] [--text <text>] [--received] [--to <folder>]` | Respond to a request with new files, documents already in the data room, text, or any mix |
| `mage download [target] [dest]` | Download the data room, a folder, or one document, mirroring the folder structure |
| `mage mkdir <folder>` | Create an empty folder |
| `mage rm <target> [--folder] [--yes]` | Delete a document, or an empty folder with `--folder` |
| `mage query schema\|find\|count\|distinct\|aggregate\|read …` | Ask about your deals' documents, how they relate, folders, requests and parties, search their words and read their text. Reads only |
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

### Query

`mage query` reads what Mage knows about your deals with the same reads as MongoDB: `find`, `count`, `distinct` and `aggregate`. `read` returns a document's text. It only reads, and it shows only what you can see in Mage. The collections:

| Collection | One row per |
| --- | --- |
| `documents` | document: its type, title, parties, dates, signing status, index number and folder |
| `relationships` | relationship between two documents: `document_id`, the document it relates to (`parent_document_id`), and the `relationship`: amends, supplements, replaces or refers to |
| `folders` | data room folder |
| `requests` | item on the Request List |
| `parties` | party Mage identified in the deal |
| `deals` | deal in scope: its id, name and when it was created |

```bash
# What can I ask about? Each collection's fields, what they mean, how many rows have them
mage query schema

# Filters match exact values, so learn a field's values first
mage query distinct documents detected_document_type

# Every stock purchase agreement, newest first
mage query find documents '{"detected_document_type": "stock_purchase_agreement"}' --sort '{"agreement_date": -1}'

# Each convertible note and how many documents amend it, across every deal
mage query aggregate documents --deals all '[
  {"$match": {"detected_document_type": "convertible_note"}},
  {"$lookup": {"from": "relationships", "localField": "_id", "foreignField": "parent_document_id", "as": "amendments"}},
  {"$project": {"name": 1, "agreement_date": 1, "amendments": {"$size": "$amendments"}}}
]'

# The documents that use a phrase, best match first
mage query aggregate documents '[
  {"$search": {"phrase": {"query": "change of control", "path": "text"}}},
  {"$project": {"name": 1, "rank": 1}}
]'

# The text of two documents, block by block (page, block, type, content)
mage query read '{"document_id": {"$in": ["<id>", "<id>"]}}'

# Blocks 40 to 60 of one document
mage query read '{"document_id": "<id>", "block": {"$gte": 40, "$lte": 60}}'
```

- **Scope.** A query covers the deal chosen with `mage use`. `--deals all` covers every deal you can open in the organization, and `--deals <id>,<id>` names them. `--orgs all` asks every organization you are signed in to, each with its own key, and adds `organization` to each row. Every row carries `project_id`, its deal; join the `deals` collection to name it.
- **Joins.** `aggregate` joins collections with `$lookup`, `$graphLookup` (a whole chain of amendments) and `$unionWith`, and groups with `$group` and `$facet`. Join with `localField` and `foreignField`: a `$lookup` that matches with `let` and `$expr` reads the whole other collection for every row, and on a large room it runs past the time limit. A `$lookup` inside another `$lookup`'s pipeline is refused, so joins go one level deep; `$graphLookup` follows a chain. Expressions can compare, count and do arithmetic on numbers and dates; operators that build new text or lists, such as `$concat`, `$map` and `$reduce`, are refused. Writes, server JavaScript and regular expressions are refused too, and every refusal says what is allowed.
- **Search.** To find the documents that use given words, start an `aggregate` on `documents` with a `$search` stage, written as in Atlas Search. `mage query schema` lists the paths a search can name and the operators each takes; the path `text` is each document's words. The hits are `documents` rows, best first, each with its `rank` (1 is the best). Count them with a `$count` stage after `$search`.
- **Highlights.** Add `"highlight": {"path": "text"}` to the `$search` to get, on each hit, up to three passages that hold the words. It needs a key that can download, and each document it highlights lands on the deal's activity like opening it.
- **Pages.** `find`, `distinct`, `aggregate` and `read` return up to `--limit` rows (at most 500) from `--skip`. `--all-pages` keeps asking until every row is in.
- **Output.** A padded table, or the rows as JSON with `--json`. Pass `-` instead of the JSON to read it from stdin.
- **Text.** `read` needs a key that can download, and each document it reads lands on the deal's activity like opening it. Its filter names `document_id`, up to 20 documents at a time, and can narrow to a range of blocks or pages.

A query that runs too long asks you to narrow its `$match`. Too many queries at once and the CLI says when to try again.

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

Tools: `list_documents`, `upload_documents` (files or whole directories), `create_folder`, `download_document` (needs a key that can download), `list_requests`, `create_request`, `respond_to_request` (files, documents already in the data room, text, or a mix), and `query_schema` and `query` (the reads of `mage query`, `$search` and `read` included, a page at a time with `total`, `hasMore` and `skip`). Deletion is deliberately not exposed: an agent fills, organizes, and reads a data room; removing deal documents stays a human decision. An agent also can't upload from, or download into, a hidden folder (`~/.ssh`, a `.env` file) or the CLI's settings folder, and a folder it uploads goes without its hidden files; `mage upload` typed by a person is unchanged.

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
