import { readFile, writeFile } from "node:fs/promises";
import semver from "semver";

const tag = process.argv[2] ?? process.env.GITHUB_REF_NAME ?? "";
if (!/^v\d+\.\d+\.\d+$/.test(tag)) {
  throw new Error(`Expected a stable version tag like v1.2.3, received "${tag}".`);
}

const version = semver.valid(tag.slice(1));
if (!version || semver.prerelease(version)) {
  throw new Error(`Release tag "${tag}" is not a stable semantic version.`);
}

const packagePath = new URL("../package.json", import.meta.url);
const lockPath = new URL("../package-lock.json", import.meta.url);
const cargoPath = new URL("../src-tauri/Cargo.toml", import.meta.url);
const cargoLockPath = new URL("../src-tauri/Cargo.lock", import.meta.url);

const packageJson = JSON.parse(await readFile(packagePath, "utf8"));
packageJson.version = version;
await writeFile(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);

const packageLock = JSON.parse(await readFile(lockPath, "utf8"));
packageLock.version = version;
if (packageLock.packages?.[""]) packageLock.packages[""].version = version;
await writeFile(lockPath, `${JSON.stringify(packageLock, null, 2)}\n`);

const cargoToml = await readFile(cargoPath, "utf8");
if (!/^version = "[^"]+"$/m.test(cargoToml)) {
  throw new Error("Could not locate the Rust package version in src-tauri/Cargo.toml.");
}
const updatedCargoToml = cargoToml.replace(
  /^version = "[^"]+"$/m,
  `version = "${version}"`,
);
await writeFile(cargoPath, updatedCargoToml);

const cargoLock = await readFile(cargoLockPath, "utf8");
const cargoPackage = cargoToml.match(/^name = "([^"]+)"$/m)?.[1];
if (!cargoPackage) {
  throw new Error("Could not locate the Rust package name in src-tauri/Cargo.toml.");
}
const escapedCargoPackage = cargoPackage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const cargoLockPattern = new RegExp(
  `(\\[\\[package\\]\\]\\r?\\nname = "${escapedCargoPackage}"\\r?\\nversion = ")[^"]+`,
);
if (!cargoLockPattern.test(cargoLock)) {
  throw new Error(`Could not locate ${cargoPackage} in src-tauri/Cargo.lock.`);
}
await writeFile(
  cargoLockPath,
  cargoLock.replace(cargoLockPattern, (_match, prefix) => `${prefix}${version}`),
);

console.log(`Prepared stable release ${version}.`);
