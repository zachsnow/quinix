# Quinix Tasks

Results of a full-repo review (2026-11-22), prioritized by impact.

- **P0**: silent miscompilation, memory-safety/isolation holes, data loss.
- **P1**: wrong behavior users can easily hit.
- **P2**: robustness, validation, spec mismatches.
- **P3**: quality, cleanup, docs.

## Cross-component order

1. C1 — restore callee-saved registers.
2. C2 — fix register leaks.
3. K1 — bounds-check user buffers in syscalls.
4. K2 — fix the user heap base.
5. C3 — array-to-slice conversion only at assignment/argument boundaries.
6. C4 — slice bounds checks.
7. V1 + K8 — fix WAIT semantics and remove the scheduler `ip+1` workaround.
8. K4, K5 — reclaim physical memory and file slots on process exit.

---

## Compiler (`src/lowlevel/`)

### P0
- [ ] **C1** Restore callee-saved registers in the function epilogue (`compiler.ts` epilogue). Test with a function using more than 31 registers.
- [ ] **C2** Free leaked registers: `&&`/`||` jump targets (`expressions.ts` logical ops), `delete`'s `emitDelete` register (`statements.ts`); fix the `ptrReg` double free in the slice delete branch. Tests with 70 `&&` operators and 65 `delete`s.
- [ ] **C3** Remove array/slice compatibility from `isUnifiableWith` (`types.ts`); allow the conversion only at top-level assignment/argument passing and emit conversion code there. Negative tests for casts, pointers (`*T[N]` vs `*T[]`), and function types.
- [ ] **C4** Bounds-check slice expressions `a[lo:hi]` (`lo <= hi <= len/capacity`).

### P1
- [ ] **C5** Key generic instantiations by fully qualified type names.
- [ ] **C6** String/array literals must not dangle when returned: emit constant literals as data, allocate/copy otherwise. Avoid per-character construction.
- [ ] **C7** Reject `delete` on fixed-size arrays.
- [ ] **C8** Give `&&` higher precedence than `||`.
- [ ] **C9** Detect duplicate declarations (functions, types, globals) during type checking, with locations; never throw `InternalError` from `get()`.
- [ ] **C10** `var a: byte[0];` must compile, not crash.

### P2
- [ ] **C11** Contextual typing for array-literal elements and both `?:` branches.
- [ ] **C12** Integer literals and `<float>` casts in float context produce float values.
- [ ] **C13** Decide alias semantics (nominal vs transparent); make code and `docs/qll.md` agree.
- [ ] **C14** Resolve type-argument parse ambiguity (`g(a < b, c > d)`).
- [ ] **C15** Reject float indices; make `SuffixExpression.assignable` honest (`f().x = 1`); stop propagating `lvalue` into call arguments.
- [ ] **C16** Error messages: keep location in `UnaryExpression.substitute`; print index type in index error; no cascading error on unary `-` of a non-number.
- [ ] **C17** Register spilling, or at least a located error on exhaustion; release loop/if jump-target registers early.

### P3
- [ ] **C18** Split `expressions.ts`; extract `emitTruthTest`; dedupe multi-word-return check and slice-shaped-struct checks.
- [ ] **C19** Remove dead code: `.unsafe`/`.notnull` tags (and shared-node mutation in `tag()`), stale `writeOnce` field names, duplicate `"!"` operator, stale `[length][data]` comments.
- [ ] **C20** Replace the `typecheck` monkey-patch with explicit `concreteType` assignment.

---

## Kernel (`kernel/`)

### P0
- [ ] **K1** Syscalls validate the entire user range (`ptr..ptr+len`) against mapped pages: READ, WRITE, `_copy_string`, slice header reads.
- [ ] **K2** User heap base must match the kernel layout; prefer the kernel providing it rather than hardcoding in two places.
- [ ] **K3** Fix path ABI: pass `(ptr, len)` or NUL-terminate in `lib::open`/`create`. Allow user code to choose OPEN mode.

### P1
- [ ] **K4** Free process physical memory and page tables on destroy; exclude the kernel boot stack from the pool.
- [ ] **K5** Per-process file table; close/flush handles in `destroy_process`; reject foreign handles.
- [ ] **K6** `_yield` must not write the syscall result into the new task's `r0`.
- [ ] **K7** Directory operations must handle multi-sector directories (`dir_find` returns sector+slot; `dir_delete` uses it).
- [ ] **K8** Remove the scheduler `ip+1` WAIT workaround (with V1).

### P2
- [ ] **K9** Shell: resolve relative paths against cwd in `cd`/`ls`/`cat`; support `..`; fix overrun for paths > 64 chars.
- [ ] **K10** CREATE/DESTROY handle paths (no literal `/` in root entries).
- [ ] **K11** FS robustness: truncate on MODE_WRITE; refuse `rm` of non-empty dirs; FAT chain cycle/range checks; `fat_read` reports I/O errors.
- [ ] **K12** `_display_open`: check allocation before mapping; no leak on repeat; unmap/detach on close.
- [ ] **K13** Loader honors EXEC flag; clear panic for kernel-mode faults.
- [ ] **K14** Implement SPAWN or document single-process limitation.

### P3
- [ ] **K15** Remove dead code (`_read_dirent`, `_write_dirent`, `dir_find_free`, `_validate_pointer`, `_translate_pointer`, `physical_chunks`, `chunk_size`, `max_chunks`, `task.killed`).
- [ ] **K16** Logging via `log`; remove shell debug output; dedupe shell fs-init; namespace `process_exists`/`load_executable`.
- [ ] **K17** Cache FAT sectors in `fat_alloc`.

---

## Stdlib (`shared/`, `user/`, `bare/`)

- [ ] **S1** (P1) Fix `ntoa`/`utoa` off-by-one; handle `itoa(INT_MIN)`.
- [ ] **S2** (P1) `buffered::write` respects peripheral capacity; `std::buffered::ERROR` matches the VM (0xffffffff).
- [ ] **S3** (P2) `vector::create(0)` + `add` works; fix `std::copy`'s ineffective `len destination` assignment.
- [ ] **S4** (P2) Optional double-free detection in `dealloc`.

---

## VM (`src/vm/`)

### P0
- [ ] **V1** WAIT resumes at the next instruction after an interrupt returns. Test resumption (not halt-in-handler).
- [ ] **V2** Fault with INVALID_INSTRUCTION on register indices > 64; interrupt save/restore uses a fixed register count.

### P1
- [ ] **V3** Enforce the `cycles` limit while waiting.
- [ ] **V4** List page table: honor Present flag; clear `lastPage` in `notify()`.
- [ ] **V5** Two-level page table: mask 0xFFFFF000; cached and uncached paths agree; test without `reset()` between translations.
- [ ] **V6** Display peripheral: bounds-check DMA address and `width*height`; set ERROR instead of throwing.

### P2
- [ ] **V7** Define and document DIV/MOD by zero, FTOI on NaN/out-of-range, shift counts >= 32.
- [ ] **V8** Performance: avoid re-sorting page table on every interrupt return; local cycle counter in the hot loop.
- [ ] **V9** Remove dead code (`nextInterrupt`/`resumeInterrupt`, `State.waiting`, `Stats.waited`, unused `VMOptions` fields); `Stats.reset` resets interrupt counters.
- [ ] **V10** `enableMmuIdentity` page table must not overlap handler code; unmapped FAULT should not report "double fault".

---

## Platform (`src/platform/`)

- [ ] **P1** (P1) Host QFS `findFreeDirEntry` returns sector + slot; fifth root file must not overwrite the first.
- [ ] **P2** (P1) Browser canvas red/blue swap.
- [ ] **P3** (P2) `DebugFilePeripheral`: clear path after content write; resolve writes against `baseDir`; extension check on basename.
- [ ] **P4** (P2) `DebugInputPeripheral` handles multiple lines in one chunk.
- [ ] **P5** (P2) Debugger: translate `ip` through the MMU in `info`/`where`/`decode`; missing `return` on invalid register value.
- [ ] **P6** (P2) Handle SDL_QUIT; remove stray `console.log` in BrowserOutput and unused `Debugger.onClose`.
- [ ] **P7** (P2) Block device: bounds-check DMA addresses (set ERROR, don't throw); batch sector reads in `FileBlockStorage`.

---

## Assembler (`src/assembly/`, `src/lib/`)

- [ ] **A1** (P1) `TextData.escape` replaces all occurrences.
- [ ] **A2** (P1) Error on immediates that don't fit in 32 bits.
- [ ] **A3** (P1) Invalid registers reported via peggy `error()` with location.
- [ ] **A4** (P2) Disassembler: no HALT-sentinel misdetection on zero immediates; keep trailing zero data; emit only grammar-supported escapes (or extend grammar). Round-trip tests.
- [ ] **A5** (P2) Grammar accepts CRLF; requires whitespace between tokens.
- [ ] **A6** (P2) `toString(true)` is idempotent; annotated addresses account for data relocation.
- [ ] **A7** (P3) Dedupe code/data split and duplicate-label handling; use `VM.PROGRAM_ADDR` in the disassembler.
- [ ] **A8** (P3) `Memory.fromBytes` errors on non-multiple-of-4 length; `toBytes()` returns only the view.

---

## CLI tools (`bin/`)

- [ ] **T1** (P1) `qvm --size` accepts hex; help says words.
- [ ] **T2** (P1) VM errors printed to stderr without `-v`.
- [ ] **T3** (P1) `qfs create --from` exits non-zero on errors; fix missing-parent `break`.
- [ ] **T4** (P2) Bundled tools find the project root; `qrun` imports the compiler instead of shelling out and uses a temp dir for intermediates.
- [ ] **T5** (P2) `qstrings --inline` can be disabled; `qbench` option types and `-n 0`.
- [ ] **T6** (P3) Share peripheral setup between `qvm`/`qrun`; `qbench` reuses `compileQLLToBinary`; `qfs` uses the shared arg parser.

---

## Build, tests, CI

- [ ] **B1** (P1) End-to-end kernel tests: boot, syscalls, file I/O, repeated process runs (leaks), scheduler.
- [ ] **B2** (P1) Compiler negative/edge tests: soundness, register pressure, slice bounds, namespace collisions.
- [ ] **B3** (P1) CI (GitHub Actions) running `./build.sh --all && bun test`.
- [ ] **B4** (P2) Keep wall-clock thresholds out of `bun test`; only cycle assertions.
- [ ] **B5** (P2) `build.sh`: `cd "$(dirname "$0")"`; don't clobber `TMPDIR`; document `jq`; decide on bundling all tools.
- [ ] **B6** (P2) Fix `kernel/build.sh --compiled` expectation of `build/bin/*.js`.
- [ ] **B7** (P2) `watch.sh`: remove nonexistent `lib/`; survive failed rebuilds.
- [ ] **B8** (P3) Clean up stale `.worktrees/` (verify no unmerged work first).

---

## Docs

- [ ] **D1** (P2) `docs/qvm.md`: interrupt table offsets, "count" semantics, `peripheralFrequency` default.
- [ ] **D2** (P2) `docs/qpu.md`: `mod` not `rem`; document RJMP/RJZ/RJNZ, SLT/SGT/SDIV/SMOD/SAR, float ops; correct keyboard peripheral.
- [ ] **D3** (P2) `docs/qll.md` floats and alias semantics; `docs/qos.md` memory layout; `docs/display.md` ARGB and word offsets; `docs/qfs.md` directory `size`; QFS magic comment.
- [ ] **D4** (P3) README `qvn` typo; CLAUDE.md QLL example quotes and instruction list.
