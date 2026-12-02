import fs from "fs"
import os from "os"
import path from "path"

// The ripgrep binary is cached under the real cache root: link it in, read-only, so tests never download it.
const realRg = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "aerless-code", "bin", "rg")
// Bun's os.homedir() ignores a HOME set at run time, so Global reads OPENCODE_TEST_HOME instead.
// Tests never read this machine's home, XDG roots, credentials or cloud settings.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "aerless-test-home-"))
fs.mkdirSync(path.join(home, "tmp"))
if (fs.existsSync(realRg)) {
  fs.mkdirSync(path.join(home, ".cache", "aerless-code", "bin"), { recursive: true })
  fs.symlinkSync(realRg, path.join(home, ".cache", "aerless-code", "bin", "rg"))
}
process.on("exit", () => fs.rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, {
  OPENCODE_TEST_HOME: home,
  TMPDIR: path.join(home, "tmp"),
  XDG_CONFIG_HOME: path.join(home, ".config"),
  XDG_DATA_HOME: path.join(home, ".local", "share"),
  XDG_CACHE_HOME: path.join(home, ".cache"),
  XDG_STATE_HOME: path.join(home, ".local", "state"),
  OPENCODE_CONFIG_DIR: path.join(home, ".config", "aerless-code"),
  OPENCODE_DB: ":memory:",
  NPM_CONFIG_AUDIT: "false",
})
for (const key of ["OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "AWS_REGION", "GOOGLE_VERTEX_PROJECT", "NPM_CONFIG_REGISTRY", "UIDOTSH_AUTHORIZATION"])
  delete process.env[key]
if (process.env.RECORD !== "true") delete process.env.OPENAI_API_KEY
