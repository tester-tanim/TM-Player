import { copyFile, readdir, readFile, stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

const targetDirectory = process.env.CARGO_TARGET_DIR
  ? resolve(process.env.CARGO_TARGET_DIR)
  : resolve("src-tauri", "target");
const bundleDirectory = join(targetDirectory, "release", "bundle");
const packageJson = JSON.parse(await readFile(resolve("package.json"), "utf8"));
const versionToken = `_${packageJson.version}_`;
const installers = [
  { directory: "nsis", extension: ".exe", name: "TM Player.EXE" },
  { directory: "msi", extension: ".msi", name: "TM Player.MSI" },
];

for (const installer of installers) {
  const directory = join(bundleDirectory, installer.directory);
  let entries;

  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") continue;
    throw error;
  }

  const destination = join(directory, installer.name);
  const destinationKey = destination.toLowerCase();
  const sources = entries
    .filter((entry) => entry.isFile() && extname(entry.name).toLowerCase() === installer.extension)
    .map((entry) => ({ name: entry.name, path: join(directory, entry.name) }))
    .filter((entry) => entry.path.toLowerCase() !== destinationKey);

  if (sources.length === 0) continue;

  let selected;
  if (sources.length === 1) {
    selected = sources[0];
  } else {
    const versionMatches = sources.filter((entry) => entry.name.includes(versionToken));
    const candidates = versionMatches.length > 0 ? versionMatches : sources;
    const withMtime = await Promise.all(
      candidates.map(async (entry) => ({
        ...entry,
        mtimeMs: (await stat(entry.path)).mtimeMs,
      })),
    );
    withMtime.sort((left, right) => right.mtimeMs - left.mtimeMs);
    selected = withMtime[0];
  }

  await copyFile(selected.path, destination);
  console.log(`Created ${destination}`);
}
