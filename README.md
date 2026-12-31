# Lean Build for Unreal Engine

A Claude Code skill that builds Unreal Engine games and features with far fewer tokens. In our test the same game cost $4.81 instead of $12.81, and passed the same checks.

## What it does

- **Working habits for Claude:** small steps in fresh sessions, many things per call, short outputs, few screenshots, every rule tested once with numbers.
- **A helper script, `ue`:** makes a project, connects it to Claude, opens and closes the editor, compiles, reads the log and runs Python in the editor. It prints only what is worth reading.
- **Works without a window:** Claude can build and test in a hidden editor while you use the computer for something else. Want to watch? Ask Claude to open the editor with a window.

## You need

- Windows and Unreal Engine 5.9. Other versions are not supported.
- Claude Code with Git for Windows
- Visual Studio with the C++ tools for Unreal. You can skip it only for an existing Blueprint project.

Nothing else to install: the helper script runs on the Python that comes with Unreal.

## Install

```
claude plugin marketplace add Reps85/unreal-lean-build
claude plugin install unreal-lean-build@unreal-lean-build
```

Then open an empty folder with a short path, such as `C:/dev/MyGame`, start Claude Code there and ask for a game:

> Make a small first-person game: collect 10 coins in 60 seconds, with a win screen, a loss screen and a restart button.

It also works in an existing project. Claude asks before it connects one.

## Test results

One first-person shooter with waves of enemies, built from the same rules in six steps with Claude Opus 5.6:

| Setup | Cost | Tokens | Minutes |
|---|---|---|---|
| Ordinary Claude Code | $12.81 | 20.7 M | 64 |
| The habits only | $7.00 | 7.3 M | 43 |
| The habits and the helper script | $4.81 | 4.4 M | 30 |

Four small projects, one session each:

| Project | Cost | Tokens | Minutes |
|---|---|---|---|
| First-person coin game | $1.21 | 0.9 M | 12 |
| 2D side-scroller | $1.00 | 0.5 M | 8 |
| Memory card game, UI only | $1.00 | 0.8 M | 11 |
| Door and switch in an existing Blueprint project | $1.37 | 1.4 M | 7 |

How to read these numbers:

- Every row is **one run**, so expect other numbers in your project.
- Costs are what Claude Code reports, at API prices.
- The first two shooter runs used high effort. The third used medium and low effort, as the skill advises, so part of its saving comes from that.
- The small projects were not built without the skill, so they show a price, not a saving. Small fixes were made to the skill between them and after them.
- Claude checked the rules itself, with measurements in the running game.

## What it changes on your computer

- `ue setup` turns on five of Unreal's own plugins in the `.uproject`, turns on the editor's local MCP server in `Config/DefaultEditorPerProjectUserSettings.ini`, and adds `.mcp.json`. It keeps everything else.
- While the editor is open, programs on your computer can reach that server at `127.0.0.1:8000` and run Python in the editor. Close the editor when you do not need it, and do not open the port to a network.
- Notes, pictures and a list of all `ue` commands go to `Saved/unreal-lean/` in the project.
- The script sends nothing to the internet. Claude reads what the commands print, as with any other tool.

## Known limits

- One open editor at a time, because all projects use the same port.
- Folder paths over about 100 characters break Unreal builds on Windows. The script warns about them.

To check the script without Unreal: `bash skills/unreal-lean-build/scripts/ue.sh selftest`

## Licence

MIT. This is an independent project, not made or endorsed by Epic Games or Anthropic. Unreal and Unreal Engine are trademarks or registered trademarks of Epic Games, Inc. in the United States of America and elsewhere.
