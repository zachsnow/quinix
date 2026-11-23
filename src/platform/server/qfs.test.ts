import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  QFSImage,
  QFS_MAGIC,
  QFS_VERSION,
  SECTOR_SIZE_BYTES,
  SECTOR_SIZE_WORDS,
  FAT_START_SECTOR,
  DIRENT_USED,
  writeSuperblock,
} from './qfs';

function formatImage(file: string, totalSectors: number): void {
  const fatSectors = 1;
  const rootSector = FAT_START_SECTOR + fatSectors;
  const buffer = Buffer.alloc(SECTOR_SIZE_BYTES);
  writeSuperblock(buffer, {
    magic: QFS_MAGIC,
    version: QFS_VERSION,
    sectorSize: SECTOR_SIZE_WORDS,
    totalSectors,
    fatStart: FAT_START_SECTOR,
    fatSectors,
    rootSector,
    dataStart: rootSector + 1,
    freeSectors: totalSectors - rootSector - 1,
  });
  const image = Buffer.alloc(totalSectors * SECTOR_SIZE_BYTES);
  buffer.copy(image, 0);
  fs.writeFileSync(file, image);
}

describe('QFSImage root directory', () => {
  let tempDir: string;
  let file: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qfs-test-'));
    file = path.join(tempDir, 'disk.qfs');
    formatImage(file, 64);
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('adding more files than fit in one sector extends the root chain', async () => {
    const image = new QFSImage(file);
    await image.open();
    try {
      const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'];
      for (const name of names) {
        const index = image.findFreeDirEntry();
        expect(index).not.toBeNull();
        const firstSector = image.writeFile(Buffer.from(name));
        image.setDirEntry(index!, { flags: DIRENT_USED, firstSector, size: 1, name });
      }

      const listed = image.listDirEntries().map((e) => e.entry.name);
      expect(listed).toEqual(names);

      for (const name of names) {
        const found = image.findDirEntry(name);
        expect(found).not.toBeNull();
        expect(image.readFile(found!.entry).toString()).toBe(name);
      }
      expect(image.findDirEntry('e')!.index).toBe(4);
    } finally {
      image.close();
    }
  });
});
