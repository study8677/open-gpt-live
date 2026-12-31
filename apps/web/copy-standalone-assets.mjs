import { cpSync } from "node:fs";
import { join } from "node:path";

const standalone = join(".next", "standalone", "apps", "web");
for (const directory of [join(".next", "static"), "public"]) {
  cpSync(directory, join(standalone, directory), { recursive: true });
}
