/**
 * One-time Google consent for the test mailbox.
 *   pnpm gmail:auth agent    -> .secrets/gmail-agent-token.json   (gmail.readonly only)
 *   pnpm gmail:auth seeder   -> .secrets/gmail-seeder-token.json  (gmail.insert + gmail.labels, demo scripts only)
 * Both use the Desktop OAuth client in .secrets/gmail-oauth-client.json and must be the SAME
 * mailbox: the seeder writes demo mail that the agent then reads. Run `agent` first; the seeder
 * consent is then pre-filled with the agent's address.
 */
import { existsSync } from "node:fs";
import { google } from "googleapis";
import { AGENT_SCOPES, SEEDER_SCOPES, authorizedClient, runLoopbackAuth } from "@yourflow/intake-gmail";

const AGENT_TOKEN = ".secrets/gmail-agent-token.json";
const who = process.argv[2];
if (who !== "agent" && who !== "seeder") {
  console.error("usage: pnpm gmail:auth agent|seeder");
  process.exit(1);
}

/** The read-only agent token may read its own address; the seeder token cannot. */
async function agentMailbox(): Promise<string | null> {
  if (!existsSync(AGENT_TOKEN)) return null;
  const gmail = google.gmail({ version: "v1", auth: authorizedClient(AGENT_TOKEN) });
  return (await gmail.users.getProfile({ userId: "me" })).data.emailAddress ?? null;
}

const hint = who === "seeder" ? await agentMailbox().catch(() => null) : null;
if (who === "seeder") {
  console.log(hint ? `Sign in as ${hint}, the mailbox the agent reads.` : "Run `pnpm gmail:auth agent` first, so both tokens use the same mailbox.");
}
const r = await runLoopbackAuth({
  credentialsPath: process.env.GMAIL_OAUTH_CLIENT || ".secrets/gmail-oauth-client.json",
  tokenPath: `.secrets/gmail-${who}-token.json`,
  scopes: who === "agent" ? AGENT_SCOPES : SEEDER_SCOPES,
  ...(hint ? { loginHint: hint } : {}),
});
console.log(`✔ ${who} token saved (.secrets/gmail-${who}-token.json), scope: ${r.scope}`);
if (who === "agent") console.log(`  the agent reads ${await agentMailbox()}; use the same account for \`pnpm gmail:auth seeder\``);
