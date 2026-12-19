# Core observer snapshot captures

These are byte-faithful raw observer DATA captures from a **read-only** `terminal.attach`
(`observe: true`, `history: 0`) on isolated herdr-core **0.1.15** instances, captured 2026-10-31.
Pi **1.4.0** ran `@juicesharp/rpiv-ask-user-question` **2.15.0**, English/default bindings.
The questionnaire and all input are synthetic.

| Capture | Size | Evidence |
| --- | --- | --- |
| `rpiv-preview-v015` | 200 × 120 | Preview question; pending-wrap restoration reprints the final status `f`. |
| `rpiv-answer-v015` | 200 × 120 | Multiline custom answer, leading spaces, emoji and reverse-video software caret. |
| `rpiv-startup-bell-v015` | 59 × 40 | Pi startup during the fixture launch, before the question arrived; a live bell follows the complete first paint in the same DATA payload. |
| `rpiv-coalesced-cursor-v015` | 59 × 40 | Focused custom answer `Known answer.`; live cursor commands follow the complete first paint in the same DATA payload. |
| `shell-colors-v022` | 200 × 120 | **hc 0.1.22**, captured 2026-11-23 from a plain zsh with a neutral prompt: red, bold green, 256-colour, truecolor, underline, italic and inverse text. The paint begins with CAN and, like the screen, ends at the last non-blank row (no root status report, `reports: 0`). |
| `history-colors-v022` | 200 × 120 | **hc 0.1.22**, captured 2026-11-23 from a throw-away script that printed 127 short, neutral lines (`row 001` … `row 126`, then `$ ready`) in named, 256-colour and truecolor styles, so that 8 rows scrolled into history. The paint was made with `history: 50` (the core had 8 rows) and has two `ESC[H ESC[2J` pairs: the 8 history rows, then the screen part (no root status report, `reports: 0`). Its `.read.txt` is the plain `terminal.read { lines: 50 }` taken beside it: 127 rows, 8 of history and 119 of screen. |
| `history-trailing-empty-v022` | 200 × 120 | **hc 0.1.22**, captured 2026-11-24 from a throw-away script that printed 40 short, neutral coloured lines, then 150 empty lines, then `$ ready`. The paint was made with `history: 170` (`terminal.read` asked for `lines: 50`, one screen less: HcClient asks the paint for one screen more than the plain read). It shows that the paint **leaves out the empty rows at the end of the scrollback** (18 + 22 text rows, no empty ones) which the plain read keeps (170 rows). Its `.read.txt` is the plain `terminal.read { lines: 50 }` taken beside it. |
| `history-cursor-row-v022` | 200 × 120 | **hc 0.1.22**, captured 2026-11-24 from a throw-away script that printed 260 short, neutral coloured lines and `$ ready`; the paint was made with `history: 130`, the plain read with `lines: 10`. It shows that the two reads are **not cut at the same row**: the plain read counts rows back from the last non-empty row of the document, so it starts its screen part one row higher than the paint and its 10 rows of scrollback end one row earlier; the paint holds rows from `row 001`, the plain read from `row 132`. Its `.read.txt` is the plain `terminal.read { lines: 10 }` taken beside it (130 rows). |
| `alt-screen-v023` | 200 × 120 | **hc 0.1.23**, captured 2026-12-19 from a synthetic script that wrote two main-screen rows, switched to the alternate screen (`ESC[?1049h`), and drew named, 256-colour, truecolor, italic, underline and inverse text (no root status report, `reports: 0`). Shows that hc writes the main screen first and then `ESC[?1049h`, soft reset, setup, `ESC[H`, and the alternate grid without an extra `ESC[2J`. |

Each `.screen.txt` is the independent `terminal.read { lines: 0 }` result for the same screen.
Files preserve trailing spaces and contain no added final newline. They are expected text, not
text derived from the snapshot conversion under test.

**DATA frames are not snapshot boundaries.** In the pinned core source, `viewers::first_paint`
appends win32-input mode and one OSC 7501 report per root/named status. `wire::Outbox` joins
queued bytes and divides them into 16 KiB DATA frames. It can split a first paint, or include live
bytes after it in the same frame. Tests must retain that distinction:

- Treating the preview paint as SGR alone duplicates its restored cell (`thinking offf`).
- Treating the whole coalesced cursor payload as one paint discards a valid editor.
- The conversion ends at the known metadata boundary. It does not interpret later live output.
- Each captured terminal had one root status report and no named records (`reports: 1`).
- Unknown controls inside the rendered body, a conflicting repeated cell, truncated required
  metadata and disagreement with the independent plain screen still refuse conversion.

Source: [first paint](https://github.com/herdrdev/herdr-core/blob/v0.1.15/crates/herdr-core/src/viewers.rs),
[queued bytes and frame chunks](https://github.com/herdrdev/herdr-core/blob/v0.1.15/crates/herdr-core/src/wire.rs).

The captures include the synthetic prompt and local fixture paths. No operator conversations or
live workspace were used. Raw payloads were reviewed and scanned for the actual provider key
before inclusion; none contained it. See `HC_API.md` for protocol ownership and the supported
boundary. Disposable rig teardown and credential removal are recorded with the validation evidence,
not inferred from a passing fixture test.
