// Self-check: node scripts/test.js. Uses a stand-in for the UE 5.9 MCP server, so no editor is needed.
'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ue test ')); // the space is on purpose
const dir = path.join(root, 'My Game'); const engine = path.join(root, 'engine');
const put = (file, text, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }); };
const ue = (args, { input, env, cwd = dir } = {}) => new Promise(done => {
  const child = execFile(process.execPath, [path.join(__dirname, 'ue.js'), ...args], { cwd, env: { ...process.env, UE_ROOT: engine, LOCALAPPDATA: path.join(root, 'local'), ...env } },
    (error, out, err) => done({ code: error ? error.code : 0, text: (out + err).trim() }));
  child.stdin.on('error', () => {}); child.stdin.end(input || '');
});

const TOOLS = {
  'LiveCodingToolset.LiveCodingToolset': ['EnableLiveCoding', 'IsLiveCodingReady', 'CompileLiveCoding'],
  'editor_toolset.toolsets.python_scripting.PythonScriptingTools': ['execute_python'],
  'EditorToolset.EditorAppToolset': ['StartPIE', 'Echo', 'Picture', 'Long'],
};
let sessions = new Set(); let opened = 0; let compile = 'Success'; let ready = 0; let empty = false; let openProject = 'MyGame'; let unsaved = '';
const server = http.createServer((request, response) => {
  let body = ''; request.on('data', d => { body += d; }).on('end', () => {
    const id = request.headers['mcp-session-id'];
    if (request.method === 'DELETE') { response.statusCode = sessions.delete(id) ? 202 : 400; return response.end(); }
    const m = JSON.parse(body); const p = m.params || {};
    const reply = o => response.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...o }));
    const say = (value, isError) => reply({ result: { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], isError: !!isError } });
    if (m.method === 'initialize') { const s = `s${++opened}`; sessions.add(s); response.setHeader('Mcp-Session-Id', s); return reply({ result: {} }); }
    if (!sessions.has(id)) { response.statusCode = 404; return response.end(); }
    if (m.id === undefined) { response.statusCode = 202; return response.end(); }
    const a = p.arguments;
    if (p.name === 'list_toolsets') return say(empty ? '' : Object.keys(TOOLS).map(t => `- ${t}: Does things.\nMore text`).join('\n'));
    if (p.name === 'describe_toolsets') return say({ toolsets: Object.fromEntries(a.toolset_names.map(n => [n, { tools: TOOLS[n].map(t => ({ name: `${n}.${t}`, description: `About ${t}` })) }])), errors: {} });
    if (p.name !== 'call_tool') return reply({ error: { code: -32602, message: `Unknown tool: ${p.name}` } });
    if (!(TOOLS[a.toolset_name] || []).includes(a.tool_name)) return say(`Tool '${a.tool_name}' not found`, true);
    switch (a.tool_name) {
      case 'IsLiveCodingReady': return say({ returnValue: ++ready > 1 });
      case 'CompileLiveCoding': return say({ returnValue: compile });
      case 'execute_python': if (/'PROJECT /.test(a.arguments.script.content)) return say({ returnValue: `PROJECT ../../G/${openProject}.uproject END` });
        if (/UNSAVED/.test(a.arguments.script.content)) return say({ returnValue: `UNSAVED ${unsaved} END` });
        if (/quit_editor/.test(a.arguments.script.content)) { empty = true; return request.destroy(); }
        return say({ returnValue: `ran ${a.arguments.script.language}: ${a.arguments.script.content}` });
      case 'Echo': return say({ returnValue: a.arguments });
      case 'Long': return say({ returnValue: 'x'.repeat(9000) });
      case 'Picture': return reply({ result: { content: [{ type: 'image', data: Buffer.from('png').toString('base64'), mimeType: 'image/png' }] } });
      default: return reply({ result: { content: [] } });
    }
  });
});

async function check(name, args, options, test) {
  const r = await ue(args, options);
  try { test(r); } catch (e) { console.error(`FAIL ${name}\n${r.text}\n(exit ${r.code})\n${e.message}`); process.exitCode = 1; }
}
const has = (...parts) => r => { assert.equal(r.code, 0); for (const p of parts) assert(r.text.includes(p), `missing: ${p}`); };
const fails = (...parts) => r => { assert.equal(r.code, 1); for (const p of parts) assert(r.text.includes(p), `missing: ${p}`); };

server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  put(path.join(dir, 'MyGame.uproject'), '\uFEFF{"FileVersion":3,"EngineAssociation":"5.9","Plugins":[{"Name":"Mine","Enabled":false}]}');
  put(path.join(dir, 'Config/DefaultEditorPerProjectUserSettings.ini'), `[/Script/ModelContextProtocol.ModelContextProtocolSettings]\r\nServerPortNumber=${port}\r\n[/Script/Other]\r\nA=1\r\n`);
  for (const n of ['ModelContextProtocol', 'EditorToolset', 'LiveCodingToolset', 'SceneCaptureToolset', 'InputToolset']) put(path.join(engine, 'Engine/Plugins/X', n, `${n}.uplugin`), '{}');
  put(path.join(engine, 'Engine/Build/BatchFiles/Build.bat'), process.platform === 'win32' ? '@echo off\r\necho %*\r\necho Result: Succeeded\r\n' : '#!/bin/sh\necho "$@"\necho "Result: Succeeded"\n', 0o755);

  await check('setup', ['setup', 'NoSuch'], {}, has('turned on ModelContextProtocol', 'not in this engine: NoSuch', 'auto start: turned on', 'added unreal-mcp'));
  await check('setup again', ['setup'], {}, has('already on', 'already there'));
  const project = JSON.parse(fs.readFileSync(path.join(dir, 'MyGame.uproject'), 'utf8'));
  assert.deepEqual(project.Plugins[0], { Name: 'Mine', Enabled: false }); assert.equal(project.Plugins.length, 6);
  const ini = fs.readFileSync(path.join(dir, 'Config/DefaultEditorPerProjectUserSettings.ini'), 'utf8');
  assert(/bAutoStartServer=True/.test(ini) && ini.includes(`ServerPortNumber=${port}`) && ini.includes('[/Script/Other]\r\nA=1'));

  await check('tools', ['tools'], {}, has('LiveCodingToolset PythonScriptingTools EditorAppToolset'));
  await check('tools regex', ['tools', 'PIE'], {}, has('EditorToolset.EditorAppToolset.StartPIE: About StartPIE'));
  await check('call values', ['call', 'EditorAppToolset.Echo', 'n=2', 'on=true', 's=a b'], {}, has('{"n":2,"on":true,"s":"a b"}'));
  await check('call stdin', ['call', 'EditorToolset.EditorAppToolset.Echo', '-'], { input: '{"world":{"refPath":"/Game/Maps/A.A"}}' }, has('/Game/Maps/A.A'));
  await check('call without result', ['call', 'EditorAppToolset.StartPIE'], {}, has('ok'));
  await check('long result', ['call', 'EditorAppToolset.Long'], {}, r => { assert(r.text.length < 6300); has('3000 more characters')(r); });
  await check('picture', ['call', 'EditorAppToolset.Picture'], {}, r => assert.equal(fs.readFileSync(r.text.replace('picture: ', ''), 'utf8'), 'png'));
  await check('unknown tool', ['call', 'EditorAppToolset.Nope'], {}, fails('ERROR', 'not found'));
  await check('unknown toolset', ['call', 'Nope.Tool'], {}, fails('no toolset "Nope"'));
  await check('no toolset', ['call', 'StartPIE'], {}, fails('Toolset.Tool'));
  await check('python', ['py'], { input: 'print("é")\n1+1' }, has('ran Python: print("é")\n1+1'));
  // ue build live looks for a running Live Coding console, so the check brings its own: node under that name.
  const consoleExe = path.join(root, 'LiveCodingConsole.exe'); fs.copyFileSync(process.execPath, consoleExe);
  const liveConsole = spawn(consoleExe, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  await check('live build', ['build', 'live'], {}, has('build ok'));
  compile = 'Failure\nLogLiveCoding: x\nE:\\g\\Coin.cpp(12): error C2065: \'Foo\': undeclared identifier\nE:\\g\\Coin.cpp(12): error C2065: \'Foo\': undeclared identifier';
  await check('live build error', ['build', 'live'], {}, r => { fails('1 errors', 'C2065')(r); assert(!r.text.includes('LogLiveCoding')); });
  compile = 'Result: Failure\n\nCompile Output:\nLive coding failed, please see Live console for more information';
  const toolLog = path.join(root, 'local/UnrealBuildTool/Log.txt');
  put(toolLog, `[1/7] Compile [x64] A.cpp\n${path.join(dir, 'Source/A.cpp')}(169,21): error C2662: cannot convert\n`); fs.utimesSync(toolLog, new Date(), new Date(Date.now() + 60000));
  await check('live build, reason in the build tool log', ['build', 'live'], {}, fails('Failure, 1 errors', path.join('Source', 'A.cpp') + '(169,21): error C2662: cannot convert'));
  fs.utimesSync(toolLog, new Date(), new Date(Date.now() - 60000));
  await check('live build, only an old build tool log', ['build', 'live'], {}, r => { fails('see Live console')(r); assert(!r.text.includes('C2662')); });
  compile = 'CompileStillActive'; await check('live build busy', ['build', 'live'], {}, fails('CompileStillActive'));
  compile = 'Compiling\nResult: Success'; await check('live build with a result line', ['build', 'live'], {}, has('build ok'));
  await check('open with a wrong word', ['open', 'hiden'], {}, fails('ue open hidden'));
  await check('open twice', ['open'], {}, has('already open'));
  unsaved = 'Main'; await check('close with unsaved work', ['close'], {}, fails('unsaved: Main')); unsaved = '';
  openProject = 'Other'; await check('close another project', ['close'], {}, fails('another project: Other')); await check('open while another project is open', ['open'], {}, fails('another project: Other')); openProject = 'MyGame';
  sessions.clear(); await check('close', ['close'], {}, has('editor closed')); sessions.clear(); empty = false;
  compile = 'Failure\nLive Coding canceled';
  await check('live build without error lines', ['build', 'live'], {}, fails('canceled'));
  await new Promise(done => { liveConsole.on('exit', done); liveConsole.kill(); });
  empty = true; await check('editor still starting', ['tools'], {}, fails('still be starting')); empty = false;
  assert.equal(sessions.size, 0, 'every session is closed'); assert(opened > 10);

  await check('nothing to build', ['build'], {}, fails('no C++'));
  put(path.join(dir, 'Source/MyGameEditor.Target.cs'), ''); put(path.join(dir, 'Source/MyGame/A.cpp'), 'DEFINE_LOG_CATEGORY_STATIC(LogCoins, Log, All);');
  await check('build', ['build'], {}, has('build ok'));
  put(path.join(engine, 'Engine/Build/BatchFiles/Build.bat'), process.platform === 'win32' ? '@echo Unable to build while Live Coding is active.\r\n@exit /b 6\r\n' : '#!/bin/sh\necho "Unable to build while Live Coding is active."\nexit 6\n', 0o755);
  await check('build blocked', ['build'], {}, fails('Live Coding is active'));

  await check('no log', ['log'], {}, fails('no log yet'));
  const file = path.join(dir, 'Saved/Logs/MyGame.log');
  put(file, `LogInit: Base Directory: ${engine}/Engine/Binaries/Win64/\n[2026.12.27-12.18.42:355][  0]LogX: Warning: item 1 slow\n[2026.12.27-12.18.42:355][  1]LogX: Warning: item 2 slow\n[2026.12.27-12.18.43:355][  2]LogY: Error: /Game/Maps/A broken\nLogX: fine\n`);
  put(path.join(dir, 'Saved/Logs/MyGame-backup-1.log'), 'LogX: Error: old\n');
  await check('log', ['log'], {}, r => assert.equal(r.text, 'LogY: Error: /Game/Maps/A broken\n2x LogX: Warning: item 1 slow'));
  await check('log new, nothing', ['log', 'new'], {}, has('no problems'));
  fs.appendFileSync(file, 'LogCoins: 3 left\nLogX: noise\nLogHttpConnection: Error: socket_send_failure\nLogAutomationTest: Error: Condition failed\nLogTemp: Error with param: UE::UnifiedErrorTest::WithInt: [x]\nLogTemp: FError that has been moved from: ::: []\nLogTemp: Warning: hm\n');
  await check('log new', ['log', 'new'], {}, r => assert.equal(r.text, 'LogTemp: Warning: hm\nLogCoins: 3 left'));
  await check('log find', ['log', 'find', 'BROKEN', '1'], {}, r => assert.equal(r.text.split('\n').length, 4));
  await check('engine from the log', ['build'], { env: { UE_ROOT: '' } }, fails('Live Coding is active'));
  const used = fs.readFileSync(path.join(dir, 'Saved/unreal-lean/used.log'), 'utf8');
  assert(/\tok\t[\d.]+s\tue setup NoSuch\n/.test(used) && /\tFAILED\t[\d.]+s\tue call Nope\.Tool\tno toolset/.test(used) && !used.includes('n=2'), used);
  server.close();
  await check('editor closed', ['tools'], {}, fails('does not answer', 'StartServer'));
  put(path.join(engine, 'Engine/Build/Build.version'), '{"MajorVersion":5,"MinorVersion":9}');
  const fresh = path.join(root, 'n'); fs.mkdirSync(fresh);
  await check('new', ['new', 'Coins'], { cwd: fresh }, r => { has('created Coins.uproject', 'turned on ModelContextProtocol', 'next: ue build')(r); assert(!r.text.includes('open the editor again')); });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fresh, 'Coins.uproject'), 'utf8')).Modules[0].Name, 'Coins');
  assert(fs.existsSync(path.join(fresh, 'Source/CoinsEditor.Target.cs')) && fs.existsSync(path.join(fresh, 'Source/Coins/Coins.Build.cs')));
  await check('new twice', ['new', 'Coins'], { cwd: fresh }, fails('already has a project'));
  put(path.join(fresh, '.mcp.json'), `{"mcpServers":{"unreal-mcp":{"url":"http://127.0.0.1:${port}/mcp"}}}`); // not port 8000, where a real editor may be open
  await check('open before a build', ['open'], { cwd: fresh }, fails('build it first'));
  const deep = path.join(root, 'x'.repeat(90)); fs.mkdirSync(deep);
  await check('new with a long path', ['new', 'Coins'], { cwd: deep }, has('path too long'));
  await check('unknown command', ['bp'], {}, fails('unknown command', 'ue setup'));
  fs.rmSync(root, { recursive: true });
  console.log(process.exitCode ? 'some checks failed' : 'all checks passed');
});
