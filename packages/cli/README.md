# @kurumera/cli

The Kurumera **theme CLI**: build a store's storefront as a Next.js code theme,
preview it against the store's real data, publish it, and manage its versions.

```bash
npx @kurumera/cli@latest login            # sign in (device code in a sandbox)
npx @kurumera/cli@latest theme init my-theme
npx @kurumera/cli@latest theme push --store <slug>
npx @kurumera/cli@latest theme preview --store <slug>
npx @kurumera/cli@latest theme publish --store <slug> --yes
npx @kurumera/cli@latest theme versions --store <slug>   # which version is live, which is in preview
```

Or install it once with `npm i -g @kurumera/cli`; the command is then `kurumera`.
Node.js 18 or later.

## Which `kurumera`?

| You want to | Use |
|---|---|
| Build, preview, publish or roll back a **code theme**; see which version is live | this package, `@kurumera/cli` (npm) |
| Work with a store's **data and builder pages** from Python (products, orders, content) | `pip install kurumera` (PyPI), the Python SDK. It has no theme commands. |
| Let an AI assistant work on the store | Kurumera's MCP connector (`https://kurumera.com/mcp`) |

## Signing in from an AI agent or a sandbox

There is no browser in a sandbox, and its process may be stopped between steps,
so sign in in two steps:

```bash
npx @kurumera/cli@latest login --device --start      # prints a link and a code, then exits
# a person opens the link, signs in and approves
npx @kurumera/cli@latest login --device --complete   # finishes; safe to retry
```

For CI, create a token in the dashboard (Settings → CLI tokens) and set
`KURUMERA_CLI_TOKEN` instead.

Commands that change what shoppers see (`publish`, `rollback`, `activate`,
`publish --off`) ask first, and refuse without `--yes` when there is no
terminal. Add `--yes` only after the store owner has agreed.
