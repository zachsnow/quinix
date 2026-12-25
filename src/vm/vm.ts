import { logger } from "@/lib/logger";
import { Address, Immediate, Memory } from "@/lib/types";
import { release } from "@/lib/util";
import { Compiler } from "@/lowlevel/compiler";
import { Instruction, Operation, Program, Register } from "./instructions";
import type { MMU } from "./mmu";
import {
  AccessFlags, ListPageTablePeripheral
} from "./mmu";
import type { PeripheralMapping } from "./peripherals";
import { Peripheral } from "./peripherals";

const log = logger("vm");

// Float conversion helpers using typed arrays for bit reinterpretation
const floatBuffer = new ArrayBuffer(4);
const floatIntView = new Uint32Array(floatBuffer);
const floatFloatView = new Float32Array(floatBuffer);

function intToFloat(i: number): number {
  floatIntView[0] = i >>> 0;
  return floatFloatView[0];
}

function floatToInt(f: number): number {
  floatFloatView[0] = f;
  return floatIntView[0];
}

/**
 * FTOI semantics: truncate toward zero; negative results are two's
 * complement (so in-range values work for both signed and unsigned use).
 * Out-of-range values saturate: >= 2^32 - 1 (and +Infinity) gives
 * 0xFFFFFFFF, <= -2^31 (and -Infinity) gives 0x80000000. NaN gives 0.
 */
function floatToTruncatedInt(f: number): number {
  if (f !== f) {
    return 0;
  }
  if (f >= 0xFFFFFFFF) {
    return 0xFFFFFFFF;
  }
  if (f <= -0x80000000) {
    return 0x80000000;
  }
  return Math.trunc(f) >>> 0;
}

type Registers = Uint32Array;

/**
 * Records statistics about a running VM.
 */
class Stats {
  public cycles = 0;
  public steps = 0;
  public interruptsHandled = 0;
  public interruptsIgnored = 0;

  public start?: Date;
  public stop?: Date;

  public reset() {
    this.cycles = 0;
    this.steps = 0;
    this.interruptsHandled = 0;
    this.interruptsIgnored = 0;
    this.start = undefined;
    this.stop = undefined;
  }

  public get seconds() {
    return (+(this.stop ?? 0) - +(this.start ?? 0)) / 1000;
  }

  public toString(): string {
    return [
      ["cycles", this.cycles],
      ["cycles per second", this.cycles / this.seconds],
      ["steps", this.steps],
      ["interrupts handled", this.interruptsHandled],
      ["interrupts ignored", this.interruptsIgnored],
    ]
      .map(([stat, v]) => {
        return `${stat}: ${v}`;
      })
      .join("\n");
  }
}

class State {
  public registers: Registers;

  public killed: boolean = false;
  public waiting: boolean = false;
  public faulting: boolean = false;

  constructor() {
    this.registers = new Uint32Array(Register.REGISTER_COUNT);
  }

  public reset() {
    this.registers.fill(0x00000000);
    this.killed = false;
    this.waiting = false;
    this.faulting = false;
  }

  public toString(count: number = 8) {
    const display = (r: Register, value: number) => {
      return `${Register.toString(r)}: ${Immediate.toString(value, 2)}`;
    };
    const genericRegisters = Array.from(this.registers)
      .map((value, r) => {
        if (r < count || Compiler.ReservedRegisters.indexOf(r) !== -1) {
          return display(r, value);
        }
      })
      .filter((r) => !!r)
      .join(" ");
    const ip = display(Register.IP, this.registers[Register.IP]);

    return ["[", genericRegisters, ip, "]"].join(" ");
  }
}

type BreakpointType = "execute" | "read" | "write";
type Breakpoint = {
  address: Address;
  type: BreakpointType;
};

type WatchpointType = "read" | "write" | "all";
type WatchpointCallback = (address: Address, value: number, oldValue: number) => void;
type Watchpoint = {
  low: Address;      // Start of physical address range (inclusive)
  high: Address;     // End of range (exclusive)
  type: WatchpointType;
  callback?: WatchpointCallback;
};

/**
 * Interface for an interactive debugger.
 */
interface IDebugger {
  start(): Promise<VMResult | undefined>;
}

/**
 * Factory function to create a debugger instance.
 */
type DebuggerFactory = (vm: VM, state: State, memory: Memory) => IDebugger;

type VMOptions = {
  size?: number;
  peripheralFrequency?: number;
  peripherals?: Peripheral[];
  debug?: boolean;
  enableMmu?: boolean;  // Enable MMU with identity mapping
  mmuPages?: number;    // Number of pages to split memory into (default: 1)
  breakpoints?: Breakpoint[];
  watchpoints?: Watchpoint[];
  cycles?: number;
  debuggerFactory?: DebuggerFactory;
};

type Interrupt = number;
namespace Interrupt {
  export const RETURN = 0x0;
  export const FAULT = 0x1;
}

type FaultReason = number;
namespace FaultReason {
  export const INVALID_INSTRUCTION = 0x01;
  export const UNIMPLEMENTED_INSTRUCTION = 0x02;
  export const MEMORY_FAULT = 0x03;
  export const OUT_OF_BOUNDS = 0x04;
  export const INVALID_INTERRUPT = 0x05;
  export const PRIVILEGED_INSTRUCTION = 0x06;
}

type PeripheralAddressMap = { [address: number]: PeripheralMapping };

type VMResult = number;
type VMStepResult = "halt" | "wait" | "continue" | "break";

class VM {
  public readonly stats: Stats = new Stats();

  // Interrupt table layout @ 0x0000:
  //  byte: enabled
  //  byte: handler entries address
  //  byte: r0 -- stored register
  //  ...
  //  byte: rn -- stored register
  //  byte: fault reason
  //  byte: handler entry count
  //  byte: handler entry 0 address
  //  ...
  //  byte: handler entry n address
  private readonly INTERRUPT_TABLE_ENABLED_ADDR: Address = 0x0000;
  private readonly INTERRUPT_TABLE_ENTRIES_ADDR_ADDR: Address = 0x0001;
  private readonly INTERRUPT_TABLE_REGISTERS_ADDR: Address = 0x0002;
  private readonly INTERRUPT_TABLE_FAULT_REASON_ADDR: Address =
    Register.REGISTER_COUNT + 0x2;
  private readonly INTERRUPT_TABLE_COUNT_ADDR: Address =
    Register.REGISTER_COUNT + 0x3;
  private readonly INTERRUPT_TABLE_ENTRIES_ADDR: Address =
    this.INTERRUPT_TABLE_COUNT_ADDR + 0x1;

  // Interrupt handler code @ 0x0100:
  //  byte: handler 1 code
  //  ...
  //  byte: handler 2 code
  //  ...
  private readonly INTERRUPT_HANDLERS_ADDR: Address = 0x0100;

  // Peripheral table layout @ 0x0200:
  //  byte: entry count
  //  byte: entry 1 identifier
  //  byte: entry 1 address
  //  ...
  //  byte: entry n identifier
  //  byte: entry n address
  private readonly PERIPHERAL_TABLE_COUNT_ADDR: Address = 0x0200;
  private readonly PERIPHERAL_TABLE_ENTRIES_ADDR: Address = 0x201;

  // Peripheral mappings.
  private readonly PERIPHERAL_MEMORY_BASE_ADDR: Address = 0x0300;
  private peripheralMemoryEndAddr: Address = 0x0300;

  public static readonly PROGRAM_ADDR = 0x1000;

  private readonly DEFAULT_PERIPHERAL_FREQUENCY = 10000;
  private peripheralFrequency: number;
  private peripherals: Peripheral[] = [];
  private mappedPeripherals: PeripheralMapping[] = [];
  private peripheralAddresses: PeripheralAddressMap = {};

  // Memory.
  public static readonly DEFAULT_MEMORY_SIZE = 0x00400000; // 4MB
  private readonly memorySize: number;
  private readonly memory: Memory;

  // MMU.
  private mmu: Peripheral & MMU;

  // Register state.
  private readonly state: State;

  private maxCycles?: number;

  // Breakpoint addresses.
  private breakpointAddresses: { [address: number]: Breakpoint } = {};
  private debugger?: IDebugger;
  private debuggerFactory?: DebuggerFactory;

  // Watchpoints (physical address ranges).
  private watchpoints: Watchpoint[] = [];

  public constructor(options?: VMOptions) {
    options = options || {};

    // Configure memory.
    this.memorySize = options.size ?? VM.DEFAULT_MEMORY_SIZE;
    this.state = new State();
    this.memory = new Memory(this.memorySize);

    // Default MMU.
    const mmu = new ListPageTablePeripheral(this.memory);
    this.mmu = mmu;

    // Peripherals. Always include the MMU so it can receive notify calls.
    this.peripherals = options.peripherals ? [...options.peripherals, mmu] : [mmu];

    // Peripheral frequency.
    this.peripheralFrequency =
      options.peripheralFrequency ?? this.DEFAULT_PERIPHERAL_FREQUENCY;

    // Debugger factory for breakpoint support.
    this.debuggerFactory = options.debuggerFactory;

    // Breakpoints (just records whether to break on a particular *virtual* address, for now).
    (options.breakpoints || []).forEach((breakpoint) => {
      this.breakpointAddresses[breakpoint.address] = breakpoint;
    });

    // Watchpoints (physical address ranges).
    this.watchpoints = options.watchpoints || [];
    this.maxCycles = options.cycles;
    this.enableMmuOnStart = options.enableMmu ?? false;
    this.mmuPageCount = options.mmuPages ?? 1;
  }

  private enableMmuOnStart: boolean;
  private mmuPageCount: number;

  private critical(message: string): never {
    throw new Error(`vm: critical fault: ${message}`);
  }

  /**
   * Whether the program has mapped a fault handler.
   */
  private get isFaultMapped(): boolean {
    return (
      Interrupt.FAULT <= this.memory[this.INTERRUPT_TABLE_COUNT_ADDR] &&
      this.memory[this.INTERRUPT_TABLE_ENTRIES_ADDR + Interrupt.FAULT] !== 0x0
    );
  }

  public fault(reason: FaultReason, message: string): void {
    console.error(`[FAULT] ${message}`);
    log.debug(`[FAULT] ${message}`);

    if (this.state.faulting) {
      throw new Error(`fault: double fault: ${message}`);
    }

    // Without a mapped fault handler the machine cannot continue.
    if (!this.isFaultMapped) {
      throw new Error(`fault: unhandled fault: ${message}`);
    }

    this.state.faulting = true;
    this.memory[this.INTERRUPT_TABLE_FAULT_REASON_ADDR] = reason;
    // Faults don't advance IP - we want to save the faulting instruction's address
    if (!this.prepareInterrupt(Interrupt.FAULT, false)) {
      throw new Error(`fault: unhandled fault: ${message}`);
    }
  }

  private reset() {
    this.stats.reset();
    this.state.reset();
    this.memory.fill(Operation.HALT);
  }

  private loadPeripherals() {
    this.mappedPeripherals = [];
    this.peripheralAddresses = {};

    let baseAddress = this.PERIPHERAL_MEMORY_BASE_ADDR;

    const peripheralsByIdentifier: { [identifier: number]: Peripheral } = {};

    this.peripherals.forEach((peripheral, i) => {
      // Validate no overlapping peripherals.
      const existingPeripheral = peripheralsByIdentifier[peripheral.identifier];
      if (existingPeripheral !== undefined) {
        throw new Error(
          `peripheral identifier ${peripheral.identifier} (${peripheral.name}) already mapped to ${existingPeripheral.name}`
        );
      }

      // Update peripheral table.
      const tableAddress = this.PERIPHERAL_TABLE_ENTRIES_ADDR + 2 * i;
      this.memory[tableAddress] = peripheral.identifier;
      this.memory[tableAddress + 1] = baseAddress;

      // Update the mapping table.
      const peripheralSize = peripheral.io + peripheral.shared;
      if (baseAddress + peripheralSize > VM.PROGRAM_ADDR) {
        throw new Error(
          `peripheral ${peripheral.name} does not fit in peripheral memory (${Address.toString(baseAddress + peripheralSize)} > ${Address.toString(VM.PROGRAM_ADDR)})`
        );
      }
      const mapping = {
        peripheral,
        base: baseAddress,
        view: this.memory.createView(baseAddress, peripheralSize),
      };

      // Map each io address to the peripheral.
      this.mappedPeripherals.push(mapping);
      for (let i = 0; i < peripheral.io; i++) {
        this.peripheralAddresses[baseAddress + i] = mapping;
      }

      peripheral.map(this, mapping);

      baseAddress += peripheralSize;
    });

    this.peripheralMemoryEndAddr = baseAddress;
    this.memory[this.PERIPHERAL_TABLE_COUNT_ADDR] = this.peripherals.length;

    this.showPeripherals();
  }

  private unloadPeripherals() {
    this.peripherals.forEach((peripheral) => {
      peripheral.unmap();
    });
  }

  private showPeripherals() {
    log.debug(`peripheral table:`);

    const countAddress = this.PERIPHERAL_TABLE_COUNT_ADDR;
    log.debug(
      `${Immediate.toString(countAddress)}: ${Immediate.toString(
        this.memory[countAddress]
      )}`
    );

    this.peripherals.forEach((peripheral, i) => {
      const tableAddress = this.PERIPHERAL_TABLE_ENTRIES_ADDR + 2 * i;
      log.debug(
        `${Immediate.toString(tableAddress)}: ${Immediate.toString(
          this.memory[tableAddress]
        )} (${peripheral.name})`
      );
      log.debug(
        `${Immediate.toString(tableAddress + 1)}: ${Immediate.toString(
          this.memory[tableAddress + 1]
        )}`
      );
    });
  }

  private loadInterrupts() {
    let maxInterrupt = 0;

    let handlerAddress = this.INTERRUPT_HANDLERS_ADDR;
    const mappedInterrupts: { [interrupt: number]: Peripheral } = {};

    // Mark the start of the interrupt handler entries table at a known location so it's
    // easy to reference.
    this.memory[this.INTERRUPT_TABLE_ENTRIES_ADDR_ADDR] =
      this.INTERRUPT_TABLE_ENTRIES_ADDR;

    // Auto-map peripherals.
    this.mappedPeripherals.forEach((mapping) => {
      // Not all peripherals map an interrupt.
      const peripheral = mapping.peripheral;
      const interrupt = peripheral.interrupt;
      if (interrupt === Interrupt.RETURN) {
        return;
      }

      // Check for multiply-mapped interrupts.
      const existingPeripheral = mappedInterrupts[interrupt];
      if (existingPeripheral !== undefined) {
        throw new Error(
          `peripheral interrupt ${interrupt} (${peripheral.name}) already mapped to ${existingPeripheral.name}`
        );
      }

      // Some peripherals map an interrupt, but do not provide a handler.
      const instructions = peripheral.interruptHandler;
      if (instructions.length) {
        // Write instructions at handler address.
        const baseHandlerAddress = handlerAddress;
        instructions.forEach((i) => {
          this.memory[handlerAddress] = i.encode();
          handlerAddress += 1;
        });

        // Map handler address.
        this.memory[this.INTERRUPT_TABLE_ENTRIES_ADDR + interrupt] =
          baseHandlerAddress;
      }

      maxInterrupt = Math.max(maxInterrupt, interrupt);
    });

    // Write handlers.
    this.memory[this.INTERRUPT_TABLE_COUNT_ADDR] = maxInterrupt;

    // Enable interrupts.
    this.memory[this.INTERRUPT_TABLE_ENABLED_ADDR] = 0x1;

    this.showInterrupts(
      this.memory.createView(
        this.INTERRUPT_HANDLERS_ADDR,
        handlerAddress - this.INTERRUPT_HANDLERS_ADDR
      )
    );
  }

  private showInterrupts(handlerCode: Memory) {
    log.debug(`interrupt table:`);

    const enabledAddr = this.INTERRUPT_TABLE_ENABLED_ADDR;
    const enabled = this.memory[enabledAddr];
    log.debug(
      `${Immediate.toString(enabledAddr)}: ${Immediate.toString(enabled)}`
    );

    const countAddress = this.INTERRUPT_TABLE_COUNT_ADDR;
    let handlerCount = this.memory[countAddress];

    log.debug(
      `${Immediate.toString(countAddress)}: ${Immediate.toString(handlerCount)}`
    );
    for (let i = 0; i <= handlerCount; i++) {
      log.debug(
        `${Immediate.toString(
          this.INTERRUPT_TABLE_ENTRIES_ADDR + i
        )}: ${Immediate.toString(
          this.memory[this.INTERRUPT_TABLE_ENTRIES_ADDR + i]
        )}`
      );
    }

    const program = Program.decode(handlerCode);
    log.debug(
      `interrupt code:\n${program.toString(this.INTERRUPT_HANDLERS_ADDR)}\n`
    );
  }

  private loadProgram(program: Uint32Array) {
    if (VM.PROGRAM_ADDR + program.length > this.memorySize) {
      throw new Error(
        `program does not fit in memory: ${program.length} words at ${Address.toString(VM.PROGRAM_ADDR)}, memory size ${this.memorySize} words`
      );
    }
    this.memory.set(program, VM.PROGRAM_ADDR);
    this.state.registers[Register.IP] = VM.PROGRAM_ADDR;
  }

  /**
   * The size of physical memory, in words.
   */
  public get physicalMemorySize(): number {
    return this.memorySize;
  }

  public dump(address: Address, length: number) {
    return this.memory.createView(address, length);
  }

  /**
   * Write a value to memory and trigger peripheral notify if applicable.
   * Used for testing and debugging.
   */
  public poke(address: Address, value: number): void {
    this.memory[address] = value;

    // Check if this address belongs to a peripheral's IO region
    const peripheralMapping = this.peripheralAddresses[address];
    if (peripheralMapping) {
      peripheralMapping.peripheral.notify(address - peripheralMapping.base);
    }
  }

  /**
   * Translate a virtual address through the current MMU state without
   * faulting. Returns `undefined` if the address is not mapped with (a
   * superset of) `flags`; returns the address unchanged when the MMU is
   * disabled (e.g. inside an interrupt handler). For debuggers and tools.
   */
  public translate(
    address: Address,
    flags: AccessFlags = AccessFlags.Present
  ): Address | undefined {
    return this.mmu.translate(address, flags);
  }

  /**
   * Add a breakpoint at runtime.
   */
  public addBreakpoint(breakpoint: Breakpoint): void {
    this.breakpointAddresses[breakpoint.address] = breakpoint;
  }

  /**
   * Remove a breakpoint at runtime.
   */
  public removeBreakpoint(address: Address): void {
    delete this.breakpointAddresses[address];
  }

  /**
   * Add a watchpoint at runtime.
   */
  public addWatchpoint(watchpoint: Watchpoint): void {
    this.watchpoints.push(watchpoint);
  }

  /**
   * Clear all watchpoints.
   */
  public clearWatchpoints(): void {
    this.watchpoints = [];
  }

  /**
   * Check watchpoints for a memory access.
   * @param address Physical address being accessed
   * @param oldValue Previous value at address (for writes)
   * @param accessType Whether this is a read or write
   */
  private checkWatchpoint(
    address: Address,
    oldValue: number,
    accessType: "read" | "write" = "write"
  ): void {
    const value = this.memory[address];

    for (const wp of this.watchpoints) {
      if (address >= wp.low && address < wp.high) {
        if (wp.type === accessType || wp.type === "all") {
          if (wp.callback) {
            wp.callback(address, value, oldValue);
          } else {
            log.debug(
              `[WATCH] ${accessType} ${Address.toString(address)}: ` +
              `${Immediate.toString(oldValue)} -> ${Immediate.toString(value)}`
            );
          }
        }
      }
    }
  }

  /**
   * Kill the machine.
   */
  public kill(): void {
    this.state.killed = true;
  }

  /**
   * Enable MMU with an identity mapping (virtual = physical) for the entire
   * memory space. Useful for benchmarking MMU overhead.
   */
  public enableMmuIdentity(): void {
    const pageCount = this.mmuPageCount;
    const pageSize = Math.floor(this.memorySize / pageCount);

    // Use the reserved area between the interrupt table and the interrupt
    // handler code (0x0080 - 0x00FF) for the page table.
    const pageTableBase = 0x0080;
    const pageTableSize = 1 + pageCount * 4;
    const maxPages = Math.floor((this.INTERRUPT_HANDLERS_ADDR - pageTableBase - 1) / 4);
    if (pageTableBase + pageTableSize > this.INTERRUPT_HANDLERS_ADDR) {
      throw new Error(`Too many MMU pages: ${pageCount} (max ${maxPages})`);
    }

    // Set up page entries mapping memory as identity
    this.memory[pageTableBase] = pageCount;
    const flags = AccessFlags.Present | AccessFlags.Read | AccessFlags.Write | AccessFlags.Execute;

    for (let i = 0; i < pageCount; i++) {
      const base = pageTableBase + 1 + i * 4;
      const addr = i * pageSize;
      this.memory[base + 0] = addr;  // virtual address
      this.memory[base + 1] = addr;  // physical address (identity)
      this.memory[base + 2] = i === pageCount - 1 ? this.memorySize - addr : pageSize;
      this.memory[base + 3] = flags;
    }

    // Find the MMU peripheral and configure it
    const mmuMapping = this.mappedPeripherals.find(m => m.peripheral === this.mmu);
    if (mmuMapping) {
      // Write the page table base address to the MMU's IO register
      mmuMapping.view[0] = pageTableBase;
      this.mmu.notify(0);
    }

    this.mmu.enable();
  }

  /**
   * Runs the given program and returns a promise that resolves
   * to the execution result (that is, `r0` when `halt` is executed).
   *
   * @param program the program to run.
   */
  public async run(program: Uint32Array): Promise<VMResult> {
    // Reset registers and memory, statistics, etc.
    this.reset();

    // Load and map peripherals.
    this.loadPeripherals();

    // Load interrupts.
    this.loadInterrupts();

    // Load program.
    this.loadProgram(program);

    // Enable MMU if requested.
    if (this.enableMmuOnStart) {
      this.enableMmuIdentity();
    }

    // Step the machine until we halt.
    try {
      // NOTE: we *must* block here with `await` or our finally
      // will run before we've waited for execution to complete.
      this.stats.start = new Date();
      const r = await this.execute();
      this.stats.stop = new Date();
      return r;
    } finally {
      // Unmap.
      this.unloadPeripherals();
    }
  }

  /**
   * Triggers an interrupt on the machine. Returns a promise
   * that will resolve when the machine returns from the interrupt.
   *
   * @param interrupt the interrupt to trigger.
   */
  public interrupt(interrupt: Interrupt): boolean {
    if (interrupt === Interrupt.RETURN) {
      this.critical(`invalid interrupt: ${Immediate.toString(interrupt, 1)}`);
    }

    // External interrupts don't advance IP - the IP is already at the
    // instruction that should execute after the interrupt returns. (When
    // waiting, `wait` has already advanced IP past itself.)
    if (this.prepareInterrupt(interrupt, false)) {
      // If we were waiting, the dispatched interrupt wakes the machine.
      if (this.state.waiting) {
        this.state.waiting = false;
        log.debug(
          `resuming due to interrupt ${Immediate.toString(interrupt, 1)}...`
        );
      }
      return true;
    }
    return false;
  }

  /**
   * Whether any register operand used by `operation` names a register that
   * does not exist (> ip). Unused operand fields are ignored.
   */
  private static usesInvalidRegister(
    operation: Operation,
    dr: number,
    sr0: number,
    sr1: number
  ): boolean {
    const spec = Operation.specifications[operation];
    return (
      (spec.d && dr > Register.IP) ||
      (spec.s0 && sr0 > Register.IP) ||
      (spec.s1 && sr1 > Register.IP)
    );
  }

  private tickPeripherals(): void {
    const cycles = this.stats.cycles;
    for (const mapping of this.mappedPeripherals) {
      mapping.peripheral.tick?.(cycles);
    }
  }

  /**
   * Resumes execution.
   */
  private async execute(): Promise<VMResult> {
    while (true) {
      if (this.state.waiting) {
        // Advance virtual time and tick peripherals. Cycle-based
        // interrupts (timer) fire via tick(); async interrupts
        // (keyboard) fire during the release() yield. Either clears
        // `waiting` when the interrupt is dispatched.
        this.stats.cycles += this.peripheralFrequency;
        if (this.maxCycles !== undefined && this.stats.cycles >= this.maxCycles) {
          this.critical(`exceeded max cycles ${this.maxCycles}`);
        }
        this.tickPeripherals();
        await release();
        if (this.state.killed) {
          log.debug(`killed`);
          return -1;
        }
        continue;
      }

      // Pause each step at the peripheral frequency to allow them to run.
      const result = this.step(this.peripheralFrequency);
      this.stats.steps++;

      switch (result) {
        case "continue":
          // Tick cycle-based peripherals before yielding.
          this.tickPeripherals();
          await release();
          break;

        case "break":
          // When the debugger completes, either it is either by `continue` or by `quit`.
          // (To step through the code, it synchronously invokes `step`). If it continues,
          // it resolves to `undefined` and we carry on executing. If it quits,
          // it resolves to a number that we should treat as the machine halting with.
          const debugResult = await this.breakpoint(
            this.state.registers[Register.IP]
          );
          if (debugResult !== undefined) {
            log.debug(`quit: ${Immediate.toString(debugResult)}`);
            return debugResult;
          }
          break;

        case "wait":
          // `wait` halts until the next interrupt is dispatched, then
          // continues at the following instruction. Advance IP past the
          // `wait` so that the interrupt saves (and returns to) the next
          // instruction; the top of the loop idles while `waiting` is set.
          this.state.registers[Register.IP]++;
          this.state.waiting = true;
          break;

        case "halt":
          return this.state.registers[Register.R0];
      }

      if (this.state.killed) {
        log.debug(`killed`);
        return -1;
      }
    }
  }

  private interruptStore(): void {
    const base = this.INTERRUPT_TABLE_REGISTERS_ADDR;
    for (let i = 0; i < Register.REGISTER_COUNT; i++) {
      this.memory[base + i] = this.state.registers[i];
    }
  }

  private interruptRestore(): void {
    const base = this.INTERRUPT_TABLE_REGISTERS_ADDR;
    for (let i = 0; i < Register.REGISTER_COUNT; i++) {
      this.state.registers[i] = this.memory[base + i];
      this.memory[base + i] = 0;
    }
  }

  /**
   * Prepares the machine to handle the given interrupt. Returns `true` if
   * the interrupt is mapped, and the machine's state is updated. Otherwise,
   * returns `false`, and the machine's state remains unchanged.
   *
   * @param interrupt the interrupt to prepare to handle.
   * @param advanceIp if true, advance IP before saving (for software interrupts
   *                  triggered by INT instruction to skip past it on return).
   *                  For external interrupts (timer), this should be false.
   */
  private prepareInterrupt(interrupt: Interrupt, advanceIp: boolean = true): boolean {
    // Special cases.
    if (interrupt === Interrupt.RETURN) {
      log.debug(`interrupt 0x0: return`);

      // Restore registers, including `ip`.
      this.interruptRestore();

      // A successful return clears the faulting flag because either
      // we are returning from the fault handler, or we weren't faulting
      // in the first place.
      this.state.faulting = false;

      // If we restored an `ip` of 0 we performed an invalid return,
      // bail out.
      if (!this.state.registers[Register.IP]) {
        this.fault(FaultReason.INVALID_INTERRUPT, `invalid interrupt return`);
        return true;
      }

      // Re-enable interrupts.
      this.memory[this.INTERRUPT_TABLE_ENABLED_ADDR] = 0x1;

      // Re-enable MMU.
      this.mmu.enable();

      return true;
    }

    // Check if interrupts are masked. Only FAULT can bypass the mask.
    const isMasked = !this.memory[this.INTERRUPT_TABLE_ENABLED_ADDR];
    if (isMasked && interrupt !== Interrupt.FAULT) {
      this.stats.interruptsIgnored++;
      log.debug(
        `interrupt ${Immediate.toString(interrupt)}: interrupts disabled`
      );
      return false;
    }

    // Find the handler.
    const handlerCount = this.memory[this.INTERRUPT_TABLE_COUNT_ADDR];
    if (interrupt > handlerCount) {
      this.fault(
        FaultReason.INVALID_INTERRUPT,
        `invalid interrupt ${Immediate.toString(
          interrupt
        )} (${handlerCount} mapped)`
      );
      return true;
    }

    // Load handler address; a 0x0 indicates that the interrupt handler
    // is not currently mapped and should be ignored.
    const handler = this.memory[this.INTERRUPT_TABLE_ENTRIES_ADDR + interrupt];
    if (handler === 0x0) {
      this.stats.interruptsIgnored++;
      log.debug(
        `interrupt ${Immediate.toString(
          interrupt
        )}: handler not mapped at address ${Immediate.toString(
          this.INTERRUPT_TABLE_ENTRIES_ADDR + interrupt
        )}`
      );
      return false;
    }

    // Disable MMU.
    this.mmu.disable();

    // Disable interrupts.
    this.memory[this.INTERRUPT_TABLE_ENABLED_ADDR] = 0x0;

    // For software interrupts (INT instruction), advance IP so we save the
    // *next* instruction and don't re-execute the INT on return.
    // For external interrupts (timer), IP is already at the next instruction.
    if (advanceIp) {
      this.state.registers[Register.IP]++;
    }

    // Store state. If an interrupt handler is interrupted by fault, we *replace* it with
    // the fault handler, but we do not store the state. When the fault
    // handler returns, it returns as though from the replaced handler.
    //
    // This means that faults that occur in an interrupt handler "cancel" the rest of
    // the interrupt handler.
    //
    // The only time we skip storing the interrupt state is when we were masked,
    // as that means we are in the process of handling a double fault and we want
    // the next interrupt return to return to the location when the *original* interrupt
    // was triggered.
    if (!isMasked) {
      this.interruptStore();
    }

    // Jump to register.
    this.state.registers[Register.IP] = handler;

    this.stats.interruptsHandled++;

    return true;
  }

  private async breakpoint(
    virtualAddress: Address
  ): Promise<VMResult | undefined> {
    // Already stepping through the code.
    if (this.debugger || !this.debuggerFactory) {
      return;
    }


    log.debug(`breakpoint ${Immediate.toString(virtualAddress)}`);
    try {
      log.debug("starting debugger...");
      this.debugger = this.debuggerFactory(this, this.state, this.memory);
      return await this.debugger.start();
    } finally {
      this.debugger = undefined;
    }
  }

  /**
   * Run the machine synchronously.
   *
   * @param cycles maximum number of cycles to execute.
   */
  public step(cycles?: number): VMStepResult {
    const state = this.state;
    const registers = this.state.registers;
    const memory = this.memory;
    const mmu = this.mmu;
    const peripheralAddresses = this.peripheralAddresses;
    const peripheralBase = this.PERIPHERAL_MEMORY_BASE_ADDR;
    const peripheralEnd = this.peripheralMemoryEndAddr;
    const memorySize = this.memorySize;
    const verbose = log.isVerbose;

    // Instructions retired this step; added to `stats.cycles` on exit, and
    // before notifying a peripheral (which may depend on the current time).
    let stepCycles = 0;
    let syncedCycles = 0;
    const remainingCycles = this.maxCycles !== undefined
      ? this.maxCycles - this.stats.cycles
      : Infinity;
    const stepLimit = Math.min(cycles ?? Infinity, remainingCycles);

    // Cache whether we have breakpoints/watchpoints to avoid checks when empty.
    // Without a debugger to stop in, breakpoints are ignored.
    const hasBreakpoints = this.debuggerFactory !== undefined &&
      Object.keys(this.breakpointAddresses).length > 0;
    const hasWatchpoints = this.watchpoints.length > 0;

    // All exits from the loop `break execution` so that cycles are synced.
    let result: VMStepResult = "continue";
    execution: while (true) {
      // Fetch the instruction.
      let virtualIp = registers[Register.IP];

      // Check breakpoints only if any are set
      if (
        hasBreakpoints &&
        this.breakpointAddresses[virtualIp]?.type === "execute" &&
        !this.debugger
      ) {
        result = "break"; break execution;
      }

      // Translate the virtual address to a physical address.
      let physicalIp = mmu.translate(virtualIp, AccessFlags.Execute);
      if (physicalIp === undefined) {
        this.fault(
          FaultReason.MEMORY_FAULT,
          `memory fault: ${Address.toString(
            virtualIp
          )} not executable fetching instruction`
        );
        break execution;
      }

      // The physical address must fit within the constraints of "physical" memory.
      if (physicalIp >= memorySize) {
        this.fault(
          FaultReason.OUT_OF_BOUNDS,
          `memory fault: ${Address.toString(
            physicalIp
          )} out of bounds fetching instruction`
        );
        break execution;
      }

      // Fetch and decode instruction inline (avoid object allocation)
      const encoded = memory[physicalIp];
      const operation = (encoded >>> 24) & 0xff;

      // Invalid instruction check
      if (!Operation.isValid(operation)) {
        this.fault(
          FaultReason.INVALID_INSTRUCTION,
          `${Address.toString(virtualIp)}: invalid instruction: ${Immediate.toString(encoded)}`
        );
        break execution;
      }

      // Inline decode - extract register fields directly
      const dr = (encoded >>> 16) & 0xff;
      const sr0 = (encoded >>> 8) & 0xff;
      const sr1 = encoded & 0xff;

      // Register fields are 8 bits but only r0-r63 and ip (64) exist. Adding
      // 63 maps valid indices 0-64 to 63-127 and invalid indices 65-255 to
      // 128-318, so a single mask test of bits 7-8 checks all three fields.
      // Only operand fields the operation actually uses are validated.
      if (
        ((dr + 63) | (sr0 + 63) | (sr1 + 63)) & 0x180 &&
        VM.usesInvalidRegister(operation, dr, sr0, sr1)
      ) {
        this.fault(
          FaultReason.INVALID_INSTRUCTION,
          `${Address.toString(virtualIp)}: invalid register in instruction: ${Immediate.toString(encoded)}`
        );
        break execution;
      }

      if (verbose) {
        log.debug(`${state}: ${Immediate.toString(encoded)}: op=${operation} dr=${dr} sr0=${sr0} sr1=${sr1}`);
      }

      // By default we advance by 1; constants, jumps, and interrupts change this.
      let ipOffset = 1;

      switch (operation) {
        case Operation.HALT:
          // A program running under an operating system can't stop the machine.
          if (mmu.isTranslating && this.isFaultMapped) {
            this.fault(
              FaultReason.PRIVILEGED_INSTRUCTION,
              `${Address.toString(virtualIp)}: halt while address translation is active`
            );
            break execution;
          }
          result = "halt"; break execution;

        case Operation.WAIT:
          // IP is left pointing at `wait`; `execute` advances it and
          // enters the waiting state.
          result = "wait"; break execution;

        case Operation.INT: {
          const interrupt = registers[sr0];
          const prepared = this.prepareInterrupt(interrupt);
          if (prepared) {
            // The interrupt itself takes a cycle, too.
            stepCycles++;

            // Interrupt return always continues execution (the scheduler may have
            // switched to a different task). Regular interrupts continue to execute
            // the handler.
            break execution;
          }
          break;
        }

        case Operation.LOAD: {
          const virtualAddress = registers[sr0];

          // Check for breakpoints only if any are set
          if (
            hasBreakpoints &&
            this.breakpointAddresses[virtualAddress]?.type === "read" &&
            !this.debugger
          ) {
            result = "break"; break execution;
          }

          const physicalAddress = mmu.translate(
            virtualAddress,
            AccessFlags.Read
          );
          if (physicalAddress === undefined) {
            this.fault(
              FaultReason.MEMORY_FAULT,
              `memory fault: ${Address.toString(
                virtualAddress
              )} invalid mapping reading`
            );
            break execution;
          }

          if (physicalAddress >= memorySize) {
            this.fault(
              FaultReason.OUT_OF_BOUNDS,
              `memory fault: ${Address.toString(
                physicalAddress
              )} out of bounds reading`
            );
            break execution;
          }

          const value = memory[physicalAddress];
          registers[dr] = value;

          // Check watchpoints only if any are set
          if (hasWatchpoints) {
            this.checkWatchpoint(physicalAddress, value, "read");
          }
          break;
        }
        case Operation.STORE: {
          const virtualAddress = registers[dr];

          // Check for breakpoints only if any are set
          if (
            hasBreakpoints &&
            this.breakpointAddresses[virtualAddress]?.type === "write" &&
            !this.debugger
          ) {
            result = "break"; break execution;
          }

          const physicalAddress = mmu.translate(
            virtualAddress,
            AccessFlags.Write
          );
          if (physicalAddress === undefined) {
            this.fault(
              FaultReason.MEMORY_FAULT,
              `memory fault: ${Address.toString(
                virtualAddress
              )} invalid mapping writing at IP=${Address.toString(virtualIp)}`
            );
            break execution;
          }

          if (physicalAddress >= memorySize) {
            this.fault(
              FaultReason.OUT_OF_BOUNDS,
              `memory fault: ${Address.toString(
                physicalAddress
              )} out of bounds writing`
            );
            break execution;
          }

          const oldValue = memory[physicalAddress];
          const storeValue = registers[sr0];
          memory[physicalAddress] = storeValue;

          // Check watchpoints only if any are set
          if (hasWatchpoints) {
            this.checkWatchpoint(physicalAddress, oldValue);
          }

          // Check peripheral mapping - only if address is in peripheral range.
          if (physicalAddress >= peripheralBase && physicalAddress < peripheralEnd) {
            const peripheralMapping = peripheralAddresses[physicalAddress];
            if (peripheralMapping) {
              if (verbose) {
                log.debug(`notifying peripheral ${peripheralMapping.peripheral.name}...`);
              }
              this.stats.cycles += stepCycles - syncedCycles;
              syncedCycles = stepCycles;
              peripheralMapping.peripheral.notify(
                physicalAddress - peripheralMapping.base
              );
            }
          }
          break;
        }
        case Operation.MOV:
          registers[dr] = registers[sr0];
          break;
        case Operation.CONSTANT: {
          const virtualAddress = virtualIp + 1;
          const physicalAddress = mmu.translate(
            virtualAddress,
            AccessFlags.Read
          );
          if (physicalAddress === undefined) {
            this.fault(
              FaultReason.MEMORY_FAULT,
              `memory fault: ${Address.toString(
                virtualAddress
              )} invalid mapping`
            );
            break execution;
          }

          if (physicalAddress >= memorySize) {
            this.fault(
              FaultReason.OUT_OF_BOUNDS,
              `memory fault: ${Address.toString(physicalAddress)} out of bounds`
            );
            break execution;
          }

          const constValue = memory[physicalAddress];
          registers[dr] = constValue;
          if (verbose) {
            log.debug(
              `${state.toString()}: ${Immediate.toString(
                constValue
              )}: ${Immediate.toString(constValue)}`
            );
          }

          ipOffset = 2;
          break;
        }

        case Operation.ADD:
          registers[dr] =
            (registers[sr0] + registers[sr1]) >>> 0;
          break;
        case Operation.SUB:
          registers[dr] =
            (registers[sr0] - registers[sr1]) >>> 0;
          break;
        case Operation.MUL:
          registers[dr] =
            Math.imul(registers[sr0], registers[sr1]) >>> 0;
          break;
        // Division semantics (DIV, MOD, SDIV, SMOD): division by zero does
        // not fault and produces 0 (x/0 is +/-Infinity or NaN, both of which
        // `>>> 0` maps to 0). Quotients truncate toward zero. SDIV of
        // INT_MIN by -1 wraps to INT_MIN; SMOD takes the sign of the dividend.
        case Operation.DIV:
          registers[dr] =
            (registers[sr0] / registers[sr1]) >>> 0;
          break;
        case Operation.MOD:
          registers[dr] =
            (registers[sr0] % registers[sr1]) >>> 0;
          break;

        case Operation.AND:
          registers[dr] =
            (registers[sr0] & registers[sr1]) >>> 0;
          break;
        case Operation.OR:
          registers[dr] =
            (registers[sr0] | registers[sr1]) >>> 0;
          break;
        case Operation.NOT:
          registers[dr] = ~registers[sr0] >>> 0;
          break;
        // Shift semantics (SHL, SHR, SAR): only the low 5 bits of the shift
        // count are used, i.e. the count is taken modulo 32.
        case Operation.SHL:
          registers[dr] =
            (registers[sr0] << (registers[sr1] & 0x1f)) >>> 0;
          break;
        case Operation.SHR:
          registers[dr] =
            registers[sr0] >>> (registers[sr1] & 0x1f);
          break;

        case Operation.EQ:
          registers[dr] =
            registers[sr0] === registers[sr1] ? 1 : 0;
          break;
        case Operation.NEQ:
          registers[dr] =
            registers[sr0] !== registers[sr1] ? 1 : 0;
          break;
        case Operation.LT:
          registers[dr] =
            (registers[sr0] >>> 0) <
              (registers[sr1] >>> 0)
              ? 1
              : 0;
          break;
        case Operation.GT:
          registers[dr] =
            (registers[sr0] >>> 0) >
              (registers[sr1] >>> 0)
              ? 1
              : 0;
          break;

        case Operation.JMP:
          registers[Register.IP] = registers[sr0];
          ipOffset = 0;
          break;
        case Operation.JZ:
          if (registers[sr0] === 0) {
            registers[Register.IP] = registers[sr1];
            ipOffset = 0;
          }
          break;
        case Operation.JNZ:
          if (registers[sr0] !== 0) {
            registers[Register.IP] = registers[sr1];
            ipOffset = 0;
          }
          break;

        case Operation.RJMP: {
          const offset = registers[sr0] | 0;
          registers[Register.IP] = (virtualIp + offset) >>> 0;
          ipOffset = 0;
          break;
        }
        case Operation.RJZ:
          if (registers[sr0] === 0) {
            const offset = registers[sr1] | 0;
            registers[Register.IP] = (virtualIp + offset) >>> 0;
            ipOffset = 0;
          }
          break;
        case Operation.RJNZ:
          if (registers[sr0] !== 0) {
            const offset = registers[sr1] | 0;
            registers[Register.IP] = (virtualIp + offset) >>> 0;
            ipOffset = 0;
          }
          break;

        case Operation.NOP:
          break;

        // Floating point arithmetic
        case Operation.FADD: {
          const a = intToFloat(registers[sr0]);
          const b = intToFloat(registers[sr1]);
          registers[dr] = floatToInt(a + b);
          break;
        }
        case Operation.FSUB: {
          const a = intToFloat(registers[sr0]);
          const b = intToFloat(registers[sr1]);
          registers[dr] = floatToInt(a - b);
          break;
        }
        case Operation.FMUL: {
          const a = intToFloat(registers[sr0]);
          const b = intToFloat(registers[sr1]);
          registers[dr] = floatToInt(a * b);
          break;
        }
        case Operation.FDIV: {
          const a = intToFloat(registers[sr0]);
          const b = intToFloat(registers[sr1]);
          registers[dr] = floatToInt(a / b);
          break;
        }

        // Floating point comparison
        case Operation.FEQ: {
          const a = intToFloat(registers[sr0]);
          const b = intToFloat(registers[sr1]);
          registers[dr] = a === b ? 1 : 0;
          break;
        }
        case Operation.FLT: {
          const a = intToFloat(registers[sr0]);
          const b = intToFloat(registers[sr1]);
          registers[dr] = a < b ? 1 : 0;
          break;
        }
        case Operation.FGT: {
          const a = intToFloat(registers[sr0]);
          const b = intToFloat(registers[sr1]);
          registers[dr] = a > b ? 1 : 0;
          break;
        }

        // Floating point conversion
        case Operation.ITOF: {
          const i = registers[sr0] | 0; // signed
          registers[dr] = floatToInt(i);
          break;
        }
        case Operation.UTOF: {
          const u = registers[sr0] >>> 0; // unsigned
          registers[dr] = floatToInt(u);
          break;
        }
        case Operation.FTOI: {
          registers[dr] = floatToTruncatedInt(intToFloat(registers[sr0]));
          break;
        }

        // Signed integer operations
        case Operation.SLT:
          registers[dr] = (registers[sr0] | 0) < (registers[sr1] | 0) ? 1 : 0;
          break;
        case Operation.SGT:
          registers[dr] = (registers[sr0] | 0) > (registers[sr1] | 0) ? 1 : 0;
          break;
        case Operation.SDIV:
          registers[dr] = ((registers[sr0] | 0) / (registers[sr1] | 0)) >>> 0;
          break;
        case Operation.SMOD:
          registers[dr] = ((registers[sr0] | 0) % (registers[sr1] | 0)) >>> 0;
          break;
        case Operation.SAR:
          registers[dr] = ((registers[sr0] | 0) >> (registers[sr1] & 0x1f)) >>> 0;
          break;

        default:
          this.fault(FaultReason.UNIMPLEMENTED_INSTRUCTION, `unimplemented instruction: ${operation}`);
          break execution;
      }

      // Advance.
      registers[Register.IP] += ipOffset;

      // Check if we have stepped the requested number of times; `stepLimit`
      // folds the per-step limit and the machine total limit into a single
      // comparison.
      stepCycles++;
      if (stepCycles >= stepLimit) {
        // Machine total limit.
        if (stepCycles >= remainingCycles) {
          this.stats.cycles += stepCycles - syncedCycles;
          this.critical(`exceeded max cycles ${this.maxCycles}`);
        }

        // Per-step limit; release so that peripherals can run.
        break execution;
      }
    }

    this.stats.cycles += stepCycles - syncedCycles;
    return result;
  }
}

export { FaultReason, State, VM };
export type {
  Breakpoint, DebuggerFactory, IDebugger, Interrupt, VMResult,
  VMStepResult, Watchpoint, WatchpointCallback, WatchpointType
};

