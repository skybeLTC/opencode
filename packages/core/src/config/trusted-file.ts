export * as ConfigTrustedFile from "./trusted-file.js"

import { constants, type Stats } from "node:fs"
import { lstat, open, readlink, statfs, type FileHandle } from "node:fs/promises"
import path from "node:path"

// These Linux filesystems use the POSIX access ACL mask as the group mode bits.
// An unknown filesystem cannot establish that mode bits bound ACL permissions.
const posixACL = new Set([
  0xef53, // ext2/3/4
  0x58465342, // XFS
  0x01021994, // tmpfs
])

const descriptorPath = (file: FileHandle) => `/proc/self/fd/${file.fd}`
const directoryFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const owned = (stat: Stats, uid: number) => stat.uid === 0 || stat.uid === uid
const same = (actual: Stats, expected: Stats) => actual.dev === expected.dev && actual.ino === expected.ino

async function trustedDirectory(handle: FileHandle, uid: number, expected?: Stats): Promise<boolean> {
  const stat = await handle.stat()
  if (!owned(stat, uid) || (expected && !same(stat, expected))) return false
  const sticky = stat.uid === 0 && (stat.mode & 0o1000) !== 0
  if ((stat.mode & 0o022) !== 0 && !sticky) return false
  return posixACL.has((await statfs(descriptorPath(handle))).type)
}

async function walk(
  parents: readonly [FileHandle, ...FileHandle[]],
  parts: readonly string[],
  uid: number,
  remainingLinks: number,
): Promise<string | undefined> {
  const [name, ...rest] = parts
  if (name === undefined) return
  if (name === "" || name === ".") return walk(parents, rest, uid, remainingLinks)
  if (name === "..") return walk([parents[0], ...parents.slice(1, -1)], rest, uid, remainingLinks)

  // Follow components relative to an already checked directory, not a pathname that could resolve again.
  const child = `${descriptorPath(parents.at(-1) ?? parents[0])}/${name}`
  const expected = await lstat(child)
  if (!owned(expected, uid)) return // Also required for entries protected by a root-owned sticky directory.
  if (expected.isSymbolicLink()) {
    if (remainingLinks === 0) return
    const target = await readlink(child)
    if (!same(await lstat(child), expected)) return
    return walk(
      path.isAbsolute(target) ? [parents[0]] : parents,
      [...target.split("/"), ...rest],
      uid,
      remainingLinks - 1,
    )
  }
  if (rest.length) {
    if (!expected.isDirectory()) return
    await using handle = await open(child, directoryFlags)
    if (await trustedDirectory(handle, uid, expected)) return await walk([...parents, handle], rest, uid, remainingLinks)
    return
  }
  if (!expected.isFile()) return
  await using handle = await open(child, fileFlags)
  const stat = await handle.stat()
  if (!stat.isFile() || !same(stat, expected) || !owned(stat, uid) || (stat.mode & 0o022) !== 0) return
  if (!posixACL.has((await statfs(descriptorPath(handle))).type)) return
  return await handle.readFile("utf8")
}

/** Ordinary config loading does not depend on being able to establish file trust. */
export async function read(filepath: string): Promise<string | undefined> {
  const uid = process.geteuid?.()
  if (process.platform !== "linux" || uid === undefined || !path.isAbsolute(filepath)) return
  // Missing permissions, unavailable procfs, or files removed during reload are not proof of authority.
  try {
    await using root = await open("/", directoryFlags)
    if (await trustedDirectory(root, uid)) return await walk([root], filepath.split("/"), uid, 40)
  } catch {
    return
  }
}
