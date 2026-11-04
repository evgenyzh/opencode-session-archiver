import { chmodSync, readFileSync, writeFileSync } from "node:fs"

const file = new URL("../dist/cli.js", import.meta.url)
let source = readFileSync(file, "utf8")
if (!source.startsWith("#!")) source = "#!/usr/bin/env node\n" + source
writeFileSync(file, source)
chmodSync(file, 0o755)
