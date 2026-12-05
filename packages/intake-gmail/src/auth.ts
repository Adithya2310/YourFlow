import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { CodeChallengeMethod, OAuth2Client } from "google-auth-library";

/** Agent: read-only. The agent process only ever holds this token. */
export const AGENT_SCOPES = ["https://www.googleapis.com/auth/gmail.readonly"];
/** Seeder (demo scripts only): insert test mail + create the label. Never given to the agent. */
export const SEEDER_SCOPES = ["https://www.googleapis.com/auth/gmail.insert", "https://www.googleapis.com/auth/gmail.labels"];

interface InstalledCredentials {
  installed?: { client_id: string; client_secret: string };
  web?: { client_id: string; client_secret: string };
}

function readClient(credentialsPath: string) {
  if (!existsSync(credentialsPath)) {
    throw new Error(`${credentialsPath} missing: download the Desktop OAuth client JSON from Google Cloud Console`);
  }
  const c = JSON.parse(readFileSync(credentialsPath, "utf8")) as InstalledCredentials;
  const k = c.installed ?? c.web;
  if (!k) throw new Error(`${credentialsPath} is not an OAuth client file`);
  return k;
}

/**
 * Loopback + PKCE (RFC 8252) consent flow. Opens the browser, catches the redirect on
 * 127.0.0.1, and stores only the refresh token (0600).
 */
export async function runLoopbackAuth(opts: { credentialsPath: string; tokenPath: string; scopes: string[]; loginHint?: string }) {
  const { client_id, client_secret } = readClient(opts.credentialsPath);
  const state = randomBytes(16).toString("hex");
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const redirectUri = `http://127.0.0.1:${port}`;
  const oauth = new OAuth2Client({ clientId: client_id, clientSecret: client_secret, redirectUri });
  const { codeVerifier, codeChallenge } = await oauth.generateCodeVerifierAsync();
  const url = oauth.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: opts.scopes,
    state,
    code_challenge_method: CodeChallengeMethod.S256,
    code_challenge: codeChallenge!,
    ...(opts.loginHint ? { login_hint: opts.loginHint } : {}),
  });

  const code = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for Google consent (5 min)")), 300_000);
    server.on("request", (req, res) => {
      const u = new URL(req.url ?? "/", redirectUri);
      const err = u.searchParams.get("error");
      const got = u.searchParams.get("code");
      if (!err && !got) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html" });
      if (err || u.searchParams.get("state") !== state || !got) {
        res.end("<h3>YourFlow: authorization failed. You can close this tab.</h3>");
        clearTimeout(timer);
        reject(new Error(err ? `consent denied: ${err}` : "state mismatch"));
        return;
      }
      res.end("<h3>YourFlow: authorized. You can close this tab.</h3>");
      clearTimeout(timer);
      resolve(got);
    });
    console.log(`Opening Google consent in your browser. If it does not open, visit:\n${url}\n`);
    execFile("open", [url], () => undefined);
  });
  server.close();

  const { tokens } = await oauth.getToken({ code, codeVerifier, redirect_uri: redirectUri });
  if (!tokens.refresh_token) throw new Error("Google returned no refresh token");
  mkdirSync(dirname(opts.tokenPath), { recursive: true, mode: 0o700 });
  writeFileSync(
    opts.tokenPath,
    JSON.stringify({ type: "authorized_user", client_id, client_secret, refresh_token: tokens.refresh_token, scope: tokens.scope }, null, 2),
    { mode: 0o600 },
  );
  chmodSync(opts.tokenPath, 0o600);
  return { scope: tokens.scope };
}

/** An OAuth client from a stored refresh token. Testing-mode tokens expire after 7 days. */
export function authorizedClient(tokenPath: string): OAuth2Client {
  if (!existsSync(tokenPath)) throw new Error(`${tokenPath} missing: run \`pnpm gmail:auth agent\` or \`pnpm gmail:auth seeder\``);
  const t = JSON.parse(readFileSync(tokenPath, "utf8"));
  const client = new OAuth2Client({ clientId: t.client_id, clientSecret: t.client_secret });
  client.setCredentials({ refresh_token: t.refresh_token });
  return client;
}
