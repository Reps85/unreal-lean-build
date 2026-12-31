#!/usr/bin/env node
// Talks to a running Unreal editor (5.9) and its build tool, and prints only what is worth reading.
'use strict';
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const HELP = `ue new <Name>                  new empty C++ project in this folder, connected to Claude
ue setup [Plugin ...]          connect this project to Claude (editor closed)
ue open [hidden]               open the editor and wait until it answers; hidden: without a window, for tests
ue close                       close the editor, unless something is unsaved
ue show                        bring back a minimised editor window
ue log                         errors and warnings since the editor started, grouped
ue log new                     problems and game messages since the last look
ue log find <regex> [lines]    matching lines, with some lines around them
ue build                       full build (editor closed)
ue build live                  compile while the editor is open
ue tools [regex]               toolset names, or the tools that match
ue call <Toolset.Tool> [key=value ... | '{json}' | -]     - reads JSON from stdin
ue py                          run Python from stdin inside the editor`;

const MAX_PRINT = 6000;
const LONG_PATH = 100; // Windows build tools stop at 260 characters, and Unreal's build files need up to about 150 of them
const stop = message => { throw new Error(message); };
const wait = ms => new Promise(r => setTimeout(r, ms));

// ---- project ----

function findProject(from = process.cwd()) {
  for (let dir = from; ; dir = path.dirname(dir)) {
    const file = fs.readdirSync(dir).find(f => f.endsWith('.uproject'));
    if (file) return { dir, file: path.join(dir, file), name: path.basename(file, '.uproject') };
    if (dir === path.dirname(dir)) stop('no .uproject here or above: run this in the project folder');
  }
}

function scratch(project, name) {
  const dir = path.join(project.dir, 'Saved', 'unreal-lean');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, name);
}

function newestLog(project) {
  const dir = path.join(project.dir, 'Saved', 'Logs');
  const logs = fs.existsSync(dir) ? fs.readdirSync(dir)
    .filter(f => f.startsWith(project.name) && f.endsWith('.log') && !f.includes('-backup-'))
    .map(f => path.join(dir, f)) : [];
  return logs.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

function findEngine(project) {
  const isEngine = dir => dir && fs.existsSync(path.join(dir, 'Engine', 'Build', 'BatchFiles'));
  if (process.env.UE_ROOT) return isEngine(process.env.UE_ROOT) ? process.env.UE_ROOT : stop(`UE_ROOT has no Engine folder: ${process.env.UE_ROOT}`);
  const version = project.version || JSON.parse(fs.readFileSync(project.file, 'utf8').replace(/^\uFEFF/, '')).EngineAssociation;
  const candidates = [];
  try { // the Epic Games Launcher keeps a list of what it installed
    const list = JSON.parse(fs.readFileSync(path.join(process.env.ProgramData, 'Epic', 'UnrealEngineLauncher', 'LauncherInstalled.dat'), 'utf8'));
    candidates.push(...list.InstallationList.filter(i => i.AppName === `UE_${version}`).map(i => i.InstallLocation));
  } catch { /* no launcher */ }
  const log = newestLog(project); // the editor writes down where it runs from, which also covers source builds
  if (log) candidates.push((fs.readFileSync(log, 'utf8').match(/LogInit: Base Directory: (.+?)[\\/]Engine[\\/]Binaries/) || [])[1]);
  for (const drive of 'CDEFGH') for (const dir of ['', 'Program Files/Epic Games/', 'Epic Games/']) candidates.push(`${drive}:/${dir}UE_${version}`);
  return candidates.find(isEngine) || null;
}

// ---- editor connection: MCP over HTTP, one short session per command ----

function editorUrl(project) {
  try {
    const url = JSON.parse(fs.readFileSync(path.join(project.dir, '.mcp.json'), 'utf8')).mcpServers['unreal-mcp'].url;
    if (url) return new URL(url);
  } catch { /* not set up yet */ }
  return new URL('http://127.0.0.1:8000/mcp');
}

async function withEditor(project, work, { minutes = 15 } = {}) {
  const url = editorUrl(project);
  let session; let lastId = 0;
  // Without text/event-stream in Accept the server answers with one plain JSON body.
  const send = (verb, message) => new Promise((resolve, reject) => {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (session) headers['Mcp-Session-Id'] = session;
    const request = http.request(url, { method: verb, headers, agent: false }, response => {
      const parts = [];
      response.on('data', p => parts.push(p));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(parts).toString('utf8') }));
      response.on('error', reject);
    });
    request.setTimeout(minutes * 60000, () => request.destroy(Object.assign(new Error(), { late: true })));
    request.on('error', e => reject(new Error(e.late ? `no answer in ${minutes} minutes` : `the editor does not answer at ${url}. Is it open? If it is, type ModelContextProtocol.StartServer in its console, or run ue setup with the editor closed`)));
    request.end(message && JSON.stringify({ jsonrpc: '2.0', ...message }));
  });
  const ask = async (method, params) => {
    const answer = await send('POST', { id: ++lastId, method, params });
    let body; try { body = JSON.parse(answer.body); } catch { stop(`the editor answered ${answer.status} to ${method}`); }
    if (body.error) stop(`${method}: ${body.error.message}`);
    return { result: body.result, headers: answer.headers };
  };
  const tool = async (name, args) => (await ask('tools/call', { name, arguments: args })).result;

  const hello = await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'unreal-lean-build', version: '1.0' } });
  session = hello.headers['mcp-session-id'];
  await send('POST', { method: 'notifications/initialized' });
  try { return await work(tool); } finally { await send('DELETE').catch(() => {}); }
}

const textOf = result => (result.content || []).map(c => c.text || '').join('');

async function toolsets(tool) {
  const names = [...textOf(await tool('list_toolsets', {})).matchAll(/^- ([\w.]+)(?=:|$)/gm)].map(m => m[1]);
  return names.length ? names : stop('the editor offers no toolsets. It may still be starting, or the plugins are off (ue setup)');
}

const lastPart = name => name.split('.').pop();

async function callTool(tool, name, args) {
  const dot = name.lastIndexOf('.');
  if (dot < 1) stop(`write it as Toolset.Tool. "ue tools ${name}" finds the toolset`);
  const wanted = name.slice(0, dot);
  const all = await toolsets(tool);
  const hits = all.includes(wanted) ? [wanted] : all.filter(t => lastPart(t) === lastPart(wanted));
  if (hits.length !== 1) stop(hits.length ? `several toolsets match: ${hits.join(', ')}` : `no toolset "${wanted}". It may still be loading, or its plugin is off (ue tools lists them)`);
  return tool('call_tool', { toolset_name: hits[0], tool_name: name.slice(dot + 1), arguments: args });
}

/** Turns a tool result into short text. Pictures and long texts go to files. */
function show(project, result) {
  const out = [];
  for (const item of result.content || []) {
    if (item.data) {
      const file = scratch(project, `picture-${Date.now()}-${out.length}.${(item.mimeType || 'image/png').split('/')[1]}`);
      fs.writeFileSync(file, Buffer.from(item.data, 'base64'));
      out.push(`picture: ${file}`);
      continue;
    }
    let value = item.text || '';
    try {
      const json = JSON.parse(value);
      value = json && typeof json === 'object' && 'returnValue' in json ? json.returnValue : json;
      if (typeof value !== 'string') value = JSON.stringify(value);
    } catch { /* plain text */ }
    out.push(value);
  }
  const text = out.join('\n').trim() || 'ok';
  if (result.isError) process.exitCode = 1;
  if (text.length <= MAX_PRINT) return result.isError ? `ERROR: ${text}` : text;
  const file = scratch(project, `result-${Date.now()}.txt`);
  const old = fs.readdirSync(path.dirname(file)).filter(f => /^result-\d+\.txt$/.test(f)).sort().slice(0, -9);
  for (const f of old) fs.rmSync(path.join(path.dirname(file), f), { force: true });
  fs.writeFileSync(file, text);
  return `${text.slice(0, MAX_PRINT)}\n... ${text.length - MAX_PRINT} more characters in ${file}`;
}

function readArguments(words) {
  if (words[0] === '-') return JSON.parse(fs.readFileSync(0, 'utf8'));
  if (words[0] && words[0].startsWith('{')) return JSON.parse(words.join(' '));
  return Object.fromEntries(words.map(word => {
    const at = word.indexOf('=');
    if (at < 1) stop(`"${word}" is not key=value`);
    const value = word.slice(at + 1);
    try { return [word.slice(0, at), JSON.parse(value)]; } catch { return [word.slice(0, at), value]; }
  }));
}

// ---- log ----

const TALK = ['LogTemp', 'LogBlueprintUserMessages'];
// The editor repeats these about itself, whatever the project does. ue log find still shows them.
const NOISE = /^Log(HttpConnection|AudioMixer|ModelContextProtocol|EditorDataStorage|TextureGraph)|^LogAutomationTest: Error: Condition failed$|^LogTemp: (.*UE::UnifiedErrorTest|FError that has been (invalidated|moved from): :::)/;

function parseLog(text) {
  return text.split(/\r?\n/).map(raw => {
    const line = raw.replace(/^\[[^\]]*\]\[[^\]]*\]/, '');
    const m = line.match(/^(\w+): (?:(Fatal|Error|Warning|Display): )?(.*)/);
    return m ? { category: m[1], level: m[2], line } : { line };
  });
}

function problems(project, entries) {
  const rank = { Fatal: 0, Error: 0, Warning: 1 };
  const groups = new Map();
  for (const e of entries) {
    if (!(e.level in rank) || NOISE.test(e.line)) continue;
    const own = /\/Game\//.test(e.line) || e.line.includes(project.name);
    // The editor warns a lot about itself: one line per category is enough for that.
    const key = own || e.level !== 'Warning' || TALK.includes(e.category) ? e.line.replace(/0x[\da-f]+|\d+/gi, '#') : e.category;
    const g = groups.get(key) || { ...e, count: 0, order: rank[e.level] * 2 + (own ? 0 : 1) };
    g.count++; groups.set(key, g);
  }
  const sorted = [...groups.values()].sort((a, b) => a.order - b.order || b.count - a.count);
  const lines = sorted.slice(0, 20).map(g => `${g.count > 1 ? `${g.count}x ` : ''}${g.line.slice(0, 240)}`);
  if (sorted.length > 20) lines.push(`... and ${sorted.length - 20} more kinds (ue log find "Error:")`);
  return lines;
}

function log(project, [mode, pattern, around = '2']) {
  const file = newestLog(project) || stop('no log yet: the editor has not run in this project');
  const bytes = fs.readFileSync(file);
  const mark = scratch(project, 'log-seen.json');
  if (mode === 'find') {
    const lines = bytes.toString('utf8').split(/\r?\n/); const re = new RegExp(pattern || stop('ue log find <regex>'), 'i');
    const hits = lines.flatMap((l, i) => (re.test(l) ? [i] : []));
    const keep = new Set(hits.slice(-10).flatMap(i => Array.from({ length: 2 * around + 1 }, (_, k) => i - around + k)));
    return [`${hits.length} lines match${hits.length > 10 ? ', the last 10' : ''}:`,
      ...[...keep].filter(i => lines[i]).sort((a, b) => a - b).map(i => `${i + 1}: ${lines[i].slice(0, 300)}`)].join('\n');
  }
  let from = 0;
  if (mode === 'new') {
    try { const seen = JSON.parse(fs.readFileSync(mark, 'utf8')); if (seen.file === file && seen.size <= bytes.length) from = seen.size; } catch { /* first look */ }
  } else if (mode) stop('ue log, ue log new or ue log find <regex>');
  fs.writeFileSync(mark, JSON.stringify({ file, size: bytes.length }));
  const entries = parseLog(bytes.subarray(from).toString('utf8'));
  const out = problems(project, entries);
  if (mode === 'new') {
    const own = new Set([...TALK, ...ownCategories(path.join(project.dir, 'Source'))]);
    out.push(...entries.filter(e => own.has(e.category) && !NOISE.test(e.line) && !/Fatal|Error|Warning/.test(e.level)).slice(-30).map(e => e.line.slice(0, 240)));
  }
  return out.join('\n') || 'no problems';
}

function ownCategories(source) {
  if (!fs.existsSync(source)) return [];
  return fs.readdirSync(source, { recursive: true }).filter(f => /\.(cpp|h)$/.test(f))
    .flatMap(f => [...fs.readFileSync(path.join(source, f), 'utf8').matchAll(/DEFINE_LOG_CATEGORY\w*\(\s*(\w+)/g)].map(m => m[1]));
}

// ---- build ----

const pathHint = project => (project.dir.length > LONG_PATH
  ? `\npath too long: the project folder takes ${project.dir.length} characters, and Windows build tools stop at 260 for the whole path. Move the project to a short path, such as C:/dev/${project.name}` : '');

/** What Unreal's build tool wrote down since `since`. Live Coding only says that it failed, the reason is here. */
function buildToolLog(project, since) {
  const files = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'UnrealBuildTool', 'Log.txt'),
    path.join(findEngine(project) || '', 'Engine', 'Programs', 'UnrealBuildTool', 'Log.txt')];
  const file = files.find(f => f && fs.existsSync(f) && fs.statSync(f).mtimeMs >= since);
  return file ? fs.readFileSync(file, 'utf8') : '';
}

/** Keeps the error lines. If a failed build has none, its last lines say why. */
function buildReport(project, output, failed, since, status = '') {
  const here = new RegExp(project.dir.replace(/[.*+?^${}()|[\]]/g, '\\$&').replace(/[\\/]+/g, '[\\\\/]+') + '[\\\\/]+', 'gi');
  const clean = text => text.split(/\r?\n/).map(l => l.trim().replace(here, '')).filter(Boolean);
  const errorsIn = text => [...new Set(clean(text).filter(l => /\berror(?: \w+\d+)?\s*:|longer than 260 characters/i.test(l)))];
  const lines = clean(output);
  let errors = errorsIn(output);
  if (failed && !errors.length) { const more = buildToolLog(project, since); errors = errorsIn(more); output += more && `\n\n${more}`; }
  if (!failed && !errors.length) return 'build ok';
  process.exitCode = 1;
  const file = scratch(project, 'last-build.txt');
  fs.writeFileSync(file, output);
  const shown = errors.length ? errors.slice(0, 12) : lines.slice(-12);
  return [`build FAILED (${status ? `${status}, ` : ''}${errors.length} errors, everything in ${file})`, ...shown.map(l => l.slice(0, 400))].join('\n') + (errors.length ? '' : pathHint(project));
}

function fullBuild(project) {
  const source = path.join(project.dir, 'Source');
  const target = fs.existsSync(source) && fs.readdirSync(source).find(f => f.endsWith('Editor.Target.cs'));
  if (!target) stop('nothing to build: this project has no C++ (no Source/*Editor.Target.cs)');
  const engine = findEngine(project) || stop('engine not found: set UE_ROOT to the folder that contains Engine/');
  const bat = path.join(engine, 'Engine', 'Build', 'BatchFiles', 'Build.bat');
  const since = Date.now();
  const run = spawnSync(`"${bat}" ${target.replace('.Target.cs', '')} Win64 Development "-Project=${project.file}" -WaitMutex`,
    { shell: true, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (run.error) throw run.error;
  return buildReport(project, run.stdout + run.stderr, run.status !== 0, since);
}

async function liveBuild(project) {
  return withEditor(project, async tool => {
    const call = async name => {
      const result = await callTool(tool, `LiveCodingToolset.${name}`, {});
      if (result.isError) stop(`${name}: ${textOf(result)}`);
      return textOf(result);
    };
    await call('EnableLiveCoding');
    for (let i = 0; !/true/i.test(await call('IsLiveCodingReady')); i++) {
      if (i === 60) stop('Live Coding did not start in a minute');
      await wait(1000);
    }
    // The editor says it is ready even when the Live Coding console has died, and the compile then never ends.
    if (process.platform === 'win32' && !spawnSync('tasklist', ['/FI', 'IMAGENAME eq LiveCodingConsole.exe'], { encoding: 'utf8' }).stdout.includes('LiveCodingConsole')) {
      stop(`the Live Coding console closed right after it started. Close the editor and use ue build${pathHint(project)}`);
    }
    const since = Date.now();
    const text = await call('CompileLiveCoding');
    let output = text; try { output = String(JSON.parse(text).returnValue); } catch { /* plain text */ }
    const status = (output.match(/Result:\s*(\w+)/i) || output.match(/(\w+)/) || [, 'no answer'])[1];
    return buildReport(project, output, !/^(success|nochanges|no)$/i.test(status), since, status);
  }, { minutes: 10 });
}

// ---- opening and closing the editor ----

const answers = project => withEditor(project, toolsets, { minutes: 1 }).then(() => true, () => false);

const inEditor = (project, code) => withEditor(project, tool => callTool(tool, 'PythonScriptingTools.execute_python', { script: { language: 'Python', content: code } }), { minutes: 1 });

/** Name of the project in the editor that answers. It can be another project, because all of them use the same port. */
async function answeringProject(project) {
  const text = textOf(await inEditor(project, "'PROJECT ' + unreal.Paths.get_project_file_path() + ' END'"));
  return path.basename((text.match(/PROJECT (.*?) END/) || stop(`could not tell which project is open: ${text.slice(0, 300)}`))[1], '.uproject');
}

/** Ids of the editor processes that have this project open, also while they are still starting. */
function editorProcesses(project) {
  if (process.platform !== 'win32') return [];
  const run = spawnSync('powershell', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "Name='UnrealEditor.exe'" | Where-Object { $_.CommandLine -like ('*' + $env:UE_NAME + '.uproject*') } | ForEach-Object { $_.ProcessId }`],
    { encoding: 'utf8', env: { ...process.env, UE_NAME: project.name } });
  return (run.stdout || '').match(/\d+/g) || [];
}

async function openEditor(project, hidden) {
  if (await answers(project)) {
    const open = await answeringProject(project);
    return open === project.name ? 'the editor is already open' : stop(`the open editor has another project: ${open}. Close it first`);
  }
  const engine = findEngine(project) || stop('engine not found: set UE_ROOT to the folder that contains Engine/');
  const has = (...p) => fs.existsSync(path.join(project.dir, ...p));
  if (has('Source') && !has('Binaries', 'Win64', 'UnrealEditor.modules')) stop('build it first (ue build), otherwise the editor waits for a click');
  let ended = '';
  if (!editorProcesses(project).length) { // otherwise it is still starting from an earlier call
    const editor = spawn(path.join(engine, 'Engine', 'Binaries', 'Win64', 'UnrealEditor.exe'), [project.file, '-nosplash', ...(hidden ? ['-RenderOffscreen', '-unattended'] : [])], { detached: true, stdio: 'ignore' });
    editor.on('exit', code => { ended = `the editor closed by itself (code ${code}). See ue log`; }).on('error', e => { ended = e.message; });
    editor.unref();
  }
  for (const start = Date.now(); Date.now() - start < 9 * 60000;) {
    await wait(3000);
    if (ended) stop(ended);
    if (await answers(project)) return `editor ready after ${Math.round((Date.now() - start) / 1000)} s`;
  }
  return stop('the editor is still starting after 9 minutes. Run ue open again to keep waiting, or look if a window waits for a click');
}

async function closeEditor(project) {
  const open = await answeringProject(project);
  if (open !== project.name) stop(`the open editor has another project: ${open}`);
  const state = textOf(await inEditor(project, `u = unreal.EditorLoadingAndSavingUtils
'UNSAVED ' + ' '.join(str(p.get_name()) for p in list(u.get_dirty_map_packages()) + list(u.get_dirty_content_packages())) + ' END'`));
  const [, unsaved] = state.match(/UNSAVED (.*?) ?END/) || stop(`could not check for unsaved work: ${state.slice(0, 300)}`);
  if (unsaved) stop(`unsaved: ${unsaved}. Save them, or ask the user`);
  await inEditor(project, 'unreal.SystemLibrary.quit_editor()').catch(() => {}); // it may close before it answers
  for (let i = 0; i < 40; i++) { await wait(1500); if (!await answers(project) && !editorProcesses(project).length) return 'editor closed'; }
  return stop('the editor is still open. Is a window waiting for a click?');
}

/** Runs one Windows function on the main window ($h) of each of these processes. */
function windowCall(ids, signature, code) {
  const script = `$n = Add-Type -Name W -Namespace U -PassThru -MemberDefinition '[DllImport("user32.dll")] public static extern bool ${signature};'
foreach ($id in $env:UE_IDS.Split(',')) { $h = (Get-Process -Id $id).MainWindowHandle; ${code} }`;
  return spawnSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', env: { ...process.env, UE_IDS: ids.join(',') } });
}

/** Tests on a minimised editor fail falsely, so ue py and ue call say it. */
function warnIfMinimised(project) {
  const ids = editorProcesses(project);
  if (ids.length && /True/.test(windowCall(ids, 'IsIconic(IntPtr h)', '$n::IsIconic($h)').stdout)) console.error('WARNING: the editor window is minimised, so UI texts and pictures are not updated. Run ue show, then repeat this');
}

/** A minimised editor draws no game UI and takes no pictures. This restores its window without taking the focus. */
function showEditor(project) {
  if (process.platform !== 'win32') stop('ue show works on Windows only');
  const ids = editorProcesses(project);
  if (!ids.length) stop('no open editor with this project');
  const run = windowCall(ids, 'ShowWindowAsync(IntPtr h, int c)', "if ($h -ne 0) { [void]$n::ShowWindowAsync($h, 4); 'shown' } else { 'no window' }");
  if (/no window/.test(run.stdout)) stop('this editor has no window. If it was opened with ue open hidden, run ue close and then ue open');
  return (run.stdout || '').includes('shown') ? 'editor window restored' : stop(`could not restore the window ${(run.stderr || '').trim().slice(0, 200)}`);
}

// ---- commands ----

async function main([command, ...rest]) {
  if (!command || command === 'help') return HELP;
  if (command === 'new') {
    const name = rest[0] || stop('ue new <Name>'); const dir = process.cwd();
    const engine = findEngine({ dir, name, version: '5.9' }) || stop('Unreal 5.9 not found: set UE_ROOT to the folder that contains Engine/');
    const setup = require('./setup'); const file = setup.create(dir, name, engine);
    return `created ${name}.uproject\n${setup.setup(file, engine).replace(/\nnext: .*/, '')}\nnext: ue build, ue open${pathHint({ dir, name })}`;
  }
  const project = findProject();
  const editor = work => withEditor(project, work);
  if (command === 'py' || command === 'call') warnIfMinimised(project);
  switch (command) {
    case 'setup': return require('./setup').setup(project.file, findEngine(project), rest) + pathHint(project);
    case 'open': return rest.length && rest[0] !== 'hidden' ? stop('ue open or ue open hidden') : openEditor(project, rest[0] === 'hidden');
    case 'close': return closeEditor(project);
    case 'show': return showEditor(project);
    case 'log': return log(project, rest);
    case 'build': return rest[0] === 'live' ? liveBuild(project) : rest.length ? stop('ue build or ue build live') : fullBuild(project);
    case 'call': return editor(async tool => show(project, await callTool(tool, rest[0] || stop('ue call <Toolset.Tool>'), readArguments(rest.slice(1)))));
    case 'py': return editor(async tool => show(project, await callTool(tool, 'PythonScriptingTools.execute_python',
      { script: { language: 'Python', content: fs.readFileSync(0, 'utf8') } })));
    case 'tools': return editor(async tool => {
      const names = await toolsets(tool);
      if (!rest[0]) return names.map(lastPart).join(' ');
      const re = new RegExp(rest[0], 'i'); const found = [];
      for (let i = 0; i < names.length; i += 10) {
        const answer = await tool('describe_toolsets', { toolset_names: names.slice(i, i + 10) });
        if (answer.isError) stop(textOf(answer));
        for (const [set, info] of Object.entries(JSON.parse(textOf(answer)).toolsets)) {
          for (const t of info.tools || []) if (re.test(t.name)) found.push(`${set}.${lastPart(t.name)}: ${(t.description || '').split('\n')[0].slice(0, 120)}`);
        }
      }
      return found.length ? `${found.slice(0, 30).join('\n')}${found.length > 30 ? `\n... ${found.length - 30} more, narrow the regex` : ''}` : 'no tool matches';
    });
    default: return stop(`unknown command "${command}"\n${HELP}`);
  }
}

/** One line per command in Saved/unreal-lean/used.log, so that anyone can see what was run and whether it worked. */
function note(words, started, text) {
  try {
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    const what = words.slice(0, words[0] === 'call' ? 2 : 3).join(' ');
    const line = [new Date().toISOString(), process.exitCode ? 'FAILED' : 'ok', `${seconds}s`, `ue ${what}`, process.exitCode ? text.split('\n')[0].slice(0, 200) : ''];
    fs.appendFileSync(scratch(findProject(), 'used.log'), `${line.join('\t').trim()}\n`);
  } catch { /* outside a project */ }
}

const words = process.argv.slice(2); const started = Date.now();
main(words).then(text => { console.log(text); note(words, started, text); },
  error => { process.exitCode = 1; console.error(`ue: ${error.message}`); note(words, started, error.message); });
