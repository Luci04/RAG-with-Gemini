import fs from "node:fs"
import path from "node:path"

const linkPath = path.resolve(".env")
const target = path.resolve("..", ".env")

if (!fs.existsSync(target)) {
  process.exit(0)
}

let existing = null
try {
  existing = fs.lstatSync(linkPath)
} catch {
  existing = null
}

if (existing?.isSymbolicLink()) {
  const current = path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath))
  if (current === target) process.exit(0)
  fs.unlinkSync(linkPath)
} else if (existing) {
  process.exit(0)
}

fs.symlinkSync(target, linkPath)
