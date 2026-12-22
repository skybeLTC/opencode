import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

export function managedAccountFixtureEnv() {
  const entry = fileURLToPath(new URL("./managed-account.mjs", import.meta.url))
  return {
    OPENCODE_MANAGED_ACCOUNT_PLUGIN: entry,
    OPENCODE_MANAGED_ACCOUNT_PLUGIN_SHA256: createHash("sha256").update(readFileSync(entry)).digest("hex"),
  }
}
