"""Self-check: bash scripts/ue.sh selftest. Uses a stand-in for the UE 5.9 MCP server, so no editor is needed."""
import json, os, re, shutil, subprocess, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

WINDOWS = os.name == 'nt'
root = Path(tempfile.mkdtemp(prefix='ue test ')).resolve()  # the space is on purpose
game, engine = root / 'My Game', root / 'engine'
bad = []

TOOLS = {
    'LiveCodingToolset.LiveCodingToolset': ['EnableLiveCoding', 'IsLiveCodingReady', 'CompileLiveCoding'],
    'editor_toolset.toolsets.python_scripting.PythonScriptingTools': ['execute_python'],
    'EditorToolset.EditorAppToolset': ['StartPIE', 'Echo', 'Picture', 'Long'],
}


class State:
    sessions, opened, compile, ready, empty, project, unsaved = set(), 0, 'Success', 0, False, 'MyGame', ''


class Server(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def answer(self, status=200, body=None, **headers):
        data = json.dumps(body).encode() if body is not None else b''
        self.send_response(status)
        for key, value in {**headers, 'Content-Length': len(data)}.items():
            self.send_header(key.replace('_', '-'), str(value))
        self.end_headers()
        self.wfile.write(data)

    def do_DELETE(self):
        known = self.headers['Mcp-Session-Id'] in State.sessions
        State.sessions.discard(self.headers['Mcp-Session-Id'])
        self.answer(202 if known else 400)

    def do_POST(self):
        m = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        reply = lambda headers={}, **body: self.answer(200, {'jsonrpc': '2.0', 'id': m['id'], **body}, **headers)
        say = lambda value, error=False: reply(result={'content': [{'type': 'text', 'text': value if isinstance(value, str) else json.dumps(value)}], 'isError': error})
        if m['method'] == 'initialize':
            State.opened += 1
            State.sessions.add(f's{State.opened}')
            return reply({'Mcp_Session_Id': f's{State.opened}'}, result={})
        if self.headers['Mcp-Session-Id'] not in State.sessions:
            return self.answer(404)
        if 'id' not in m:
            return self.answer(202)
        name, a = m['params']['name'], m['params']['arguments']
        if name == 'list_toolsets':
            return say('' if State.empty else '\n'.join(f'- {t}: Does things.\nMore text' for t in TOOLS))
        if name == 'describe_toolsets':
            return say({'toolsets': {n: {'tools': [{'name': f'{n}.{t}', 'description': f'About {t}'} for t in TOOLS[n]]} for n in a['toolset_names']}, 'errors': {}})
        if name != 'call_tool':
            return reply(error={'code': -32602, 'message': f'Unknown tool: {name}'})
        tool, given = a['tool_name'], a['arguments']
        if tool not in TOOLS.get(a['toolset_name'], []):
            return say(f"Tool '{tool}' not found", True)
        if tool == 'IsLiveCodingReady':
            State.ready += 1
            return say({'returnValue': State.ready > 1})
        if tool == 'CompileLiveCoding':
            return say({'returnValue': State.compile})
        if tool == 'execute_python':
            code = given['script']['content']
            if "'PROJECT " in code:
                return say({'returnValue': f'PROJECT ../../G/{State.project}.uproject END'})
            if 'UNSAVED' in code:
                return say({'returnValue': f'UNSAVED {State.unsaved} END'})
            if 'quit_editor' in code:
                State.empty = True
                return self.connection.close()
            return say({'returnValue': f"ran {given['script']['language']}: {code}"})
        if tool == 'Echo':
            return say({'returnValue': given})
        if tool == 'Long':
            return say({'returnValue': 'x' * 9000})
        if tool == 'Picture':
            return reply(result={'content': [{'type': 'image', 'data': 'cG5n', 'mimeType': 'image/png'}]})
        return reply(result={'content': []})


def put(file, text):
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_bytes(text.encode())
    file.chmod(0o755)


def check(name, *words, has=(), fails=(), without=(), equal=None, given='', cwd=None, **env):
    run = subprocess.run([sys.executable, '-B', '-X', 'utf8', Path(__file__).with_name('ue.py'), *words], input=given.encode(), capture_output=True, cwd=cwd or game,
                         env={**os.environ, 'UE_ROOT': str(engine), 'LOCALAPPDATA': str(root / 'local'), **env})
    text = (run.stdout + run.stderr).decode().strip()
    parts = [has or fails] if isinstance(has or fails, str) else has or fails
    wrong = [f'missing: {p}' for p in parts if p not in text] + [f'should not be there: {p}' for p in without if p in text]
    if run.returncode != bool(fails) or wrong or equal not in (None, text):
        bad.append(name)
        print(f'FAIL {name}\n{text}\n(exit {run.returncode}) {wrong}')
    return text


def sure(name, true):
    if not true:
        bad.append(name)
        print(f'FAIL {name}')


def build_bat(windows, other):
    put(engine / 'Engine/Build/BatchFiles/Build.bat', f'@echo off\r\n{windows}\r\n' if WINDOWS else f'#!/bin/sh\n{other}\n')


server = ThreadingHTTPServer(('127.0.0.1', 0), Server)
threading.Thread(target=server.serve_forever, daemon=True).start()
port = server.server_port

# setup
put(game / 'MyGame.uproject', '\ufeff{"FileVersion":3,"EngineAssociation":"5.9","Plugins":[{"Name":"Mine","Enabled":false}]}')
put(game / 'Config/DefaultEditorPerProjectUserSettings.ini', f'[/Script/ModelContextProtocol.ModelContextProtocolSettings]\r\nServerPortNumber={port}\r\n[/Script/Other]\r\nA=1\r\n')
for n in ('ModelContextProtocol', 'EditorToolset', 'LiveCodingToolset', 'SceneCaptureToolset', 'InputToolset'):
    put(engine / f'Engine/Plugins/X/{n}/{n}.uplugin', '{}')
put(engine / 'Engine/Build/Build.version', '{"MajorVersion":5,"MinorVersion":9}')
build_bat('echo %*\r\necho Result: Succeeded', 'echo "$@"\necho "Result: Succeeded"')
check('setup', 'setup', 'NoSuch', has=('turned on ModelContextProtocol', 'not in this engine: NoSuch', 'auto start: turned on', 'added unreal-mcp', 'open the editor again'))
check('setup again', 'setup', has=('already on', 'already there'), without=['next:'])
plugins = json.loads((game / 'MyGame.uproject').read_text())['Plugins']
sure('setup keeps the plugins', plugins[0] == {'Name': 'Mine', 'Enabled': False} and len(plugins) == 6)
ini = (game / 'Config/DefaultEditorPerProjectUserSettings.ini').read_bytes().decode()
sure('setup keeps the settings', 'bAutoStartServer=True' in ini and f'ServerPortNumber={port}' in ini and '[/Script/Other]\r\nA=1' in ini)

# tools
check('tools', 'tools', has='LiveCodingToolset PythonScriptingTools EditorAppToolset')
check('tools regex', 'tools', 'PIE', has='EditorToolset.EditorAppToolset.StartPIE: About StartPIE')
check('call values', 'call', 'EditorAppToolset.Echo', 'n=2', 'on=true', 's=a b', has='{"n":2,"on":true,"s":"a b"}')
check('call stdin', 'call', 'EditorToolset.EditorAppToolset.Echo', '-', given='{"world":{"refPath":"/Game/Maps/A.A"}}', has='/Game/Maps/A.A')
check('call without result', 'call', 'EditorAppToolset.StartPIE', equal='ok')
sure('long result', len(check('long result', 'call', 'EditorAppToolset.Long', has='3000 more characters')) < 6300)
picture = check('picture', 'call', 'EditorAppToolset.Picture', has='picture: ')
sure('picture file', Path(picture.removeprefix('picture: ')).read_bytes() == b'png')
check('unknown tool', 'call', 'EditorAppToolset.Nope', fails=('ERROR', 'not found'))
check('unknown toolset', 'call', 'Nope.Tool', fails='no toolset "Nope"')
check('no toolset', 'call', 'StartPIE', fails='Toolset.Tool')
check('python', 'py', given='print("é")\n1+1', equal='ran Python: print("é")\n1+1')

# live build. It looks for a running Live Coding console, so the check brings its own: another program under that name.
console = None
if WINDOWS:
    shutil.copy(Path(os.environ['SystemRoot'], 'System32/PING.EXE'), root / 'LiveCodingConsole.exe')
    console = subprocess.Popen([root / 'LiveCodingConsole.exe', '-n', '600', '127.0.0.1'], stdout=subprocess.DEVNULL)
check('live build', 'build', 'live', has='build ok')
State.compile = "Failure\nLogLiveCoding: x\n" + "E:\\g\\Coin.cpp(12): error C2065: 'Foo': undeclared identifier\n" * 2
check('live build error', 'build', 'live', fails=('1 errors', 'C2065'), without=['LogLiveCoding'])
State.compile = 'Result: Failure\n\nCompile Output:\nLive coding failed, please see Live console for more information'
tool_log = root / 'local/UnrealBuildTool/Log.txt'
put(tool_log, f"[1/7] Compile [x64] A.cpp\n{game / 'Source/A.cpp'}(169,21): error C2662: cannot convert\n")
os.utime(tool_log, (time.time() + 60,) * 2)
check('live build, reason in the build tool log', 'build', 'live', fails=('Failure, 1 errors', f"\n{Path('Source/A.cpp')}(169,21): error C2662: cannot convert"))
os.utime(tool_log, (time.time() - 60,) * 2)
check('live build, only an old build tool log', 'build', 'live', fails='see Live console', without=['C2662'])
State.compile = 'CompileStillActive'
check('live build busy', 'build', 'live', fails='CompileStillActive')
State.compile = 'Compiling\nResult: Success'
check('live build with a result line', 'build', 'live', has='build ok')
State.compile = 'Failure\nLive Coding canceled'
check('live build without error lines', 'build', 'live', fails='canceled')
if console:
    console.kill()
    console.wait()
    if b'LiveCodingConsole' not in subprocess.run(['tasklist'], capture_output=True).stdout:  # a real editor may be open
        check('live build without a console', 'build', 'live', fails='console closed')

# opening and closing
check('open with a wrong word', 'open', 'hiden', fails='ue open hidden')
check('open twice', 'open', has='already open')
State.unsaved = 'Main'
check('close with unsaved work', 'close', fails='unsaved: Main')
State.unsaved, State.project = '', 'Other'
check('close another project', 'close', fails='another project: Other')
check('open while another project is open', 'open', fails='another project: Other')
State.project = 'MyGame'
sure('every session is closed', not State.sessions and State.opened > 10)
check('close', 'close', has='editor closed')
check('editor still starting', 'tools', fails='still be starting')
State.empty = False

# build
check('nothing to build', 'build', fails='no C++')
put(game / 'Source/MyGameEditor.Target.cs', '')
put(game / 'Source/MyGame/A.cpp', 'DEFINE_LOG_CATEGORY_STATIC(LogCoins, Log, All);')
check('build', 'build', has='build ok')
build_bat('echo %1 %2 %3 %4\r\nexit /b 6', 'echo "$1 $2 $3 $4"\nexit 6')
check('build blocked', 'build', fails='-Project=MyGame.uproject')  # one word, although the folder has a space
check('wrong engine folder', 'build', fails='no Engine folder', UE_ROOT=str(root))

# log
check('no log', 'log', fails='no log yet')
log = game / 'Saved/Logs/MyGame.log'
put(log, '[2026.12.27-12.18.42:355][  0]LogX: Warning: item 1 slow\n[2026.12.27-12.18.42:355][  1]LogX: Warning: item 2 slow\n[2026.12.27-12.18.43:355][  2]LogY: Error: /Game/Maps/A broken\nLogX: fine\n')
put(game / 'Saved/Logs/MyGame-backup-1.log', 'LogX: Error: old\n')
check('log', 'log', equal='LogY: Error: /Game/Maps/A broken\n2x LogX: Warning: item 1 slow')
check('log new, nothing', 'log', 'new', equal='no problems')
with log.open('ab') as f:
    f.write(b'LogCoins: 3 left\nLogX: noise\nLogHttpConnection: Error: socket_send_failure\nLogAutomationTest: Error: Condition failed\n'
            b'LogTemp: Error with param: UE::UnifiedErrorTest::WithInt: [x]\nLogTemp: FError that has been moved from: ::: []\nLogTemp: Warning: hm\n')
check('log new', 'log', 'new', equal='LogTemp: Warning: hm\nLogCoins: 3 left')
sure('log find', check('log find', 'log', 'find', 'BROKEN', '1', has='1 lines match').count('\n') == 3)
check('log find, bad regex', 'log', 'find', '(', fails='ue: ')
used = (game / 'Saved/unreal-lean/used.log').read_text()
sure('used.log', re.search(r'\tok\t[\d.]+s\tue setup NoSuch\n', used) and re.search(r'\tFAILED\t[\d.]+s\tue call Nope\.Tool\tno toolset', used) and 'n=2' not in used)

server.shutdown()
server.server_close()
check('editor closed', 'tools', fails=('does not answer', 'StartServer'))

# new projects
fresh, deep, old = root / 'n', root / ('x' * 90), root / 'old'
fresh.mkdir()
deep.mkdir()
check('new', 'new', 'Coins', cwd=fresh, has=('created Coins.uproject', 'turned on ModelContextProtocol', 'next: ue build'), without=['open the editor again'])
sure('new files', json.loads((fresh / 'Coins.uproject').read_text())['Modules'][0]['Name'] == 'Coins' and (fresh / 'Source/CoinsEditor.Target.cs').exists() and 'class Coins :' in (fresh / 'Source/Coins/Coins.Build.cs').read_text())
check('new twice', 'new', 'Coins', cwd=fresh, fails='already has a project')
put(fresh / '.mcp.json', f'{{"mcpServers":{{"unreal-mcp":{{"url":"http://127.0.0.1:{port}/mcp"}}}}}}')  # not port 8000, where a real editor may be open
check('open before a build', 'open', cwd=fresh, fails='build it first')
check('new with a long path', 'new', 'Coins', cwd=deep, has='path too long')
put(old / 'Old.uproject', '{"EngineAssociation":"5.7"}')
check('project of another version', 'setup', cwd=old, fails='made for Unreal 5.7')
sure('nothing changed in it', [f.name for f in old.iterdir() if f.name != 'Saved'] == ['Old.uproject'])
check('unknown command', 'bp', fails=('unknown command', 'ue setup'))

shutil.rmtree(root, ignore_errors=True)
print(f"some checks failed: {', '.join(bad)}" if bad else 'all checks passed')
sys.exit(bool(bad))
