import { copyFile, readFile, readdir } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

const bundleDirectory = resolve("src-tauri", "target", "release", "bundle");
const { version } = JSON.parse(await readFile("package.json", "utf8"));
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
  const sources = entries
    .filter((entry) =>
      entry.isFile() &&
      entry.name.startsWith(`TM Player_${version}_`) &&
      extname(entry.name).toLowerCase() === installer.extension,
    )
    .map((entry) => join(directory, entry.name))
    .filter((source) => source !== destination);

  if (sources.length > 1) {
    throw new Error(`Expected one ${installer.extension} installer in ${directory}, found ${sources.length}.`);
  }
  if (sources.length === 0) continue;

  await copyFile(sources[0], destination);
  console.log(`Created ${destination}`);
}
