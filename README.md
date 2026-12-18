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

If you are in more than one organization in Mage, the CLI lists them and asks which one to sign in to. Without a terminal to ask in, it prints the list and stops: run `mage login --org <id>` with the organization's id. Sign in to each organization you want: every `mage login` adds that organization and keeps the others, and commands run in the one you signed in to last. Switch with `mage use --org <id or name>`, or pick a deal there in one step with `mage use <deal> --org <id or name>`. `mage logout` signs out of every organization; `mage logout --org <id or name>` signs out of one.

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
| `mage people` | List the people in the room, and who can own a request |
| `mage requests` | Show the Request List by section: each request's number, title, priority and status |
| `mage requests add <title> [--section <name>] [--description <text>] [--priority <priority>]` | Add a request to the Request List |
| `mage requests edit <request> [--title <title>] [--description <text>] [--section <name>] [--priority <priority>] [--status <status>] [--text <text>] [--due <date>] [--requested-on <date>] [--received-on <date>] [--owner <person>]` | Change a request on the Request List. Only what you name changes |
| `mage requests respond <request> [files…] [--doc <document>…] [--text <text>] [--received] [--to <folder>]` | Respond to a request with new files, documents already in the data room, text, or any mix |
| `mage requests rm <request…> [-f]` | Delete requests for good. Documents linked to them stay in the room; `-f` doesn't ask first |
| `mage download [target] [dest] [--link]` | Download the data room, a folder, or one document, mirroring the folder structure. `--link` prints a short-lived link to one document instead |
| `mage mkdir <folder>` | Create an empty folder |
| `mage rm <target…> [-r] [-f]` | Delete documents. `-r` deletes folders too, with everything in them; `-f` doesn't ask first |
| `mage undo <deletion-id>` | Put back what `mage rm` deleted, for a short time after the delete |
| `mage query "<sql>"` | Ask your rooms one SQL question: their documents, how they relate, folders, requests and parties, and the documents' words. Reads only |
| `mage sources search\|browse\|connect <provider> …` | Find folders and files in your connected SharePoint, OneDrive, Google Drive, Dropbox or Box, or get the link that connects one |
| `mage import folders\|files <provider> <ids…> [--to <folder>] [--path <path>] [--name <name>]` | Copy folders or files from a connected account into the deal. Mage fetches them itself |
| `mage imports [import id]` | List the deal's recent imports, or show one: how many came in, and each file that did not |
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

The Request List names each document the deal team asks the company for. Each request has a number (such as `2.3`), a title, a section, a priority (Critical, High, Moderate or Low), and a status: Requested, In progress, Received, or Not applicable.

```bash
mage requests                                            # the whole list, by section
mage requests --json                                     # the requests as an array, for scripting
mage requests add "Board Minutes" --section "Corporate Matters" --priority high
mage requests edit 2.3 --priority critical --due 2026-12-18 --owner "Jordan Lee"
mage requests edit 2.3 --due none                        # clear the due date
mage requests respond 2.3 ./minutes --to "Corporate"     # upload files and link them
mage requests respond 2.3 --doc "Corporate/charter.pdf"  # link a document already in the data room
mage requests respond 2.4 --text "The company has no debt." --received
mage requests rm 2.3                                     # delete a request for good
```

Name a request by its number or id. Name a document by its id, name, or folder/name, as `rm` and `download` do.

A group outside the room's team numbers its own requests from 1.1. The room's team sees the room's number and, beside it, the group's name and number, such as `Buyer A's 1.1`. When a number matches more than one request, `requests edit`, `requests respond` and `requests rm` list them with their ids and change nothing; use an id instead.

`requests add` files the new request under the section you name, as `mage requests` shows it, and Mage numbers it there. A section name the list doesn't have starts a new section. Without `--priority` the request is Moderate.

`requests edit` changes a request already on the list, and only what you name. A priority is critical, high, moderate or low. A date is written like `2026-12-18`. Name an owner by the exact name or email of someone on the deal team, as `mage people` lists them. Write `none` to clear the due date, the received date or the owner, and `--text ""` to clear the written response.

`requests respond` responds to a request with text, files, or both. The CLI uploads and links the files, which marks the request Received. Each `--doc` links a document already in the data room, which also marks the request Received. Text replaces the earlier written response without changing the status. Add `--received` when the text answers the request.

`requests rm` deletes requests, and you can't undo it: their written responses and comments go too. Documents linked to them stay in the data room. It asks first; `-f` doesn't ask, which a non-interactive shell (an agent or CI) needs. If one of the requests you name isn't on the list, nothing is deleted.

Adding, editing and responding need a key that can upload and organize. Deleting also needs a key that can delete. Keys made by `mage login` can do both.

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
mage rm -r "Drafts"                 # a folder and every document and subfolder in it
mage rm -rf "Corporate/Old drafts"  # the same, without asking first
mage undo <deletion id>             # put back what rm deleted
mage rm "old.pdf" "older.pdf"       # several at once
```

`rm` works as it does in Unix. It asks first, and with `-r` says how many documents will go; `-f` doesn't ask, which a non-interactive shell (an agent or CI) needs. A folder without `-r` is refused. Two things differ. A target that isn't there is always an error, with `-f` too, and then nothing is deleted. And a delete can be taken back: `rm` prints the `undo` command and how long it works.

### Query

`mage query` answers one SQL `SELECT` statement over every room your key can open in its organization. It only reads, and it shows only what you can see in Mage. The tables:

| Table | One row per |
| --- | --- |
| `rooms` | room: its id, name and when it was created |
| `documents` | document: its type, title, parties, dates, signing status, index number and folder |
| `folders` | data room folder, keyed by `path` |
| `document_relationships` | link between two documents: `document_id` amends, supplements, replaces or refers to `parent_document_id` |
| `requests` | item on the Request List |
| `parties` | party Mage identified in the room |

Every row has `room_id`, its room's id. `DESCRIBE <table>` lists a table's columns, their types and what each holds.

```bash
# Every room you can open
mage query "SELECT id, name FROM rooms"

# The kinds of document in one room, most common first
mage query "SELECT detected_document_type, count(*) AS n FROM documents WHERE room_id = '<id>' GROUP BY ALL ORDER BY n DESC"

# Each convertible note and how many documents amend it, in every room
mage query "SELECT d.name, count(r.id) AS amendments FROM documents d
  LEFT JOIN document_relationships r ON r.parent_document_id = d.id AND r.relationship = 'amends'
  WHERE d.detected_document_type = 'convertible_note' GROUP BY d.name"

# The documents that use a phrase, best match first
mage query "SELECT d.name, s.rank FROM search('change of control') s JOIN documents d ON d.id = s.document_id ORDER BY s.rank"

# The text of one document, block by block
mage query "SELECT page, content FROM text('<document id>') ORDER BY block"

# A longer question from a file
mage query - < question.sql
```

- **Rooms.** A question reads every room you can open. To ask about fewer, add `WHERE room_id = '<id>'` or `room_id IN ('<id>', ...)` to that table, written `d.room_id` when the query joins. A table joined `ON` its `room_id = d.room_id` takes `d`'s rooms, and so does `document_relationships` joined `ON r.document_id = d.id` or `r.parent_document_id = d.id`. A `search()` narrows only by its own `s.room_id`. `mage use` with no deal named shows the current room's id, and `SELECT id, name FROM rooms WHERE name ILIKE '%seed%'` finds one by name.
- **Size.** Start with `SELECT * FROM tables` and `SELECT * FROM columns`: they say how many rows you have and how wide each column is. A question loads only the columns it names, up to 64 MB; `SELECT *` across many rooms is refused with how much it would load. A `search()` returns at most 5,000 matches, and a `search()` used only for its `room_id` counts at any size, even inside a subquery, `WITH` or `UNION`: one `count(*)`, or one count per room with `SELECT s.room_id, count(*) FROM search('<words>') s GROUP BY s.room_id`. To tally a clause across every room with no list, first read the highlights of `search('governed "laws of"')` to find which places appear, then count each phrase in its own `search()`, like `search('"laws of the State of Delaware" governed')`, and join the counts with `UNION ALL`. To find a clause across many rooms, search its defined term or operative words and read the few matching documents with `text()`, rather than batching rooms to see every highlight. A highlight is a fragment of at most 300 characters: read the whole clause with `text('<document id>')` before quoting it.
- **Search.** `search('<words>')` returns the documents that use every word, with `document_id`, `room_id`, `rank` (1 is the best), `highlight`, the passages that hold them, and `why_no_highlight`. Words in double quotes must stand together and in that order: `search('"laws of the State of Delaware" governed')` finds the phrase and the word. Search for a clause's own words, never its heading: headings match few documents. The 100 best matches of each distinct search string in a question are highlighted; highlights need a key that can download, and each document highlighted lands on the room's activity like opening it.
- **Text.** `text('<document id>', ...)` returns documents' text block by block: `page`, `block`, `type` and `content`. One question reads at most 20 documents and 20,000 blocks with it; a `WHERE` on the blocks' `content` (`LIKE` or `ILIKE`), `type`, `page` or `block` in the same `SELECT` counts only the blocks it keeps. It needs a key that can download, and each document it reads lands on the room's activity like opening it.
- **Output.** A padded table, or `{note, columns, rows, truncated, totalRows, shown}` as JSON with `--json`. An answer holds at most 500 rows or 40 KB; a longer one is cut at a whole row and ends with a note saying how many rows it shows and that it is not the whole answer. An answer that reaches the SQL's own `LIMIT` ends with a note that more rows may exist. `totalRows` counts the rows the SQL produced after its own `LIMIT`, not how many exist in the rooms: count before you give a total, or page with `ORDER BY`, `LIMIT` and `OFFSET`.

A question that is refused says what would be accepted. Too many questions at once and the CLI says when to try again.

### Import from SharePoint, OneDrive, Google Drive, Dropbox or Box

Mage copies the files straight from the account, so nothing is downloaded to this machine. The provider is one of `sharepoint`, `onedrive`, `google_drive`, `dropbox` or `box`.

```bash
mage sources connect sharepoint                       # once: open the link it prints and approve
mage sources search sharepoint "Diligence"            # each match with its id
mage sources browse sharepoint <folder id>            # what is inside a folder
mage import folders sharepoint <folder id> --to "Diligence"
mage import folders sharepoint <folder id> --path "/ExampleCo/Tax"  # keeps the folder's own name
mage imports                                          # the deal's recent imports
mage imports <import id>                              # how many came in, and each file that did not
```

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

Tools:

- **The room:** `list_rooms`, `list_documents`, `create_folder`, `get_download_url`, `delete_document`, `delete_folder`, `undo_delete`, `list_requests`, `create_request`, `update_request`, `delete_request`, `respond_to_request`, `list_people`.
- **Connected accounts:** `search_source`, `browse_source`, `connect_source`, `import_folders`, `import_files`, `list_imports`, `get_import`.
- **This machine's files:** `upload_documents` (files or whole directories) and `download_document` (needs a key that can download).
- **Reads:** `query`, one SQL `SELECT` over every room the key can open, as `mage query` asks it. It takes only `sql`, so it names its rooms in its own `WHERE`, never from `MAGE_ROOM_ID`.

Every command has a tool that does the same, except the ones that sign in, choose a deal or start the server. Each tool takes the same inputs as the same tool on Mage's remote MCP server, so a prompt or script works against either. Every room tool takes an optional `room`, a room's id from `list_rooms`; leave it out for the deal chosen with `mage use` or `MAGE_ROOM_ID`. `respond_to_request` links documents by id (from `list_documents`, or the ids `upload_documents` returns) or writes a response, one of the two per call. `update_request` changes a request's wording, category, priority, status, dates, owner or written response, and only the fields it is sent; `list_people` gives the ids an owner is named by. `respond_to_request` no longer uploads files or finds documents by name. An agent deletes only with a key that can delete: a key made in Settings, API keys, needs **Delete** ticked, and a key made by `mage login` can. `delete_folder` refuses a folder that holds documents unless `includeDocuments` is true, and `undo_delete` puts deleted documents back for a short time. A deleted request can't be put back. An agent can't upload from, or download into, a hidden folder (`~/.ssh`, a `.env` file) or the CLI's settings folder, and a folder it uploads goes without its hidden files; `mage upload` typed by a person is unchanged. `download_document` never replaces a file already on this machine or writes through a link: it refuses instead.

## What a key can and cannot do

A key acts as the person who made it, **on their deals only**: it reaches exactly the deals that person can open, checked on every request, so taking someone off a deal takes their keys off it too. A key can view unless it was made without View; such a key can create rooms and invite people but opens nothing. When it is made, a key can also be allowed to download, to upload and organize (make folders, add requests to the Request List, edit them and respond to them), to delete documents, folders and requests, and to import from the accounts its maker connected to Mage. Keys made by `mage login` ask for all of these; where Mage doesn't offer importing to keys yet, the key is made without it. A key made before importing was offered can't import: run `mage login` again for one that can. A key can't change deal settings, people or sharing, and can't make another key. Revoking a key under **Settings, API keys** stops it at once.

## Security

- **No runtime dependencies.** Installing the CLI installs nothing else. Its two libraries, `commander` and `picocolors`, are built into `dist/index.js` at fixed versions, and their licenses are in `THIRD_PARTY_NOTICES`. `npm view @magelegal/cli dependencies` prints nothing.
- **Built from public source.** Releases are built and published to npm by the release workflow (`.github/workflows/release.yml`) of the public repository [magelegal/mage-dataroom-cli](https://github.com/magelegal/mage-dataroom-cli), with npm provenance: a signed record of the commit and workflow that built each version, shown on the package's npm page. To check it yourself:

  ```bash
  npm view @magelegal/cli dist.signatures   # the registry's signature on the package
  npm audit signatures                      # run in a project that installed it: checks signatures and provenance
  ```

- **What it reads and writes on your machine.**
  - Its settings file, `~/.config/mage/config.json` (or `$XDG_CONFIG_HOME/mage/config.json`), readable only by you. It holds your keys and chosen deals.
  - The files and folders you name to `mage upload` or `mage requests respond`, read to upload them. A folder goes with everything in it, hidden files included, except system clutter such as `.DS_Store` and `Thumbs.db`.
  - The folder `mage download` saves into. Saved names never start with a dot or leave that folder, and a file of the same name already there is replaced.
  - An agent using `mage mcp` gets less: it can't upload from, or download into, a hidden file or folder (`~/.ssh`, a `.env` file) or the CLI's settings folder, a folder it uploads goes without its hidden files, and a download never replaces a file already there.

  `mage login` also opens your browser at the approval page. Nothing else on your machine is read or written.
- **Nothing to install for Mage's hosted connector.** An MCP client such as Claude can connect to `https://api.magelegal.com/mcp` by its URL. That server runs on Mage's side and needs nothing on your machine.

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
