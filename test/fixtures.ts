import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OAuthCredential } from "@earendil-works/pi-ai";

export function fake(id: string, revision = 1, expires = Date.now() + 3_600_000, user = `member-${id}`): OAuthCredential {
	const claims = { iss: "https://auth.openai.com", "https://api.openai.com/auth": { chatgpt_account_id: id, chatgpt_user_id: user }, revision };
	const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
	return { type: "oauth", access: `fixture.${payload}.dummy`, refresh: `fixture-${id}-${revision}`, expires, accountId: id };
}

export function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "pi-gpt-test-"));
	const path = join(dir, "auth.json");
	const auth = { "openai-codex": fake("workspace-A"), openai: { type: "api_key", key: "unrelated-fixture" } };
	writeFileSync(path, JSON.stringify(auth));
	return { dir, path, auth };
}
