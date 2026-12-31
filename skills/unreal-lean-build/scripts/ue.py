"""Talks to a running Unreal editor (5.9) and its build tool, and prints only what is worth reading. Start it with ue.sh."""
import base64, http.client, json, os, re, subprocess, sys, time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

HELP = """ue new <Name>                  new empty C++ project in this folder, connected to Claude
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
ue py                          run Python from stdin inside the editor"""

MAX_PRINT = 6000
LONG_PATH = 100  # Windows build tools stop at 260 characters, and Unreal's build files need up to about 150 of them
WINDOWS = os.name == 'nt'
failed = False  # a command that has an answer to print, but did not succeed


class Stop(Exception):
    pass


def stop(message):
    raise Stop(message)


def read(file):
    return file.read_text(encoding='utf-8-sig', errors='replace') if file.exists() else ''


def write(file, text):
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(text, encoding='utf-8', newline='')


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))


# ---- project ----

class Project:
    def __init__(self, file):
        self.file, self.dir, self.name = file, file.parent, file.stem

    def scratch(self, name):
        folder = self.dir / 'Saved' / 'unreal-lean'
        folder.mkdir(parents=True, exist_ok=True)
        return folder / name

    def newest_log(self):
        logs = [f for f in (self.dir / 'Saved' / 'Logs').glob('*.log') if f.name.startswith(self.name) and '-backup-' not in f.name]
        return max(logs, key=lambda f: f.stat().st_mtime, default=None)


def find_project():
    for folder in (Path.cwd(), *Path.cwd().parents):
        if file := next(folder.glob('*.uproject'), None):
            return Project(file)
    stop('no .uproject here or above: run this in the project folder')


def find_engine(project=None):
    """The engine that this Python belongs to (ue.sh picked it), if the project is made for the same version."""
    root = Path(os.environ.get('UE_ROOT') or os.path.join(os.path.dirname(sys.executable), *['..'] * 6)).resolve()
    if not (root / 'Engine' / 'Build' / 'BatchFiles').is_dir():
        stop(f'no Engine folder in {root}: set UE_ROOT to the folder that contains Engine/')
    wanted = json.loads(read(project.file)).get('EngineAssociation', '') if project else ''
    if re.fullmatch(r'\d+\.\d+', wanted) and wanted != '5.9':
        stop(f'this project is made for Unreal {wanted}, and this script supports 5.9 only. Nothing was changed')
    return root


# ---- editor connection: MCP over HTTP, one short session per command ----

class Editor:
    def __init__(self, project, minutes=15):
        self.minutes, self.session, self.last_id = minutes, None, 0
        self.url = 'http://127.0.0.1:8000/mcp'
        try:
            self.url = json.loads(read(project.dir / '.mcp.json'))['mcpServers']['unreal-mcp']['url'] or self.url
        except (ValueError, KeyError, TypeError):
            pass  # not set up yet

    def send(self, verb, message=None):
        url = urlsplit(self.url)
        # Without text/event-stream in Accept the server answers with one plain JSON body.
        headers = {'Content-Type': 'application/json', 'Accept': 'application/json'}
        if self.session:
            headers['Mcp-Session-Id'] = self.session
        connection = http.client.HTTPConnection(url.hostname, url.port or 80, timeout=self.minutes * 60)
        try:
            connection.request(verb, url.path or '/', compact({'jsonrpc': '2.0', **message}).encode() if message else None, headers)
            answer = connection.getresponse()
            return answer.status, answer.headers, answer.read().decode('utf-8', 'replace')
        except TimeoutError:
            stop(f'no answer in {self.minutes} minutes')
        except (OSError, http.client.HTTPException):
            stop(f'the editor does not answer at {self.url}. Is it open? If it is, type ModelContextProtocol.StartServer in its console, or run ue setup with the editor closed')
        finally:
            connection.close()

    def ask(self, method, params):
        self.last_id += 1
        status, headers, text = self.send('POST', {'id': self.last_id, 'method': method, 'params': params})
        try:
            body = json.loads(text)
        except ValueError:
            stop(f'the editor answered {status} to {method}')
        if body.get('error'):
            stop(f"{method}: {body['error'].get('message')}")
        return body.get('result') or {}, headers

    def tool(self, name, arguments):
        return self.ask('tools/call', {'name': name, 'arguments': arguments})[0]

    def __enter__(self):
        _, headers = self.ask('initialize', {'protocolVersion': '2025-06-18', 'capabilities': {}, 'clientInfo': {'name': 'unreal-lean-build', 'version': '1.1'}})
        self.session = headers.get('Mcp-Session-Id')
        self.send('POST', {'method': 'notifications/initialized'})
        return self

    def __exit__(self, *_):
        try:
            self.send('DELETE')
        except Stop:
            pass

    def toolsets(self):
        return re.findall(r'^- ([\w.]+)(?=:|$)', text_of(self.tool('list_toolsets', {})), re.M) \
            or stop('the editor offers no toolsets. It may still be starting, or the plugins are off (ue setup)')

    def call(self, name, arguments):
        wanted, dot, tool = name.rpartition('.')
        if not wanted:
            stop(f'write it as Toolset.Tool. "ue tools {name}" finds the toolset')
        names = self.toolsets()
        hits = [wanted] if wanted in names else [n for n in names if last_part(n) == last_part(wanted)]
        if len(hits) != 1:
            stop(f"several toolsets match: {', '.join(hits)}" if hits else f'no toolset "{wanted}". It may still be loading, or its plugin is off (ue tools lists them)')
        return self.tool('call_tool', {'toolset_name': hits[0], 'tool_name': tool, 'arguments': arguments})

    def python(self, code):
        return self.call('PythonScriptingTools.execute_python', {'script': {'language': 'Python', 'content': code}})


def text_of(result):
    return ''.join(c.get('text') or '' for c in result.get('content') or [])


def last_part(name):
    return name.rpartition('.')[2]


def show(project, result):
    """Turns a tool result into short text. Pictures and long texts go to files."""
    global failed
    out, stamp = [], time.time_ns() // 1_000_000
    for item in result.get('content') or []:
        if item.get('data'):
            file = project.scratch(f"picture-{stamp}-{len(out)}.{(item.get('mimeType') or 'image/png').split('/')[1]}")
            file.write_bytes(base64.b64decode(item['data']))
            out.append(f'picture: {file}')
            continue
        value = item.get('text') or ''
        try:
            value = json.loads(value)
            if isinstance(value, dict) and 'returnValue' in value:
                value = value['returnValue']
            if not isinstance(value, str):
                value = compact(value)
        except ValueError:
            pass  # plain text
        out.append(value)
    text = '\n'.join(out).strip() or 'ok'
    failed = bool(result.get('isError'))
    if len(text) <= MAX_PRINT:
        return f'ERROR: {text}' if failed else text
    file = project.scratch(f'result-{stamp}.txt')
    for old in sorted(file.parent.glob('result-*.txt'))[:-9]:
        old.unlink(missing_ok=True)
    write(file, text)
    return f'{text[:MAX_PRINT]}\n... {len(text) - MAX_PRINT} more characters in {file}'


def read_arguments(words):
    if words[:1] == ['-']:
        return json.loads(sys.stdin.read())
    if words and words[0].startswith('{'):
        return json.loads(' '.join(words))
    out = {}
    for word in words:
        key, equals, value = word.partition('=')
        if not key or not equals:
            stop(f'"{word}" is not key=value')
        try:
            out[key] = json.loads(value)
        except ValueError:
            out[key] = value
    return out


def find_tools(project, pattern):
    with Editor(project) as editor:
        names = editor.toolsets()
        if not pattern:
            return ' '.join(map(last_part, names))
        found = []
        for i in range(0, len(names), 10):
            answer = editor.tool('describe_toolsets', {'toolset_names': names[i:i + 10]})
            if answer.get('isError'):
                stop(text_of(answer))
            for toolset, info in json.loads(text_of(answer))['toolsets'].items():
                found += [f"{toolset}.{last_part(t['name'])}: {(t.get('description') or '').split(chr(10))[0][:120]}"
                          for t in info.get('tools') or [] if re.search(pattern, t['name'], re.I)]
    return '\n'.join(found[:30] + ([f'... {len(found) - 30} more, narrow the regex'] if len(found) > 30 else [])) or 'no tool matches'


# ---- log ----

TALK = ['LogTemp', 'LogBlueprintUserMessages']
# The editor repeats these about itself, whatever the project does. ue log find still shows them.
NOISE = re.compile(r'Log(HttpConnection|AudioMixer|ModelContextProtocol|EditorDataStorage|TextureGraph)|LogAutomationTest: Error: Condition failed$'
                   r'|LogTemp: (.*UE::UnifiedErrorTest|FError that has been (invalidated|moved from): :::)')


def parse_log(text):
    """(category, level, line) for each line, without the time stamps."""
    for raw in text.splitlines():
        line = re.sub(r'^\[[^\]]*\]\[[^\]]*\]', '', raw)
        m = re.match(r'(\w+): (?:(Fatal|Error|Warning|Display): )?', line)
        yield (m[1], m[2], line) if m else (None, None, line)


def problems(project, entries):
    rank, groups = {'Fatal': 0, 'Error': 0, 'Warning': 1}, {}
    for category, level, line in entries:
        if level not in rank or NOISE.match(line):
            continue
        own = '/Game/' in line or project.name in line
        # The editor warns a lot about itself: one line per category is enough for that.
        key = re.sub(r'0x[\da-f]+|\d+', '#', line, flags=re.I) if own or level != 'Warning' or category in TALK else category
        group = groups.setdefault(key, [rank[level] * 2 + (not own), 0, line])
        group[1] += 1
    ordered = sorted(groups.values(), key=lambda g: (g[0], -g[1]))
    lines = [f"{f'{count}x ' if count > 1 else ''}{line[:240]}" for _, count, line in ordered[:20]]
    return lines + ([f'... and {len(ordered) - 20} more kinds (ue log find "Error:")'] if len(ordered) > 20 else [])


def own_categories(source):
    return [name for f in source.rglob('*') if f.suffix in ('.cpp', '.h') for name in re.findall(r'DEFINE_LOG_CATEGORY\w*\(\s*(\w+)', read(f))]


def log(project, mode=None, pattern=None, around='2'):
    file = project.newest_log() or stop('no log yet: the editor has not run in this project')
    data = file.read_bytes()
    mark = project.scratch('log-seen.json')
    if mode == 'find':
        lines = data.decode('utf-8', 'replace').splitlines()
        hits = [i for i, l in enumerate(lines) if re.search(pattern or stop('ue log find <regex>'), l, re.I)]
        keep = sorted({k for i in hits[-10:] for k in range(max(0, i - int(around)), min(len(lines), i + int(around) + 1)) if lines[k]})
        return '\n'.join([f"{len(hits)} lines match{', the last 10' if len(hits) > 10 else ''}:", *(f'{i + 1}: {lines[i][:300]}' for i in keep)])
    start = 0
    if mode == 'new':
        try:
            seen = json.loads(read(mark))
            if seen['file'] == str(file) and seen['size'] <= len(data):
                start = seen['size']
        except (ValueError, KeyError):
            pass  # first look
    elif mode:
        stop('ue log, ue log new or ue log find <regex>')
    write(mark, compact({'file': str(file), 'size': len(data)}))
    entries = list(parse_log(data[start:].decode('utf-8', 'replace')))
    out = problems(project, entries)
    if mode == 'new':
        own = {*TALK, *own_categories(project.dir / 'Source')}
        out += [line[:240] for category, level, line in entries if category in own and level in (None, 'Display') and not NOISE.match(line)][-30:]
    return '\n'.join(out) or 'no problems'


# ---- build ----

def path_hint(project):
    return '' if len(str(project.dir)) <= LONG_PATH else (
        f'\npath too long: the project folder takes {len(str(project.dir))} characters, and Windows build tools stop at 260 for the whole path. '
        f'Move the project to a short path, such as C:/dev/{project.name}')


def build_tool_log(project, since):
    """What Unreal's build tool wrote down since then. Live Coding only says that it failed, the reason is here."""
    files = [Path(os.environ['LOCALAPPDATA'], 'UnrealBuildTool', 'Log.txt')] if os.environ.get('LOCALAPPDATA') else []
    files.append(find_engine(project) / 'Engine' / 'Programs' / 'UnrealBuildTool' / 'Log.txt')
    return next((read(f) for f in files if f.exists() and f.stat().st_mtime >= since), '')


def build_report(project, output, bad, since, status=''):
    """Keeps the error lines. If a failed build has none, its last lines say why."""
    global failed
    here = re.compile(r'[\\/]+'.join(map(re.escape, re.split(r'[\\/]+', str(project.dir)))) + r'[\\/]+', re.I)

    def clean(text):
        return [l for l in (here.sub('', l.strip()) for l in text.splitlines()) if l]

    def errors_in(text):
        return list(dict.fromkeys(l for l in clean(text) if re.search(r'\berror(?: \w+\d+)?\s*:|longer than 260 characters', l, re.I)))

    lines, errors = clean(output), errors_in(output)
    if bad and not errors and (more := build_tool_log(project, since)):
        errors, output = errors_in(more), f'{output}\n\n{more}'
    if not bad and not errors:
        return 'build ok'
    failed = True
    file = project.scratch('last-build.txt')
    write(file, output)
    head = f"build FAILED ({f'{status}, ' if status else ''}{len(errors)} errors, everything in {file})"
    return '\n'.join([head, *(l[:400] for l in (errors[:12] or lines[-12:]))]) + ('' if errors else path_hint(project))


def full_build(project):
    target = next((project.dir / 'Source').glob('*Editor.Target.cs'), None) or stop('nothing to build: this project has no C++ (no Source/*Editor.Target.cs)')
    bat = find_engine(project) / 'Engine' / 'Build' / 'BatchFiles' / 'Build.bat'
    since = time.time()
    run = subprocess.run(f'"{bat}" {target.name.removesuffix(".Target.cs")} Win64 Development "-Project={project.file}" -WaitMutex',
                         shell=True, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding='utf-8', errors='replace')
    return build_report(project, run.stdout, run.returncode != 0, since)


def live_build(project):
    with Editor(project, minutes=10) as editor:
        def call(name):
            result = editor.call(f'LiveCodingToolset.{name}', {})
            return stop(f'{name}: {text_of(result)}') if result.get('isError') else text_of(result)

        call('EnableLiveCoding')
        for _ in range(60):
            if 'true' in call('IsLiveCodingReady').lower():
                break
            time.sleep(1)
        else:
            stop('Live Coding did not start in a minute')
        # The editor says it is ready even when the Live Coding console has died, and the compile then never ends.
        if WINDOWS and 'LiveCodingConsole' not in run_quiet(['tasklist', '/FI', 'IMAGENAME eq LiveCodingConsole.exe']):
            stop(f'the Live Coding console closed right after it started. Close the editor and use ue build{path_hint(project)}')
        since = time.time()
        output = call('CompileLiveCoding')
        try:
            output = str(json.loads(output)['returnValue'])
        except (ValueError, KeyError, TypeError):
            pass  # plain text
        m = re.search(r'Result:\s*(\w+)', output, re.I) or re.search(r'(\w+)', output)
        status = m[1] if m else 'no answer'
        return build_report(project, output, status.lower() not in ('success', 'nochanges', 'no'), since, status)


# ---- opening and closing the editor ----

def run_quiet(command, **env):
    return subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, encoding='utf-8', errors='replace', env={**os.environ, **env}).stdout


def powershell(script, **env):
    return run_quiet(['powershell', '-NoProfile', '-Command', script], **env)


def answers(project):
    try:
        with Editor(project, minutes=1) as editor:
            return bool(editor.toolsets())
    except Stop:
        return False


def in_editor(project, code, pattern):
    """Runs Python in the editor and returns the part of its answer that the pattern catches."""
    with Editor(project, minutes=1) as editor:
        text = text_of(editor.python(code))
    return (re.search(pattern, text) or stop(f'the editor gave an unexpected answer: {text[:300]}'))[1]


def answering_project(project):
    """Name of the project in the editor that answers. It can be another project, because all of them use the same port."""
    return Path(in_editor(project, "'PROJECT ' + unreal.Paths.get_project_file_path() + ' END'", r'PROJECT (.*?) END')).stem


def editor_processes(project):
    """Ids of the editor processes that have this project open, also while they are still starting."""
    return re.findall(r'\d+', powershell(
        "Get-CimInstance Win32_Process -Filter \"Name='UnrealEditor.exe'\" | Where-Object { $_.CommandLine -like ('*' + $env:UE_NAME + '.uproject*') } | ForEach-Object { $_.ProcessId }",
        UE_NAME=project.name)) if WINDOWS else []


def open_editor(project, hidden):
    if answers(project):
        other = answering_project(project)
        return 'the editor is already open' if other == project.name else stop(f'the open editor has another project: {other}. Close it first')
    engine = find_engine(project)
    if (project.dir / 'Source').exists() and not (project.dir / 'Binaries/Win64/UnrealEditor.modules').exists():
        stop('build it first (ue build), otherwise the editor waits for a click')
    editor, start = None, time.time()
    if not editor_processes(project):  # otherwise it is still starting from an earlier call
        flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP if WINDOWS else 0
        editor = subprocess.Popen([engine / 'Engine/Binaries/Win64/UnrealEditor.exe', project.file, '-nosplash', *(['-RenderOffscreen', '-unattended'] if hidden else [])],
                                  creationflags=flags, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    while time.time() - start < 9 * 60:
        time.sleep(3)
        if editor and editor.poll() is not None:
            stop(f'the editor closed by itself (code {editor.returncode}). See ue log')
        if answers(project):
            return f'editor ready after {time.time() - start:.0f} s'
    stop('the editor is still starting after 9 minutes. Run ue open again to keep waiting, or look if a window waits for a click')


def close_editor(project):
    other = answering_project(project)
    if other != project.name:
        stop(f'the open editor has another project: {other}')
    unsaved = in_editor(project, "u = unreal.EditorLoadingAndSavingUtils\n'UNSAVED ' + ' '.join(str(p.get_name()) for p in list(u.get_dirty_map_packages()) + list(u.get_dirty_content_packages())) + ' END'", r'UNSAVED (.*?) ?END')
    if unsaved:
        stop(f'unsaved: {unsaved}. Save them, or ask the user')
    try:
        in_editor(project, 'unreal.SystemLibrary.quit_editor()', '()')
    except Stop:
        pass  # it may close before it answers
    for _ in range(40):
        time.sleep(1.5)
        if not answers(project) and not editor_processes(project):
            return 'editor closed'
    stop('the editor is still open. Is a window waiting for a click?')


def window_call(ids, signature, code):
    """Runs one Windows function on the main window ($h) of each of these processes."""
    return powershell(f"""$n = Add-Type -Name W -Namespace U -PassThru -MemberDefinition '[DllImport("user32.dll")] public static extern bool {signature};'
foreach ($id in $env:UE_IDS.Split(',')) {{ $h = (Get-Process -Id $id).MainWindowHandle; {code} }}""", UE_IDS=','.join(ids))


def warn_if_minimised(project):
    """Tests on a minimised editor fail falsely, so ue py and ue call say it."""
    ids = editor_processes(project)
    if ids and 'True' in window_call(ids, 'IsIconic(IntPtr h)', '$n::IsIconic($h)'):
        print('WARNING: the editor window is minimised, so UI texts and pictures are not updated. Run ue show, then repeat this', file=sys.stderr)


def show_editor(project):
    if not WINDOWS:
        stop('ue show works on Windows only')
    ids = editor_processes(project) or stop('no open editor with this project')
    out = window_call(ids, 'ShowWindowAsync(IntPtr h, int c)', "if ($h -ne 0) { [void]$n::ShowWindowAsync($h, 4); 'shown' } else { 'no window' }")
    if 'no window' in out:
        stop('this editor has no window. If it was opened with ue open hidden, run ue close and then ue open')
    return 'editor window restored' if 'shown' in out else stop('could not restore the window')


# ---- new projects, and connecting a project to Claude ----

PLUGINS = ['ModelContextProtocol', 'EditorToolset', 'LiveCodingToolset', 'SceneCaptureToolset', 'InputToolset']
SECTION = '[/Script/ModelContextProtocol.ModelContextProtocolSettings]'


def installed_plugins(folder, depth):
    """Names of the plugins in a folder. A plugin folder is not searched further."""
    try:
        entries = list(os.scandir(folder))
    except OSError:
        return []
    own = [e.name[:-8] for e in entries if e.name.endswith('.uplugin')]
    return own or ([n for e in entries if e.is_dir() for n in installed_plugins(e.path, depth - 1)] if depth else [])


def setup(project, extra=()):
    """Connects a project to Claude Code: adds only what is missing and keeps the rest."""
    # Read everything first, so that a broken file stops the command before anything is written.
    engine = find_engine(project)
    data = json.loads(read(project.file))
    mcp_file = project.dir / '.mcp.json'
    mcp = json.loads(read(mcp_file) or '{}')
    have = {*installed_plugins(engine / 'Engine/Plugins', 5), *installed_plugins(project.dir / 'Plugins', 3)}
    wanted = [*PLUGINS, *extra]
    missing = [n for n in wanted if n not in have]
    if PLUGINS[0] in missing:
        stop('this engine has no ModelContextProtocol plugin (Unreal 5.9 is needed); nothing was changed')
    out, added, plugins = [], [], data.setdefault('Plugins', [])
    for name in wanted:
        entry = next((p for p in plugins if p['Name'] == name), None)
        if name in missing or entry and entry.get('Enabled'):
            continue
        if entry:
            entry['Enabled'] = True
        else:
            plugins.append({'Name': name, 'Enabled': True})
        added.append(name)
    if added:
        write(project.file, json.dumps(data, indent='\t', ensure_ascii=False) + '\n')
    out.append(f"plugins: {'turned on ' + ', '.join(added) if added else 'already on'}{'; not in this engine: ' + ', '.join(missing) if missing else ''}")

    ini_file = project.dir / 'Config/DefaultEditorPerProjectUserSettings.ini'
    ini = ini_file.read_bytes().decode('utf-8-sig') if ini_file.exists() else ''  # bytes, to keep the line ends
    before, found, rest = ini.partition(SECTION)
    body = re.split(r'^\[', rest, maxsplit=1, flags=re.M)[0]
    port = (re.search(r'^ServerPortNumber=(\d+)', body, re.M) or [0, '8000'])[1]
    if re.search(r'^bAutoStartServer=True\s*$', body, re.M | re.I):
        out.append('auto start: already on')
    else:
        kept = re.sub(r'^\r?\n', '', re.sub(r'^bAutoStartServer=.*\r?\n?', '', body, flags=re.M | re.I))
        if before and not before.endswith('\n'):
            before += '\n'
        write(ini_file, f'{before}{SECTION}\nbAutoStartServer=True\n{kept}{rest[len(body):]}')
        out.append('auto start: turned on')

    servers = mcp.setdefault('mcpServers', {})
    if 'unreal-mcp' in servers:
        out.append('.mcp.json: already there')
    else:
        servers['unreal-mcp'] = {'type': 'http', 'url': f'http://127.0.0.1:{port}/mcp'}
        write(mcp_file, json.dumps(mcp, indent='\t', ensure_ascii=False) + '\n')
        out.append('.mcp.json: added unreal-mcp')
    changed = any(re.search('turned on|added', l) for l in out)
    return '\n'.join(out), 'open the editor again, and start a new Claude session in this folder so that it loads .mcp.json' if changed else ''


TARGET = """using UnrealBuildTool;

public class NAME%(suffix)sTarget : TargetRules
{
	public NAME%(suffix)sTarget(TargetInfo Target) : base(Target)
	{
		Type = TargetType.%(type)s;
		DefaultBuildSettings = BuildSettingsVersion.Latest;
		IncludeOrderVersion = EngineIncludeOrderVersion.Latest;
		ExtraModuleNames.Add("NAME");
	}
}
"""
NEW_FILES = {
    'Source/NAME.Target.cs': TARGET % {'suffix': '', 'type': 'Game'},
    'Source/NAMEEditor.Target.cs': TARGET % {'suffix': 'Editor', 'type': 'Editor'},
    'Source/NAME/NAME.Build.cs': """using UnrealBuildTool;

public class NAME : ModuleRules
{
	public NAME(ReadOnlyTargetRules Target) : base(Target)
	{
		PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;
		PublicDependencyModuleNames.AddRange(new string[] { "Core", "CoreUObject", "Engine", "InputCore", "EnhancedInput" });
	}
}
""",
    'Source/NAME/NAME.cpp': """#include "Modules/ModuleManager.h"

IMPLEMENT_PRIMARY_GAME_MODULE(FDefaultGameModuleImpl, NAME, "NAME");
""",
    '.gitignore': '/Binaries/\n/Intermediate/\n/Saved/\n/DerivedDataCache/\n.vs/\n*.sln\n*.slnx\n',
    'NAME.uproject': '{\n\t"FileVersion": 3,\n\t"EngineAssociation": "5.9",\n\t"Modules": [\n\t\t{\n\t\t\t"Name": "NAME",\n\t\t\t"Type": "Runtime",\n\t\t\t"LoadingPhase": "Default"\n\t\t}\n\t]\n}\n',
}


def new_project(name):
    folder = Path.cwd()
    if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,19}', name):
        stop('use 1-20 letters and digits for the name, starting with a letter')
    if (folder / 'Source').exists() or any(folder.glob('*.uproject')):
        stop('this folder already has a project')
    version = json.loads(read(find_engine() / 'Engine/Build/Build.version') or '{}')
    if (version.get('MajorVersion'), version.get('MinorVersion')) != (5, 9):
        stop('this engine is not Unreal 5.9: set UE_ROOT to the folder of 5.9 that contains Engine/')
    for file, text in NEW_FILES.items():
        file = folder / file.replace('NAME', name)
        if file.name != '.gitignore' or not file.exists():
            write(file, text.replace('NAME', name))
    project = Project(folder / f'{name}.uproject')
    return f'created {name}.uproject\n{setup(project)[0]}\nnext: ue build, ue open hidden{path_hint(project)}'


# ---- commands ----

def main(words):
    command, rest = (words[0], words[1:]) if words else ('help', [])
    if command == 'help':
        return HELP
    if command == 'new':
        return new_project(rest[0] if rest else stop('ue new <Name>'))
    project = find_project()
    if command == 'setup':
        text, after = setup(project, rest)
        return text + (f'\nnext: {after}' if after else '') + path_hint(project)
    if command == 'open':
        return open_editor(project, rest == ['hidden']) if rest in ([], ['hidden']) else stop('ue open or ue open hidden')
    if command == 'close':
        return close_editor(project)
    if command == 'show':
        return show_editor(project)
    if command == 'log':
        return log(project, *rest[:3])
    if command == 'build':
        return full_build(project) if not rest else live_build(project) if rest == ['live'] else stop('ue build or ue build live')
    if command == 'tools':
        return find_tools(project, rest[0] if rest else None)
    if command in ('call', 'py'):
        name = 'py' if command == 'py' else rest[0] if rest else stop('ue call <Toolset.Tool>')
        given = sys.stdin.read() if command == 'py' else read_arguments(rest[1:])
        warn_if_minimised(project)
        with Editor(project) as editor:
            return show(project, editor.python(given) if command == 'py' else editor.call(name, given))
    stop(f'unknown command "{command}"\n{HELP}')


def note(words, started, text):
    """One line per command in Saved/unreal-lean/used.log, so that anyone can see what was run and whether it worked."""
    try:
        what = ' '.join(words[:2 if words[:1] == ['call'] else 3])
        line = [datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'), 'FAILED' if failed else 'ok', f'{time.time() - started:.1f}s', f'ue {what}']
        with find_project().scratch('used.log').open('a', encoding='utf-8', newline='') as f:
            f.write('\t'.join(line + ([text.split('\n')[0][:200]] if failed else [])) + '\n')
    except (Stop, OSError):
        pass  # outside a project


if __name__ == '__main__':
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding='utf-8', errors='replace', newline='\n')
    sys.stdin.reconfigure(encoding='utf-8-sig', errors='replace')
    started = time.time()
    try:
        answer = main(sys.argv[1:])
        print(answer)
    except (Stop, OSError, ValueError, re.error) as error:
        failed, answer = True, str(error)
        print(f'ue: {answer}', file=sys.stderr)
    note(sys.argv[1:], started, answer)
    sys.exit(failed)
