// Creates the platform admin account, or resets its password + authenticator for an email
// that already exists. Run on the server:
//   bun run admin:create -- --email you@example.com --name "Nama" [--reset-totp]
// The password is asked interactively (or ADMIN_CREATE_PASSWORD), never passed as an argument,
// so it does not end up in shell history.
import { sql } from "../db";
import { hashSecret } from "../auth/password";
import { generateTotpSecret, totpUri } from "../admin/totp";

const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const email = (arg("email") || "").trim().toLowerCase();
const name = (arg("name") || "Admin").trim();
const resetTotp = args.includes("--reset-totp");

if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
  console.error('Pakai: bun run admin:create -- --email you@example.com --name "Nama" [--reset-totp]');
  process.exit(1);
}

let password = Bun.env.ADMIN_CREATE_PASSWORD || "";
if (!password) {
  password = (prompt("Password admin (min 12 karakter):") || "").trim();
}
if (password.length < 12) {
  console.error("Password minimal 12 karakter.");
  process.exit(1);
}

const passwordHash = await hashSecret(password);
const existing = (await sql`
  SELECT id, totp_secret FROM platform_admins WHERE lower(email) = ${email} LIMIT 1
`) as unknown as { id: string; totp_secret: string | null }[];

let totpSecret: string;
if (existing[0]) {
  totpSecret = resetTotp || !existing[0].totp_secret ? generateTotpSecret() : existing[0].totp_secret;
  await sql`
    UPDATE platform_admins
    SET name = ${name}, password_hash = ${passwordHash}, totp_secret = ${totpSecret},
      token_version = token_version + 1, failed_attempts = 0, locked_until = NULL, updated_at = now()
    WHERE id = ${existing[0].id}
  `;
  console.log(`Admin ${email} diperbarui. Semua sesi lama dikeluarkan.`);
} else {
  totpSecret = generateTotpSecret();
  await sql`
    INSERT INTO platform_admins (email, name, password_hash, totp_secret)
    VALUES (${email}, ${name}, ${passwordHash}, ${totpSecret})
  `;
  console.log(`Admin ${email} dibuat.`);
}

if (!existing[0] || resetTotp || !existing[0].totp_secret) {
  console.log("\nTambahkan ke Google Authenticator / Authy / 1Password:");
  console.log(`  Secret key : ${totpSecret}`);
  console.log(`  URI        : ${totpUri(totpSecret, email)}`);
  console.log("\nSimpan secret ini di tempat aman. Ia tidak akan ditampilkan lagi.");
} else {
  console.log("Authenticator tidak berubah (pakai --reset-totp untuk membuat yang baru).");
}

await sql.end({ timeout: 5 });
