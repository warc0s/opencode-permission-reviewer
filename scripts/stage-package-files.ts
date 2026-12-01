/**
 * Copy repository-root documents into a workspace package so `npm pack` run
 * from that package ships them (npm only packs files inside the package
 * directory). Usage, from a package's build script:
 *
 *   bun ../../scripts/stage-package-files.ts <package-dir> <file>...
 *
 * Fails when any requested file is missing so a release can never silently
 * drop a document listed in the package's `files`. The copies are gitignored;
 * the root files remain the single source of truth.
 */
import { copyFileSync, existsSync } from "node:fs"
import { join, resolve } from "node:path"

const repoRoot = join(import.meta.dir, "..")
const [target, ...names] = process.argv.slice(2)

if (target === undefined || names.length === 0) {
  throw new Error("usage: stage-package-files.ts <package-dir> <file>...")
}

const destination = resolve(target)
for (const name of names) {
  const source = join(repoRoot, name)
  if (!existsSync(source)) throw new Error(`stage-package-files: missing ${source}`)
  copyFileSync(source, join(destination, name))
}
