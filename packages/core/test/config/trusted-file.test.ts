import { expect, test } from "bun:test"
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { ConfigTrustedFile } from "@opencode/core/config/trusted-file"
import { tmpdir } from "../fixture/tmpdir"

const linux = test.skipIf(process.platform !== "linux")

linux("reads only a trusted file through its complete symlink path", async () => {
  await using directory = await tmpdir()
  const parent = path.join(directory.path, "settings")
  const file = path.join(parent, "opencode.jsonc")
  const link = path.join(directory.path, "work.jsonc")
  await mkdir(parent, { mode: 0o755 })
  await chmod(parent, 0o755)
  await writeFile(file, "fixture overlay", { mode: 0o644 })
  await symlink("settings/opencode.jsonc", link)

  expect(await ConfigTrustedFile.read(link)).toBe("fixture overlay")
  await chmod(file, 0o664)
  expect(await ConfigTrustedFile.read(link)).toBeUndefined()
  await chmod(file, 0o644)
  await chmod(parent, 0o775)
  expect(await ConfigTrustedFile.read(link)).toBeUndefined()
})

linux("does not skip checks on symlink-resolution ancestors followed by dot-dot", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "opencode.jsonc")
  const link = path.join(directory.path, "work.jsonc")
  const child = path.join(directory.path, "nested")
  await mkdir(child)
  await chmod(child, 0o775)
  await writeFile(file, "fixture overlay", { mode: 0o600 })
  await symlink("nested/../opencode.jsonc", link)

  expect(await ConfigTrustedFile.read(file)).toBe("fixture overlay")
  expect(await ConfigTrustedFile.read(link)).toBeUndefined()
  await chmod(child, 0o755)
  expect(await ConfigTrustedFile.read(link)).toBe("fixture overlay")
})
