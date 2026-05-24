#!/usr/bin/env node

import { readFile } from "node:fs/promises";

const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const version = packageJson.version;
const ref = process.env.GITHUB_REF_NAME ?? process.argv[2] ?? "";
const expectedTag = `v${version}`;

if (!ref) {
  console.error("Release version check requires GITHUB_REF_NAME or an explicit tag argument.");
  process.exit(1);
}

if (!/^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(ref)) {
  console.error(`Release tags must look like vX.Y.Z. Received: ${ref}`);
  process.exit(1);
}

if (ref !== expectedTag) {
  console.error(`Release tag ${ref} does not match package.json version ${version}. Expected ${expectedTag}.`);
  process.exit(1);
}

console.log(`Release version check passed: ${ref} matches package.json version ${version}.`);
