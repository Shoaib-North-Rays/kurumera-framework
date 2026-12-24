#!/usr/bin/env node
/**
 * `kurumera` CLI entry point.
 *
 * Commands: login, logout, stores list, theme (init/dev/check/push/preview/
 * publish/rollback/activate/versions/pull/checkpoint/logs), and marketplace
 * (publish/list/info/buy/install/clone/owns/mine/update/unpublish).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { login } from "./commands/login.js";
import { logout } from "./commands/logout.js";
import { themeInit } from "./commands/init.js";
import { themeUpgrade } from "./commands/upgrade.js";
import { themeDev } from "./commands/dev.js";
import { themeCheck } from "./commands/check.js";
import { themePush } from "./commands/push.js";
import { themePreview } from "./commands/preview.js";
import { themePublish, themeRollback, themeActivate } from "./commands/publish.js";
import { themeVersions } from "./commands/versions.js";
import { themePull } from "./commands/pull.js";
import { themeCheckpoint } from "./commands/checkpoint.js";
import { themeLogs } from "./commands/logs.js";
import { marketplace } from "./commands/marketplace.js";
import { storesList, storesAdd } from "./commands/stores.js";
import { status } from "./commands/status.js";

const VERSION = (() => {
  try { return JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")).version; }
  catch { return "0.0.0"; }
})();

function help(): void {
  console.log("kurumera — the Kurumera theme CLI (npm @kurumera/cli)");
  console.log("Run it without installing: npx @kurumera/cli@latest <command>");
  console.log("(The PyPI package `kurumera` is a different product: the Python SDK for store tools.)\n");
  console.log("Usage: kurumera <command> [options]\n");
  console.log("Available now:");
  console.log("  login                                Sign in (auto-detects local vs. remote)");
  console.log("  login --browser                      Force the local browser/loopback flow");
  console.log("  login --device --start                Start remote device authorization, save pending state, exit");
  console.log("  login --device --complete             Complete a previously approved device authorization");
  console.log("  login --device --wait                 Start authorization and continuously poll in this terminal");
  console.log("  login --auth-url <url>                 Override the public CLI authentication origin");
  console.log("  login --token ksf_…                   Explicit storefront-token override");
  console.log("  logout [--store <slug>]              Clear saved credentials (sign out)");
  console.log("  status (or whoami)                   Sanitized connection status — scopes, stores, expiry");
  console.log("  stores list                          List the stores this connection can act on");
  console.log("  stores add <slug>                    Authorize an EXISTING connection for another store");
  console.log("  theme init <name>                    Scaffold the base Next.js theme");
  console.log("  theme upgrade [--diff] [--apply]     Bring base files up to this CLI's template");
  console.log("                [--merge [--from auto|<cli>]] [--deps]  Merge your edits, move dep ranges");
  console.log("                [--take <path>]          Replace ONE of your files with the template's");
  console.log("                                       --diff shows what changed, like git");
  console.log("  theme dev --store <slug>             Run the theme against live store data");
  console.log("  theme check                          Validate the route contract + safety rules");
  console.log("  theme push                           Upload the theme; the platform builds it");
  console.log("  theme preview --store <slug>         Open the built preview against a live store");
  console.log("  theme publish --store <slug>         Make it the store's live theme (--off to unpublish)");
  console.log("  theme rollback --store <slug> [--version <id>]");
  console.log("                                       Restore the previous live version, or an exact one");
  console.log("  theme activate --store <slug> --version <id>");
  console.log("                                       Make an exact retained version live");
  console.log("                                       publish, rollback and activate change the LIVE store:");
  console.log("                                       they ask first, or need --yes without a terminal");
  console.log("  theme versions --store <slug>        List every retained version for this store");
  console.log("  theme pull --store <slug> --version <id> [--out <dir>]");
  console.log("                                       Download an exact version's original source");
  console.log("  theme checkpoint status --store <slug>");
  console.log("                                       Check for an auto-saved in-progress snapshot");
  console.log("  theme checkpoint restore --store <slug> [--out <dir>]");
  console.log("                                       Recover un-pushed edits `theme dev` auto-saved");
  console.log("  theme logs --store <slug>            Show the latest build log");
  console.log("\nMarketplace:");
  console.log("  marketplace publish --store <slug>   Publish this theme's build to the registry");
  console.log("  marketplace list                     Browse published themes");
  console.log("  marketplace info <theme>             Show a theme's versions");
  console.log("  marketplace buy <theme>              Start a purchase (returns a Stripe payment link)");
  console.log("  marketplace install <theme>[@ver] --store <slug> [--license <key>]");
  console.log("                                       Install a registry theme into a store (live)");
  console.log("  marketplace clone <theme> [--dir <folder>] [--license <key>]");
  console.log("                                       Download a theme's source to edit + re-publish");
  console.log("  marketplace owns <theme>             Check whether you own a theme");
  console.log("  marketplace mine --store <slug>      List the listings you've published");
  console.log("  marketplace update <theme> [--price N --currency USD --tags a,b …]");
  console.log("                                       Edit one of your listings");
  console.log("  marketplace unpublish <theme>        Delist one of your listings");
  console.log("\nCI / automation:");
  console.log("  KURUMERA_CLI_TOKEN=<token>            Use a token from Settings → CLI tokens instead of");
  console.log("                                       any saved login — never written to disk, ideal for CI.");
  console.log("  KURUMERA_AUTH_URL=<url>               Override the device-login base URL (defaults to the");
  console.log("                                       public kurumera.com — works from sandboxed AI agents).");
}

const argv = process.argv.slice(2);

// `--help` / `-h` ANYWHERE prints help and stops, before any command runs. It
// used to count only as the first argument: `kurumera theme publish --help`
// went on to publish, and on 18 Nov 2026 that took a live store down while an
// agent was reading the help (content audit AI-09).
if (argv.length === 0 || argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
  help();
  process.exit(0);
}

if (argv[0] === "--version" || argv[0] === "-v" || argv[0] === "version") {
  console.log(VERSION);
  process.exit(0);
}

const [a, b, ...rest] = argv;

async function dispatch(): Promise<number> {
  if (a === "login") return login(argv.slice(1));
  if (a === "logout") return logout(argv.slice(1));
  if (a === "status" || a === "whoami") return status();
  if (a === "stores" && b === "list") return storesList();
  if (a === "stores" && b === "add") return storesAdd(rest[0]);
  if (a === "theme" && b === "init") return themeInit(rest[0]);
  if (a === "theme" && b === "upgrade") return themeUpgrade(rest);
  if (a === "theme" && b === "check") return themeCheck();
  if (a === "theme" && b === "push") return themePush(rest);
  if (a === "theme" && b === "preview") return themePreview(rest);
  if (a === "theme" && b === "publish") return themePublish(rest);
  if (a === "theme" && b === "rollback") return themeRollback(rest);
  if (a === "theme" && b === "activate") return themeActivate(rest);
  if (a === "theme" && b === "versions") return themeVersions(rest);
  if (a === "theme" && b === "pull") return themePull(rest);
  if (a === "theme" && b === "checkpoint") return themeCheckpoint(rest);
  if (a === "theme" && b === "logs") return themeLogs(rest);
  if (a === "marketplace" || a === "market") return marketplace(argv.slice(1));
  // themeDev spawns `next dev`; on success it returns 0 and the child keeps the
  // process alive, so we must NOT exit(0) after it — only on its error code.
  if (a === "theme" && b === "dev") return themeDev(rest);

  console.error(`Unknown command: kurumera ${argv.join(" ")}`);
  console.error("Commands: login, logout, status, stores list|add, theme init|dev|check|push|preview|");
  console.error("          publish|versions|rollback|activate|pull|logs|checkpoint|upgrade, marketplace.");
  console.error("Run `kurumera --help` for the options.");
  return 1;
}

// Set exitCode and let the event loop drain instead of process.exit(): forcing
// exit while undici's fetch socket is mid-close triggers a libuv assertion on
// Windows (src\win\async.c). themeDev returns 0 and keeps the child alive, so a
// 0 code must never exit here anyway.
dispatch()
  .then((code) => { if (code && code !== 0) process.exitCode = code; })
  .catch((e) => { console.error((e as Error)?.message || e); process.exitCode = 1; });
