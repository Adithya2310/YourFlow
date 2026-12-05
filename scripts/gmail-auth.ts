/**
 * One-time Google consent for the test mailbox.
 *   pnpm gmail:auth agent    -> .secrets/gmail-agent-token.json   (gmail.readonly only)
 *   pnpm gmail:auth seeder   -> .secrets/gmail-seeder-token.json  (gmail.insert + gmail.labels, demo scripts only)
 * Both use the Desktop OAuth client in .secrets/gmail-oauth-client.json.
 */
import { AGENT_SCOPES, SEEDER_SCOPES, runLoopbackAuth } from "@yourflow/intake-gmail";

const who = process.argv[2];
if (who !== "agent" && who !== "seeder") {
  console.error("usage: pnpm gmail:auth agent|seeder");
  process.exit(1);
}
const r = await runLoopbackAuth({
  credentialsPath: process.env.GMAIL_OAUTH_CLIENT || ".secrets/gmail-oauth-client.json",
  tokenPath: `.secrets/gmail-${who}-token.json`,
  scopes: who === "agent" ? AGENT_SCOPES : SEEDER_SCOPES,
});
console.log(`✔ ${who} token saved (.secrets/gmail-${who}-token.json), scope: ${r.scope}`);
