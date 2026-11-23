/**
 * Shared VM and peripheral setup for `qvm` and `qrun`.
 */
import fs from "fs";

import { Address, Memory } from "@/lib/types";
import { Compiler } from "@/lowlevel/compiler";
import {
  ClockPeripheral,
  DisplayPeripheral,
  Peripheral,
  TimerPeripheral,
} from "@/vm/peripherals";
import { Breakpoint, VM, Watchpoint } from "@/vm/vm";
import { Debugger } from "@server/debugger";
import { createFileRenderer } from "@server/file-renderer";
import {
  BlockDevicePeripheral,
  DebugBreakPeripheral,
  DebugFilePeripheral,
  DebugInputPeripheral,
  DebugOutputPeripheral,
  FileBlockStorage,
  KeypressPeripheral,
} from "@server/peripherals";
import { SECTOR_SIZE_WORDS, sectorsFromFileSize } from "@server/qfs";
import { createSDLRenderer } from "@server/sdl-renderer";

/**
 * Command line options shared by tools that run the VM.
 */
const MACHINE_OPTIONS = {
  cycles: {
    alias: "c",
    describe: "halt after number of cycles",
    type: "string" as const,
  },
  size: {
    alias: "m",
    describe: "memory size in words (e.g. 0x100000)",
    type: "string" as const,
  },
  disk: {
    alias: "d",
    describe: "QFS disk image file",
    type: "string" as const,
  },
  display: {
    alias: "D",
    describe: "enable display peripheral (WIDTHxHEIGHT, e.g. 320x200)",
    type: "string" as const,
  },
  "display-scale": {
    describe: "display window scale factor (default: 2)",
    type: "string" as const,
  },
  "display-file": {
    describe: "write display to PPM file instead of SDL window",
    type: "string" as const,
  },
  keyboard: {
    alias: "k",
    describe: "enable keyboard peripheral (requires --display)",
    type: "boolean" as const,
    default: false,
  },
};

interface MachineArguments {
  verbose: boolean;
  cycles?: string;
  size?: string;
  disk?: string;
  display?: string;
  "display-scale"?: string;
  "display-file"?: string;
  keyboard: boolean;
}

interface MachineConfig {
  /**
   * Base directory for the debug file peripheral.
   */
  fileDirectory: string;
  breakpoints?: Breakpoint[];
  watchpoints?: Watchpoint[];
}

/**
 * Thrown for invalid machine configuration; the message is user-facing.
 */
class MachineError extends Error { }

/**
 * Parses a non-negative integer option, accepting decimal or 0x-prefixed hex.
 */
function parseCount(name: string, value: string | undefined): number | undefined {
  if (value === undefined || value === "") {
    return undefined;
  }
  const n = Address.parse(value);
  if (!Number.isInteger(n) || n < 0 || !/^(0x[0-9a-fA-F]+|[0-9]+)$/.test(value.trim())) {
    throw new MachineError(`invalid --${name}: ${value}`);
  }
  return n;
}

/**
 * Creates the VM and its peripherals from the given arguments.
 */
function createMachine(
  argv: MachineArguments,
  config: MachineConfig,
): { vm: VM; cleanup: () => void } {
  const cycles = parseCount("cycles", argv.cycles);
  const size = parseCount("size", argv.size);

  if (argv.keyboard && !argv.display) {
    throw new MachineError("--keyboard requires --display");
  }

  // Block device.
  let blockDevice: BlockDevicePeripheral | undefined;
  if (argv.disk) {
    const stat = fs.statSync(argv.disk);
    const totalSectors = sectorsFromFileSize(stat.size);
    if (totalSectors < 1) {
      throw new MachineError(`disk image too small (${stat.size} bytes)`);
    }
    const storage = new FileBlockStorage(argv.disk, totalSectors, SECTOR_SIZE_WORDS);
    blockDevice = new BlockDevicePeripheral(storage, SECTOR_SIZE_WORDS);
  }

  // Keyboard (needed before the display for the key callback).
  const keypressPeripheral = argv.keyboard ? new KeypressPeripheral() : undefined;

  // Display.
  let cleanup = () => { };
  let displayPeripheral: DisplayPeripheral | undefined;
  if (argv.display) {
    const match = argv.display.match(/^(\d+)x(\d+)$/);
    if (!match) {
      throw new MachineError("display format should be WIDTHxHEIGHT (e.g. 320x200)");
    }
    const width = parseInt(match[1], 10);
    const height = parseInt(match[2], 10);

    if (argv["display-file"]) {
      const renderer = createFileRenderer(argv["display-file"]);
      displayPeripheral = new DisplayPeripheral(width, height, renderer);
    } else {
      const scale = parseCount("display-scale", argv["display-scale"]) ?? 2;
      try {
        const sdl = createSDLRenderer("Quinix Display", scale, keypressPeripheral?.onKeyState);
        cleanup = sdl.cleanup;
        displayPeripheral = new DisplayPeripheral(width, height, sdl.renderer);
      } catch (e) {
        throw new MachineError(
          `failed to initialize display: ${e}\nhint: make sure SDL2 is installed (brew install sdl2)`
        );
      }
    }
  }

  const peripherals: Peripheral[] = [
    new TimerPeripheral(),
    new ClockPeripheral(),
    new DebugBreakPeripheral(),
    new DebugOutputPeripheral(),
    new DebugInputPeripheral(),
    new DebugFilePeripheral(config.fileDirectory),
  ];
  if (displayPeripheral) {
    peripherals.push(displayPeripheral);
  }
  if (keypressPeripheral) {
    peripherals.push(keypressPeripheral);
  }
  if (blockDevice) {
    peripherals.push(blockDevice);
  }

  const vm = new VM({
    debug: argv.verbose,
    breakpoints: config.breakpoints,
    watchpoints: config.watchpoints,
    cycles,
    size,
    debuggerFactory: (vm, state, memory) => {
      return new Debugger(vm, state, memory, (address) => vm.translate(address));
    },
    peripherals,
  });

  return { vm, cleanup };
}

/**
 * Runs the given program, reporting runtime errors to stderr, and returns
 * the exit code.
 */
async function runMachine(
  vm: VM,
  cleanup: () => void,
  program: Memory,
  options: { verbose: boolean; stats?: boolean },
): Promise<number> {
  process.on("SIGINT", () => {
    vm.kill();
    cleanup();
  });

  let code: number;
  try {
    code = await vm.run(program);
    switch (code) {
      case Compiler.NULL_ERROR:
        console.error("error: NULL_ERROR");
        break;
      case Compiler.BOUNDS_ERROR:
        console.error("error: BOUNDS_ERROR");
        break;
      case Compiler.CAPACITY_ERROR:
        console.error("error: CAPACITY_ERROR");
        break;
    }
  } catch (e: any) {
    console.error(`error: ${e?.message ?? e}`);
    if (options.verbose && e?.stack) {
      console.error(e.stack);
    }
    code = -1;
  }

  if (options.stats) {
    console.info(`\nVM statistics:\n${vm.stats}`);
  }
  cleanup();
  return code;
}

export { createMachine, MACHINE_OPTIONS, MachineError, runMachine };
export type { MachineArguments };
