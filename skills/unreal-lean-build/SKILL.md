---
name: "unreal-lean-build"
description: "Build anything in Unreal Engine with few tokens. Use for every Unreal build, feature, level or C++ task, for reading Unreal logs or C++ and for compiling, also when the user says cheap or lean."
---

# Lean Unreal builds

Goal: correct, tested work for as few tokens as possible.

Why this works: every tool call re-reads the whole conversation, and everything a tool returns stays in it. In a measured test (same game, UE 5.9, one run each) these habits cut the cost from $12.81 to $7.00, and to $4.81 with the helper script below, with every check still passing. What was left was mostly new text entering the context (40 %) and text Claude wrote (40 %), so keep both small.

Saving never means skipping a check, only not repeating one. One repair round costs more than most savings.

For a one-off change (one actor, one property, one small fix), skip the planning below. Use only "Connect the project", "Working rules", "Tools" and "Traps".

## Connect the project

**New project:** in an empty folder with a short path, such as `C:/dev/MyGame`, run `ue new MyGame`, then `ue build` and `ue open hidden`. It makes a C++ project that is already connected. It has no `Config/DefaultEngine.ini`: write one for the start map, the game mode and the renderer settings. If the game has buttons or other clickable UI, also run `ue setup WidgetFinder WidgetExecutor` before the first `ue open`, because plugins load only at start. With a long path (over about 100 characters) builds and Live Coding fail with misleading errors, so move the project first. This includes the temporary folders that Claude sessions start in.

**Existing project:** if `ModelContextProtocol` is not enabled in the `.uproject`, or `.mcp.json` is missing, the project is not connected yet. Connecting changes the `.uproject` and one config file, and lets Claude run Python in the open editor. Say so and ask once, unless the user's instructions already allow it. Then:

1. If the editor has the project open, ask the user to save and close it. The editor reads plugins only at start.
2. Run `ue setup` in the project folder (see "Tools"). It turns on the needed plugins and the server's auto start, and adds `.mcp.json`. It keeps everything else and changes nothing in a project that is ready. Add other toolsets by name when the work needs them, such as `ue setup AnimBlueprintToolset`.
3. Tell the user in one line what changed. If the project is shared with other people, say that the `.uproject` change reaches them too.
4. Run `ue open hidden`, which waits until the editor answers. MCP tools appear in Claude only in a new session, but `ue call` and `ue py` work at once.

## 1. Plan the steps

1. Read `NOTES.md` and `STEPS.md` in the project if they exist, and continue from there.
2. Otherwise write `STEPS.md`: the rules the result must meet, with numbers (speeds, counts, each control, the frame rate to hold), then 3 to 8 steps that can each be tested alone. Say what must be true, not how to build it. Typical order: assets and level, player or main feature, other actors, game flow, UI, full test.
3. Show the user the steps and settle open questions now. A wrong guess found late is expensive.
4. Look for finished parts (see "Reuse") before planning to write anything.

## 2. Run each step in a fresh context

This is probably the biggest saver for larger work: the test averaged about 32,000 re-read tokens per turn, against 75,000 in one long session.

A small game or feature, up to about 12 rules, is one step: do it in one session. Four such games took 16 to 26 turns and about $1 each that way.

- With subagents: give each step to one new subagent, strictly one at a time, because they share one editor. Pass only: the project path, "load the unreal-lean-build skill, read NOTES.md, do step N of STEPS.md", and the limits the user set. Ask for a reply of at most 5 lines. Do not repeat its work in the main session. If an agent disagrees with `STEPS.md`, the file and the measured result decide. Questions that only the user can answer go to the user.
- Without subagents, or if a subagent cannot reach the editor tools: do one step, update `NOTES.md`, then ask the user to run `/clear` and say "next step".

Effort and model: set them for each subagent where possible.
- Normal and hard steps: the user's current model at medium effort, which was enough in the tests.
- Simple steps that are quick to check (UI, pickups, timers, importing with a known script): low effort, or a cheaper model such as Sonnet.
- If the same check fails twice, raise the effort or the model for that fix only.

## 3. End every step the same way

1. Test what this step changed, once, in the editor, against the rules in `STEPS.md`. Do not re-run checks that passed, and do not benchmark. The whole list is run once, in the last step. Check more only for a bug that is hard to reproduce or a risky change, such as moved collision or a changed base class.
2. Update `NOTES.md`, at most 25 lines in total: classes and what they do, asset paths, decisions, traps, what is not done. Replace old lines instead of adding to them.
3. Finish with one or two sentences. Do only what the step asks. Name other ideas in one line and leave them alone.

## Working rules

- Do a lot per call: write a whole class at once, import and set up all assets of one kind in one script, chain shell commands.
- Compute in Python inside the editor and return only the few values needed, never object dumps or long lists.
- Test with numbers first (speed, damage, counts, positions). Take a screenshot only to judge looks: at most about 3 per step, about 640 px wide. If looks matter to the user, let one fresh subagent name the three worst things in those pictures, fix them, and stop there.
- Never read a whole log or engine source file. Use the helper below.
- Do not list or describe all toolsets. Look up one symbol or tool at a time.
- Keep C++ short: few classes, no unused options, comments only for traps. One class can hold the whole HUD and all screens.
- Prefer text (C++, Python, config) to large Blueprint graphs. Use Blueprints when the user wants them or the project already does, and write them as text too: read `references/blueprints.md` in this skill first.
- Enable only the toolset plugins the project needs instead of All Toolsets. `ue setup` turns on the usual ones. Add AnimBlueprintToolset if there is animation work.

## Tools

Names below are from UE 5.9. In another version, look the name up once and write it in `NOTES.md`.

### Helper script (included, Windows, runs on the Python that comes with Unreal)

Run it in Git Bash from the project folder. It finds the project, engine and editor itself. Shell functions are lost between calls, so start each call with this line, with the real path of this skill's folder and forward slashes:

```bash
ue() { bash "<this skill's folder>/scripts/ue.sh" "$@"; }
```

| Need | Command |
|---|---|
| New C++ project in this folder | `ue new <Name>` |
| Connect a project to Claude | `ue setup` (editor closed) |
| Open the editor without a window, for building and testing | `ue open hidden` |
| Open it with a window, for the user | `ue open` |
| Close it, restore a minimised window | `ue close` (stops if something is unsaved), `ue show` |
| Errors and warnings, grouped | `ue log` |
| Problems and game messages since the last look | `ue log new` |
| One spot in the log | `ue log find "<regex>" [lines around]` |
| Compile with the editor open | `ue build live` |
| Compile with the editor closed | `ue build` |
| Find a tool | `ue tools <regex>` |
| Use a tool | `ue call Toolset.Tool key=value` |
| Run Python in the editor | `ue py` with the script on stdin |

Give `ue build`, `ue build live` and `ue open` a 10 minute timeout: the first build and the first start of a project take minutes. If `ue open` says the editor is still starting, run it again.

Give anything with a `/Game/...` path or quotes on stdin, because Git Bash rewrites such arguments:

```bash
ue call SceneCaptureToolset.CaptureGameViewport - <<'EOF'
{"world": {"refPath": "/Game/Maps/UEDPIE_0_Main.Main"}, "maxResolution": 640}
EOF
ue py <<'EOF'
len(unreal.get_editor_subsystem(unreal.EditorActorSubsystem).get_all_level_actors())
EOF
```

- A tool's parameters: `ue call PythonScriptingTools.get_symbol name=<full name, as ue tools prints it>`.
- "offers no toolsets" or "no toolset": the editor is still starting, or the plugin is off. Wait a little, then try `ue setup`.
- "does not answer": the editor is closed or its server is off. In the editor console: `ModelContextProtocol.StartServer`.
- "Unreal Engine 5.9 not found": set `UE_ROOT` to the folder that contains `Engine/`.
- `Saved/unreal-lean/used.log` lists every `ue` command that was run and whether it worked. Read it when you report on the work.
- To read C++, search with Grep and read only the lines you need.

### Editor, through MCP `call_tool`

- Python: `ue py`, or `editor_toolset.toolsets.python_scripting.PythonScriptingTools`, tool `execute_python`, arguments `{"script":{"language":"Python","content":"..."}}`. The value of the last expression is returned. Top-level `await` works. Use `await asyncio.sleep(s)`, never `time.sleep`. Keep a call under about a minute.
- Any editor tool from inside a script: `await call_tool('Toolset.Name.Tool', param=...)`. This turns many calls into one. The result has the fields that `get_symbol` lists under Returns, such as `r['results']`. Only some tools have a `returnValue`, and asking for a field that is not listed raises an error.
- `search_symbols` and `get_symbol` in the same toolset: check an API before using it.
- Play: `EditorToolset.EditorAppToolset.StartPIE` and `StopPIE`.
- Keys and mouse in Play: `InputToolset.InputToolset.ApplyInput`. For looking around use `MouseX` and `MouseY`, not `Mouse2D`. If the key restarts the level, it reports an error although it worked.
- Buttons and other UI in Play: the engine plugins `WidgetFinder` and `WidgetExecutor` find and press them. Turn them on with `ue setup WidgetFinder WidgetExecutor`. In Play: call `WidgetFinder.WidgetFinderSubsystem.StartService` once, then `...Query` with `request={'query': 'text(Restart)', 'limit': 5}`, then `WidgetExecutor.WidgetExecutorSubsystem.Click` with `request={'ref': r['results'][0]['ref']}`. The text must match in full, or use `*`: `text(*win*)`. `name(<UMG widget name>)` works too, and each result has `x`, `y`, `width` and `height`. Right after `StartService` or a change on screen the list can be empty without an error, so repeat the query until it has results. `ApplyInput` does not reach UI buttons.
- Pictures: `SceneCaptureToolset.SceneCaptureToolset`, tool `CaptureGameViewport` with `maxResolution` 640 and `world` (required, whatever its description says) `{"refPath": "/Game/Maps/UEDPIE_0_<Level>.<Level>"}`. `CaptureEditorViewport` is always full size, so avoid it.
- A certain window size: set `NewWindowWidth` and `NewWindowHeight` on `unreal.get_default_object(unreal.LevelEditorPlaySettings)`, then `StartPIE` with `options={'playMode': 'PlayMode_InEditorFloating'}`. Measure the size you got, it can be a few pixels off.

## Traps

- **Live-coded classes are not in the editor DLL on disk.** After a restart without a full build they are missing. Before the work is handed over, run `ue close`, `ue build` and `ue open`. If the user opened the editor, ask before closing it.
- After changing the members of an existing class, restart the editor before trusting new objects. Constructor changes also need a restart. Do the full build first, for the reason above.
- A C++ constructor that loads `/Game/...` assets runs when the editor starts. Make those assets first with `ue py`, or load them in `BeginPlay`. Otherwise the editor needs one more restart.
- Python in Play: a live-coded class has no wrapper. Use `get_editor_property('Name')` and `call_method('Name', args=(...))`.
- A minimised editor draws no UI and takes no pictures, so tests fail falsely. `ue py` and `ue call` warn about it, and `ue show` brings its window back. `ue open hidden` avoids it: the editor draws without a window, and pictures, keys, buttons and frame rate work as usual. If the user wants to watch, use `ue open`.
- If the Live Coding console dies, `ue build live` says so. Use `ue close` and `ue build` instead, and check the path length.
- All projects use port 8000, so `ue call` reaches whichever editor is open. Keep only one open.
- Stop Play before changing level actors from Python.
- The first start of a project can add an `AndroidFileServer` section with a random `SecurityToken` to `Config/DefaultEngine.ini`. In a shared project, tell the user or take it out before handing over.
- After moving map collision, rebuild navigation and save the level. After resizing a nav volume from Python, call `unreal.NavigationSystemV1.get_navigation_system(world).on_navigation_bounds_updated(volume)` first, or the mesh stays empty.
- Live Coding leaves a function-local `static FString` empty. Use `const TCHAR*`.
- On Windows, plain `python` can hang in Git Bash. Use Python inside the editor (`ue py`).

## Reuse

The first step (import, level, lighting) was a third of the cost of the lean run, and most projects repeat it.

- At the start, read `~/unreal-lean-kit/INDEX.md` if it exists, and open only the parts the project needs.
- At the end, offer to save the parts a second project could use (import script, material and lighting setup, player, HUD, test script) to the kit, with one line each in `INDEX.md`: what it does, engine version, how to run it. Save only what was tested.
- A test script that drives Play and prints one line per rule, `PASS` or `FAIL` with the measured value, is worth keeping first. It makes every later check cheap.

## Models and textures

Ready assets are the cheapest. Before modelling scenery or props, ask whether the user has an asset pack in the project or wants to pick one from Fab. The user chooses, downloads and checks the licence. Then:
- List the pack once in a single editor script: name, type and size of each mesh, plus its materials and maps. Write the useful ones in `NOTES.md`, so that no later step has to look again.
- Try a few assets in the level first and check scale, collision and materials. Then place the rest with one script and a fixed random seed, not one call per object.

For what no pack covers, make 3D models in Blender with Python scripts run in the background (`blender -b --factory-startup -P script.py`), each larger model in its own fresh context. Export FBX and test one import before making the rest. Unreal works in centimetres.

## Hand over

Tell the user in a few lines: what works, what was tested, what was not, and whether the full build with the editor closed is still needed. If they ask what it cost, point them to `/usage`.
