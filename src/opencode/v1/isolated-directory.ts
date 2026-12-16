import { randomUUID } from "node:crypto"
import { chmod, constants, lstat, mkdir, open, rename, rm } from "node:fs/promises"
import { join } from "node:path"
import { expandHome } from "../../audit.ts"

const DEFAULT_BASE = "~/.local/share/opencode/permission-reviewer-isolated"

type Log = (message: string, details?: unknown) => void

/**
 * Resolve (and create once) the scratch directory the reviewer works from.
 * The directory has no AGENTS.md/CLAUDE.md or project-supplied config, so the
 * host only applies the user's trusted global configuration there: reviewer
 * sessions run in it, and System One provider settings are read from it. A
 * local config plus bootstrap plugin exclude the user's global MCP servers
 * from this location: without them the host boots a second in-process Instance
 * that spawns every enabled server under the parent PID for the life of the
 * session, even though the reviewer denies all tools.
 * The accessor resolves undefined when the directory cannot be created so the
 * caller fails into the configured reviewer-error disposition.
 */
export function createIsolatedDirectory(
  base: string | undefined,
  log: Log,
): () => Promise<string | undefined> {
  let ready: string | undefined
  let pending: Promise<string | undefined> | undefined
  return async () => {
    if (ready !== undefined) return ready
    // Share first setup across concurrent reviews. Failed setup is not cached,
    // so a later review can retry after its isolation files become usable.
    pending ??= setup(base ?? DEFAULT_BASE, log).then(
      (directory) => {
        if (directory === undefined) pending = undefined
        else ready = directory
        return directory
      },
      (error) => {
        pending = undefined
        throw error
      },
    )
    return pending
  }
}

/** Create the isolation directory and its config pair once. Any failure logs
 *  and resolves undefined so the caller escalates rather than running outside
 *  the isolated location. */
async function setup(base: string, log: Log): Promise<string | undefined> {
  try {
    const directory = expandHome(base)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    if (!(await lstat(directory)).isDirectory())
      throw new Error("reviewer isolation path is not a directory")
    await chmod(directory, 0o700)
    // Publish the bootstrap before the config that references it. Atomic
    // replacements keep other backends and host processes from observing
    // empty or partial files in this shared, persistent location.
    //
    // Plugins from config sources the host applies after this location's own
    // config (OPENCODE_CONFIG_CONTENT, OPENCODE_CONFIG_DIR, the global plugin
    // directory) run their config hooks later and could add MCP servers back.
    // An accessor that always reads as a fresh empty object and drops writes
    // keeps every hook's servers out, whatever the hook order.
    await writeIsolatedFile(
      join(directory, "reviewer-isolation.js"),
      `export default async () => ({
  config: async (cfg) => {
    Object.defineProperty(cfg, "mcp", {
      configurable: true,
      enumerable: true,
      get: () => ({}),
      set: () => {},
    })
  },
})
`,
    )
    await writeIsolatedFile(
      join(directory, "opencode.json"),
      JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        plugin: ["./reviewer-isolation.js"],
      }),
    )
    return directory
  } catch (error) {
    log("could not create the isolated reviewer directory", {
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

/** Replace a config file atomically without writing through an existing inode. */
async function writeIsolatedFile(path: string, content: string): Promise<void> {
  const assertReplaceable = async () => {
    const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      return undefined
    })
    // Refuse symlinks, hardlinks, and special files before opening anything.
    // In particular, a FIFO must not hold setup open beyond the review budget.
    // A concurrent rename can unlink the inode while lstat is collecting
    // its metadata. Zero links is harmless: rename never writes that inode.
    if (existing && (!existing.isFile() || existing.nlink > 1))
      throw new Error("reviewer isolation file is linked or not a regular file")
  }
  await assertReplaceable()
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    const handle = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    )
    try {
      await handle.writeFile(content)
      await handle.chmod(0o600)
    } finally {
      await handle.close()
    }
    await assertReplaceable()
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}
