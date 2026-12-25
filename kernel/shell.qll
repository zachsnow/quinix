// Simple interactive shell for the kernel.
namespace shell {
  // Current working directory path.
  global cwd: byte[64] = [0; 64];
  global cwd_len: byte = 1;

  function _init_cwd(): void {
    cwd[0] = 47;  // "/"
    cwd_len = 1;
  }

  // Print the first `s_len` characters of `s`.
  function _print_n(s: byte[], s_len: byte): void {
    std::console::print(s[0:s_len]);
  }

  // Print a number in decimal.
  function _print_num(n: byte): void {
    var buf: byte[12];
    std::console::print(std::str::utoa(n, buf, 10));
  }

  // Terminal color helpers.
  function _reset(): void { std::console::print("\x1b[0m"); }
  function _bold(): void { std::console::print("\x1b[1m"); }
  function _blue(): void { std::console::print("\x1b[34m"); }

  // Maximum length of a (normalized, absolute) path.
  .constant global MAX_PATH: byte = 64;

  // Resolve `path` (absolute, or relative to cwd) into a normalized absolute
  // path in `out`: no empty or "." components, ".." removes the previous
  // component (".." at the root stays at the root), and no trailing "/"
  // except for the root itself. Returns the length, or -1 if the result
  // doesn't fit in `out`.
  function _resolve(path: byte[], path_len: byte, out: byte[]): byte {
    var out_len: byte = 0;
    if (path_len > 0 && path[0] == 47) {  // "/"
      out[0] = 47;
      out_len = 1;
    } else {
      for (var c: byte = 0; c < cwd_len; c = c + 1) {
        out[c] = cwd[c];
      }
      out_len = cwd_len;
    }

    var i: byte = 0;
    while (i < path_len) {
      // Find the next component [i, j).
      var j = i;
      while (j < path_len && path[j] != 47) {
        j = j + 1;
      }
      var n = j - i;

      if (n == 0 || (n == 1 && path[i] == 46)) {
        // Empty or ".": skip.
      } else if (n == 2 && path[i] == 46 && path[i + 1] == 46) {
        // "..": drop the last component.
        while (out_len > 1 && out[out_len - 1] != 47) {
          out_len = out_len - 1;
        }
        if (out_len > 1) {
          out_len = out_len - 1;
        }
      } else {
        var sep: byte = 0;
        if (out_len > 1) {
          sep = 1;
        }
        if (out_len + sep + n > cap out) {
          return -1;
        }
        if (sep) {
          out[out_len] = 47;
          out_len = out_len + 1;
        }
        for (var k: byte = 0; k < n; k = k + 1) {
          out[out_len] = path[i + k];
          out_len = out_len + 1;
        }
      }
      i = j + 1;
    }
    return out_len;
  }

  // Resolve a path argument for `cmd`, printing an error on failure.
  function _resolve_arg(cmd: string, args: byte[], args_len: byte, out: byte[]): byte {
    var n = _resolve(args, args_len, out);
    if (n == -1) {
      std::console::print(cmd);
      std::console::print(": path too long\n");
    }
    return n;
  }

  // Ensure the filesystem is mounted, printing an error for `cmd` if not.
  function _fs_ready(cmd: string): bool {
    if (kernel::fs::qfs::initialized || kernel::fs::qfs::init()) {
      return true;
    }
    std::console::print(cmd);
    std::console::print(": filesystem not available\n");
    return false;
  }

  // The index of the first non-space in [start, end), or `end`.
  function _skip_spaces(s: byte[], start: byte, end: byte): byte {
    while (start < end && s[start] == 32) {
      start = start + 1;
    }
    return start;
  }

  function cmd_help(): void {
    std::console::print("Commands: help, pwd, cd, ls, cat, touch, rm, mkdir, run, verbose, exit\n");
  }

  function cmd_pwd(): void {
    _print_n(cwd, cwd_len);
    std::console::print("\n");
  }

  function cmd_cd(args: byte[], args_len: byte): void {
    // No args means go to root.
    if (args_len == 0) {
      cwd[0] = 47;  // "/"
      cwd_len = 1;
      return;
    }

    if (!_fs_ready("cd")) {
      return;
    }

    var path: byte[64];
    var path_len = _resolve_arg("cd", args, args_len, path);
    if (path_len == -1) {
      return;
    }

    var result: kernel::fs::qfs::path_result;
    if (!kernel::fs::qfs::resolve_path(path[0:path_len], &result)) {
      std::console::print("cd: not found: ");
      _print_n(args, args_len);
      std::console::print("\n");
      return;
    }

    // Must be a directory.
    if ((result.entry.flags & kernel::fs::qfs::DIRENT_DIRECTORY) == 0) {
      std::console::print("cd: not a directory: ");
      _print_n(args, args_len);
      std::console::print("\n");
      return;
    }

    for (var i: byte = 0; i < path_len; i = i + 1) {
      cwd[i] = path[i];
    }
    cwd_len = path_len;
  }

  // List entries in a directory sector, following FAT chain.
  function _ls_dir(dir_sector: byte): void {
    var entry: kernel::fs::qfs::dirent;
    var found: byte = 0;
    var sector = dir_sector;
    var steps: byte = 0;

    while (sector != 0 && steps < kernel::fs::qfs::sb.total_sectors) {
      for (var slot: byte = 0; slot < kernel::fs::qfs::DIRENT_PER_SECTOR; slot = slot + 1) {
        if (!kernel::fs::qfs::_read_dirent_at(sector, slot, &entry)) {
          continue;
        }

        if ((entry.flags & kernel::fs::qfs::DIRENT_USED) != 0 &&
            (entry.flags & kernel::fs::qfs::DIRENT_DELETED) == 0) {
          // Print type indicator and set color.
          if ((entry.flags & kernel::fs::qfs::DIRENT_DIRECTORY) != 0) {
            _blue();
            std::console::print("d ");
            _bold();
          } else {
            std::console::print("- ");
          }

          // Print filename (up to 24 chars).
          var name_len: byte = 0;
          while (name_len < 24 && entry.name[name_len] != 0) {
            name_len = name_len + 1;
          }
          _print_n(entry.name, name_len);

          // Reset color if directory.
          if ((entry.flags & kernel::fs::qfs::DIRENT_DIRECTORY) != 0) {
            _reset();
          }

          // Print size.
          std::console::print("  ");
          _print_num(entry.size);
          std::console::print(" bytes\n");

          found = found + 1;
        }
      }
      sector = kernel::fs::qfs::chain_next(sector);
      steps = steps + 1;
    }

    if (found == 0) {
      std::console::print("(empty)\n");
    }
  }

  function cmd_ls(args: byte[], args_len: byte): void {
    if (!_fs_ready("ls")) {
      return;
    }

    // Use cwd if no path given.
    var path: byte[64];
    var path_len = _resolve_arg("ls", args, args_len, path);
    if (path_len == -1) {
      return;
    }

    var result: kernel::fs::qfs::path_result;
    if (!kernel::fs::qfs::resolve_path(path[0:path_len], &result)) {
      std::console::print("ls: not found: ");
      _print_n(path, path_len);
      std::console::print("\n");
      return;
    }

    // Must be a directory.
    if ((result.entry.flags & kernel::fs::qfs::DIRENT_DIRECTORY) == 0) {
      std::console::print("ls: not a directory: ");
      _print_n(path, path_len);
      std::console::print("\n");
      return;
    }

    _ls_dir(result.entry.first_sector);
  }

  function cmd_cat(args: byte[], args_len: byte): void {
    if (args_len == 0) {
      std::console::print("cat: missing filename\n");
      return;
    }
    if (!_fs_ready("cat")) {
      return;
    }

    var path: byte[64];
    var path_len = _resolve_arg("cat", args, args_len, path);
    if (path_len == -1) {
      return;
    }

    var slot = kernel::fs::qfs::file_open(path[0:path_len], kernel::fs::qfs::MODE_READ);
    if (slot == -1) {
      std::console::print("cat: file not found: ");
      _print_n(args, args_len);
      std::console::print("\n");
      return;
    }

    // Read and print file contents.
    var buf: byte[128];
    var bytes_read = kernel::fs::qfs::file_read(slot, &buf[0], 128);
    while (bytes_read > 0) {
      std::console::print(buf[0:bytes_read]);
      bytes_read = kernel::fs::qfs::file_read(slot, &buf[0], 128);
    }

    kernel::fs::qfs::file_close(slot);
    std::console::print("\n");
  }

  function cmd_touch(args: byte[], args_len: byte): void {
    if (args_len == 0) {
      std::console::print("touch: missing filename\n");
      return;
    }
    if (!_fs_ready("touch")) {
      return;
    }

    var path: byte[64];
    var path_len = _resolve_arg("touch", args, args_len, path);
    if (path_len == -1) {
      return;
    }

    if (!kernel::fs::qfs::create(path[0:path_len])) {
      std::console::print("touch: failed to create file\n");
    }
  }

  function cmd_rm(args: byte[], args_len: byte): void {
    if (args_len == 0) {
      std::console::print("rm: missing filename\n");
      return;
    }
    if (!_fs_ready("rm")) {
      return;
    }

    var path: byte[64];
    var path_len = _resolve_arg("rm", args, args_len, path);
    if (path_len == -1) {
      return;
    }

    var result: kernel::fs::qfs::path_result;
    if (!kernel::fs::qfs::resolve_path(path[0:path_len], &result)) {
      std::console::print("rm: not found: ");
      _print_n(args, args_len);
      std::console::print("\n");
      return;
    }

    if (!kernel::fs::qfs::remove(path[0:path_len])) {
      std::console::print("rm: failed to delete (directory not empty?)\n");
    }
  }

  function cmd_mkdir(args: byte[], args_len: byte): void {
    if (args_len == 0) {
      std::console::print("mkdir: missing directory name\n");
      return;
    }
    if (!_fs_ready("mkdir")) {
      return;
    }

    var path: byte[64];
    var path_len = _resolve_arg("mkdir", args, args_len, path);
    if (path_len == -1) {
      return;
    }

    if (kernel::fs::qfs::mkdir(path[0:path_len]) == 0) {
      std::console::print("mkdir: failed to create directory\n");
    }
  }

  function cmd_run(args: byte[], args_len: byte): void {
    if (args_len == 0) {
      std::console::print("run: missing program path\n");
      return;
    }
    if (!_fs_ready("run")) {
      return;
    }

    // Find the first space to split path from program args.
    var path_end: byte = args_len;
    for (var j: byte = 0; j < args_len; j = j + 1) {
      if (args[j] == 32) {  // space character
        path_end = j;
        break;
      }
    }

    var path: byte[64];
    var path_len = _resolve_arg("run", args, path_end, path);
    if (path_len == -1) {
      return;
    }

    // Program args: everything after the path.
    var args_start = _skip_spaces(args, path_end, args_len);
    var prog_args: byte[] = args[args_start:args_len];

    var pid = kernel::process::load_executable(path[0:path_len], 0, prog_args, len prog_args);
    if (pid == 0) {
      std::console::print("run: failed to load program\n");
      return;
    }
    kernel::process::wait(pid);
    std::console::print("\n");
  }

  function cmd_verbose(args: byte[], args_len: byte): void {
    var arg = args[0:args_len];
    if (std::str::equal(arg, "on")) {
      kernel::verbose = true;
      std::console::print("Verbose mode on.\n");
    } else if (std::str::equal(arg, "off")) {
      kernel::verbose = false;
      std::console::print("Verbose mode off.\n");
    } else if (args_len == 0) {
      kernel::verbose = !kernel::verbose;
      if (kernel::verbose) {
        std::console::print("Verbose mode on.\n");
      } else {
        std::console::print("Verbose mode off.\n");
      }
    } else {
      std::console::print("Usage: verbose [on|off]\n");
    }
  }

  function cmd_exit(): void {
    std::console::print("Goodbye.\n");
    kernel::support::halt(0);
  }

  function main(): void {
    _init_cwd();

    std::console::print("Quinix Shell v0.0.1\n");

    // Try to initialize filesystem.
    if (kernel::fs::qfs::init()) {
      std::console::print("Filesystem mounted.\n");
    } else {
      std::console::print("No filesystem available.\n");
    }

    kernel::verbose = false;

    var line: byte[0x100];

    while (true) {
      std::console::print("$ ");

      var input_len = std::console::input(line);
      if (input_len == -1) {
        std::console::print("input error\n");
      } else if (input_len == 0) {
        // Empty line, do nothing
      } else {
        // Ignore leading and trailing spaces.
        var line_len: byte = input_len;
        while (line_len > 0 && line[line_len - 1] == 32) {
          line_len = line_len - 1;
        }
        var cmd_start = _skip_spaces(line, 0, line_len);
        if (cmd_start == line_len) {
          continue;
        }

        // Find the first space to split command from args.
        var cmd_end: byte = line_len;
        for (var i = cmd_start; i < line_len; i = i + 1) {
          if (line[i] == 32) {  // space character
            cmd_end = i;
            break;
          }
        }

        // Extract command.
        var cmd: byte[0x20];
        var cmd_len: byte = 0;
        for (var j = cmd_start; j < cmd_end && cmd_len < cap cmd; j = j + 1) {
          cmd[cmd_len] = line[j];
          cmd_len = cmd_len + 1;
        }

        // Extract args (everything after the command).
        var args: byte[0x100];
        var args_len: byte = 0;
        for (var k = _skip_spaces(line, cmd_end, line_len); k < line_len; k = k + 1) {
          args[args_len] = line[k];
          args_len = args_len + 1;
        }

        // Dispatch commands.
        var command = cmd[0:cmd_len];
        if (std::str::equal(command, "help")) {
          cmd_help();
        } else if (std::str::equal(command, "pwd")) {
          cmd_pwd();
        } else if (std::str::equal(command, "cd")) {
          cmd_cd(args, args_len);
        } else if (std::str::equal(command, "ls")) {
          cmd_ls(args, args_len);
        } else if (std::str::equal(command, "cat")) {
          cmd_cat(args, args_len);
        } else if (std::str::equal(command, "touch")) {
          cmd_touch(args, args_len);
        } else if (std::str::equal(command, "rm")) {
          cmd_rm(args, args_len);
        } else if (std::str::equal(command, "mkdir")) {
          cmd_mkdir(args, args_len);
        } else if (std::str::equal(command, "run")) {
          cmd_run(args, args_len);
        } else if (std::str::equal(command, "verbose")) {
          cmd_verbose(args, args_len);
        } else if (std::str::equal(command, "exit")) {
          cmd_exit();
        } else {
          _print_n(cmd, cmd_len);
          std::console::print(": unknown command\n");
        }
      }
    }
  }
}
