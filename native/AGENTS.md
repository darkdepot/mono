# AGENTS.md (Blood `native/`)

Workspace toolchain is pinned to Blood `0.0.30` in `native/workspace.blood`.
For language/stdlib lookup run `blood guide overview`, `blood guide std`, `blood guide ffi`, `blood guide traps`, or `blood map --sig 'std.*'`.

## Core Blood Laws & Project Conventions

1. **Ownership:** parameters borrow by default; mark mutable/owned params `mut`/`move` at both declaration and call site (`f(mut x)`, `f(move x)`). `let` is mutable by default (no `let mut`).
2. **Failures:** `fn f() -> T needs { S } fails { E }` (`needs`/`fails` after `-> T`); propagate with `?`/`??` or handle with `try { f()? } catch { E { .. } => .. }`.
3. **Effects:** wire host layers at roots (`main` / tests) via `provide { std.sys.Host } { .. }`; use `std.sys.MemFs`, `std.sys.Stdio.Capture`, `std.sys.Env.Test` in unit tests.
4. **Syntax:** `@derive(Copy)`, `pub`/`priv`, `.` (not `::`), `if x is .Some(v)`, `"$x ${e}"`, `//` comments only (no `/* */`), tail expression returns.
5. **Project style convention:** prefer `.len()` over `.len` and omit trailing `;` (Blood `0.0.30` accepts both, this repo standardizes on `.len()` without `;`).

## Repo Rules for `native/`

- **Commands:** run from `native/`: `blood check`, `blood test`, `blood lint`. Release build: `BLOOD_CPU=generic blood build --release --opt 3 mono_cli.main -o /tmp/mono`.
- **UTF-8 safety:** `s[a..b]` traps (`utf8_boundary`) if `a` or `b` cuts a multi-byte character (especially Cyrillic/Russian text). Check `.is_char_boundary(i)` / `.floor_char_boundary(i)` or iterate `.chars()` / `std.text.decode_char`; collect external bytes in `std.bytes.Bytes` and decode with `.to_str()?`.
- **Regex:** use the official `pkg/regex` dependency pinned in `native/package.lock` (pure Blood, `caps: []`), never hand-roll regex engines.
- **Shared kit (`native/mono_kit`):** reuse `mono_kit` for command errors (`CmdError`, `?`, single top-level `report_error` with secret redaction), `@derive(cli.Command)` parsing (`parse_args` / `parse_args_compat`), atomic files/JSON (`write_atomic_*`, `canonical_json`, `digest_json`), regex helpers, process-group-killing `run_cmd`, cross-runtime locks (`acquire_lock` / `with_lock`), and `mono_home`. Register each new command as its own file in `native/mono_cli/` plus one alphabetical `d.cmd(...)` line in `native/mono_cli/main.blood`.
- **FFI isolation:** `native/mono_posix` is the sole package with an `ffi` block (`shim.c` + `NativePosix` + `PosixOps`). Do not add `ffi` or `std.Unsafe` to `native/mono_kit` or `native/mono_cli`; consume POSIX calls through `mono_posix.PosixOps` (`allow_ffi: true`) and test with `mono_posix.MockPosixOps`.
- **Temp-dir tests:** live filesystem/POSIX tests must create their own `std.r#test.TempDir` and verify absolute paths stay inside it before any write or `chmod`.
