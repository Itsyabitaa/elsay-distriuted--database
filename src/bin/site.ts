#!/usr/bin/env node
/**
 * Run one site as its own OS process (S6-01, NF-08).
 *   node dist/bin/site.js --id S1 --port 7101
 * The process talks to the rest of the system only over HTTP.
 */
import { SiteId, SITE_IDS, siteInfo } from "../model";
import { SiteServer } from "../site/server";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const id = arg("id") as SiteId | undefined;
  if (!id || !SITE_IDS.includes(id)) {
    console.error(`usage: site --id <${SITE_IDS.join("|")}> [--port N]`);
    process.exit(2);
  }
  const port = Number(arg("port") ?? siteInfo(id).port);
  const site = new SiteServer(id, port);
  await site.start();
  console.log(`site ${id} (${siteInfo(id).city}) listening on ${site.port} [pid ${process.pid}]`);
  const shutdown = () => void site.stop().then(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
