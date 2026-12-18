# Mage Data Room CLI

This directory is the source of truth for a public, open-source npm package. It is
developed inside a private monorepo and mirrored automatically to its public GitHub repo.

## Everything here becomes public

Write every file — code, comments, tests, fixtures, docs — as if it publishes the moment
you save it, because the next prod promotion publishes it verbatim.

- **No internal names.** No customer, deal, partner, attorney, vendor, or competitor names,
  and nothing seen in a live data room or production trace. Invent synthetic examples
  (`ExampleCo`, `founder@example.com`, `Seed Round`).
- **No internal infrastructure.** No account ids, internal hostnames, staging identifiers,
  secret names, or links to private repos, dashboards, or tickets. The public API host is
  fine — it is the product.
- **No internal context in prose.** Docs explain the code, never the roadmap, the
  incidents, or the systems around it. Comments follow the root rule (four kinds, no
  suppressions); the reason for a change lives in its commit, which stays in the monorepo.
- The denylist scan (`.github/dataroom-cli-denylist.txt`) gates PRs and the sync, but it
  can only match a name someone already wrote down. It is a backstop; the rule is the
  mechanism.

## Product scope

Everything here is the data room product: commands live in `src/commands/dataroom` and
render under the "Data room:" help group. If the diligence platform ever grows a CLI
surface it gets `src/commands/diligence` and its own help group. Shared seams (`client`,
`config`, `session`, `output`, `prompt`) stay product-neutral.

## One set of capabilities

Whatever a person can do with a `mage` command, an agent can do with an MCP tool, and the
reverse. So a change to one side is a change to both: the command in `src/program.ts`, the
tool, its inputs, and what each of them returns. `src/__tests__/parity.guard.test.ts`
enforces it: it pairs every tool with its command and every input with its option, and fails
naming what is missing and on which side. The few things with no counterpart are listed
there, each with its reason.

## Development

```bash
bun install
bun test
bun run typecheck
bun run build
```

Zero runtime dependencies — this runs via `npx` on strangers' machines, so keep it that
way. A library the CLI needs is bundled into `dist/index.js` (tsup `noExternal`), pinned
to an exact version in `devDependencies`, named in `BUNDLED_PACKAGES` in
`src/__tests__/bundle.guard.test.ts`, and its license copied into `THIRD_PARTY_NOTICES`.
That guard fails on a runtime dependency, an inexact devDependency, a bundle import that
is not a `node:` builtin, or a listed package whose license is missing from the notices. The Node floor is 20 in `engines`; don't raise it
for a convenience.

## Releasing

- The mirror runs on prod promotion (a monorepo push to `main`) and publishes nothing. A
  release is a manual run of the mirror workflow from `main`: it tags `v<version>` from
  `package.json` on the public repo, and the public repo's release workflow publishes that
  tag to npm via trusted publishing (OIDC, tokenless) under the `latest` dist-tag.
- npm trusts the release workflow through the package's Trusted Publisher setting on
  npmjs.com, which names the public repo and the workflow file (release.yml) and accepts
  only a GitHub-hosted runner. Renaming either stops publishing until that setting is
  changed to match. Trusted publishing cannot create a package, so a new package's first
  version is published by hand. A tag whose version npm already holds verifies and
  publishes nothing.
- Staging merges never release. A CLI version must never precede the prod API it talks to,
  so neither the public repo nor npm can describe a feature prod can't serve.
