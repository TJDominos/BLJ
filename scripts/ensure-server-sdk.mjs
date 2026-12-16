import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const sdkRoot = path.resolve(process.cwd(), "node_modules/@randseed/server-sdk");
const distEntry = path.join(sdkRoot, "node/dist/index.js");
const distRoomAuthority = path.join(sdkRoot, "node/dist/room-authority.js");
const srcRoomAuthority = path.join(sdkRoot, "node/src/room-authority.ts");
const tsconfig = path.join(sdkRoot, "node/tsconfig.json");
const tscBin = path.resolve(
  process.cwd(),
  "node_modules/.bin",
  process.platform === "win32" ? "tsc.cmd" : "tsc"
);

const needsBuild =
  !fs.existsSync(distEntry) ||
  !fs.existsSync(distRoomAuthority) ||
  (fs.existsSync(srcRoomAuthority) &&
    fs.statSync(srcRoomAuthority).mtimeMs > fs.statSync(distRoomAuthority).mtimeMs);

if (needsBuild && fs.existsSync(tsconfig)) {
  execFileSync(tscBin, ["--project", tsconfig], { stdio: "inherit" });
}
