#! /usr/bin/env bun
/**
 * Mark files in a QFS image as executable (the kernel loader refuses to run
 * files without the EXEC flag, and `qfs create --from` doesn't set it).
 *
 * Usage: bun run image/mark-exec.ts <image> <path>...
 */
import { DIRENT_EXECUTABLE, QFSImage } from '@server/qfs';

async function main(): Promise<number> {
  const [imagePath, ...paths] = process.argv.slice(2);
  if (!imagePath || paths.length === 0) {
    console.error('Usage: mark-exec.ts <image> <path>...');
    return 1;
  }

  const image = new QFSImage(imagePath);
  await image.open();
  try {
    for (const p of paths) {
      const found = image.resolvePath(p);
      if (!found || found.slotIndex < 0) {
        console.error(`Error: '${p}' not found`);
        return 1;
      }
      image.writeDirEntryAt(found.sector, found.slotIndex, {
        ...found.entry,
        flags: found.entry.flags | DIRENT_EXECUTABLE,
      });
    }
  } finally {
    image.close();
  }
  return 0;
}

main().then((code) => process.exit(code));
