import {
  CODE_ATTEMPTS, CODE_LIFETIME, CODES_PER_EMAIL_PER_HOUR, CODES_PER_IP_PER_HOUR,
  type Env, HOUR, SESSION_LIFETIME, showsCodes,
} from "./config";

export type User = { id: string; email: string };

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const randomToken = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const sha256 = async (text: string) =>
  hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));

export function cleanEmail(value: string): string | null {
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/.test(email) ? email : null;
}

function randomCode(): string {
  // Skip the few values that would make some codes likelier than others.
  const n = new Uint32Array(1);
  do crypto.getRandomValues(n); while (n[0] >= 4_294_000_000);
  return String(n[0] % 1_000_000).padStart(6, "0");
}

export type SendResult = { ok: true; code?: string } | { ok: false; message: string };

/** Makes a new code for this email and sends it. On a test site the code is returned, to fill in on screen. */
export async function sendCode(env: Env, email: string, ip: string): Promise<SendResult> {
  const onScreen = showsCodes(env);
  if (!onScreen && !env.RESEND_API_KEY) {
    console.error("Sign-in needs RESEND_API_KEY. See README.md.");
    return { ok: false, message: "Sign-in isn't set up on this site yet." };
  }

  const now = Date.now();
  await env.DB.prepare("DELETE FROM login_sends WHERE created_at < ?").bind(now - HOUR).run();
  const allowed = await env.DB.prepare(
    `INSERT INTO login_sends (email, ip, created_at)
     SELECT ?1, ?2, ?3
     WHERE (SELECT COUNT(*) FROM login_sends WHERE email = ?1) < ?4
       AND (SELECT COUNT(*) FROM login_sends WHERE ip = ?2) < ?5`,
  ).bind(email, ip, now, CODES_PER_EMAIL_PER_HOUR, CODES_PER_IP_PER_HOUR).run();
  // On a test site no email goes out, so there is nothing to limit.
  if (allowed.meta.changes === 0 && !onScreen) {
    return { ok: false, message: "Too many codes requested. Wait an hour, then try again." };
  }

  const code = randomCode();
  const salt = randomToken();
  await env.DB.prepare(
    `INSERT INTO login_codes (email, salt, code_hash, attempts, expires_at) VALUES (?1, ?2, ?3, 0, ?4)
     ON CONFLICT (email) DO UPDATE SET salt = ?2, code_hash = ?3, attempts = 0, expires_at = ?4`,
  ).bind(email, salt, await sha256(salt + code), now + CODE_LIFETIME).run();

  if (onScreen) return { ok: true, code };

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: env.EMAIL_FROM,
      to: [email],
      subject: `${code} is your Llama sign-in code`,
      text: `Your Llama sign-in code is ${code}\n\nIt works for 10 minutes. If you didn't ask for it, you can ignore this email.`,
    }),
  }).catch((error) => {
    console.error("Could not reach Resend", error);
    return null;
  });
  if (!response?.ok) {
    if (response) console.error("Resend refused the email", response.status, await response.text());
    return { ok: false, message: "We couldn't send the email. Check the address, then try again." };
  }
  return { ok: true };
}

/** Checks a code. A right code works once, and signs the person in (creating their account the first time). */
export async function checkCode(env: Env, email: string, code: string): Promise<string | null> {
  const now = Date.now();
  // Counting the attempt first means guesses sent at the same moment are all counted.
  const row = await env.DB.prepare(
    `UPDATE login_codes SET attempts = attempts + 1
     WHERE email = ? AND attempts < ? AND expires_at > ? RETURNING salt, code_hash`,
  ).bind(email, CODE_ATTEMPTS, now).first<{ salt: string; code_hash: string }>();
  if (!row || (await sha256(row.salt + code)) !== row.code_hash) return null;

  const used = await env.DB.prepare("DELETE FROM login_codes WHERE email = ? AND code_hash = ?")
    .bind(email, row.code_hash).run();
  if (used.meta.changes === 0) return null;
  return startSession(env, email);
}

/** Signs someone in, creating their account the first time. Only for an email that has been checked, or made up in development. */
export async function startSession(env: Env, email: string): Promise<string> {
  const now = Date.now();
  await env.DB.prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?) ON CONFLICT (email) DO NOTHING")
    .bind(crypto.randomUUID(), email, now).run();
  const user = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first<{ id: string }>();

  const token = randomToken();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now),
    env.DB.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
      .bind(await sha256(token), user!.id, now + SESSION_LIFETIME),
  ]);
  return token;
}

export async function userFromToken(env: Env, token: string | undefined): Promise<User | null> {
  if (!token) return null;
  return env.DB.prepare(
    `SELECT users.id, users.email FROM sessions JOIN users ON users.id = sessions.user_id
     WHERE sessions.token_hash = ? AND sessions.expires_at > ?`,
  ).bind(await sha256(token), Date.now()).first<User>();
}

export async function endSession(env: Env, token: string | undefined): Promise<void> {
  if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
}
