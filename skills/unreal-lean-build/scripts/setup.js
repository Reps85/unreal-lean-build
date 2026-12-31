// `ue new` makes an empty C++ project. `ue setup` connects a project to Claude Code: it adds only what is missing and keeps the rest.
'use strict';
const fs = require('fs');
const path = require('path');

const PLUGINS = ['ModelContextProtocol', 'EditorToolset', 'LiveCodingToolset', 'SceneCaptureToolset', 'InputToolset'];
const SECTION = '[/Script/ModelContextProtocol.ModelContextProtocolSettings]';
const read = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '') : '');

/** Names of the plugins the engine and the project have, or null when the engine folder is unknown. */
function installed(engineRoot, projectDir) {
  if (!engineRoot) return null;
  const names = new Set();
  const walk = (dir, depth) => {
    let list; try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const own = list.find(e => e.name.endsWith('.uplugin'));
    if (own) { names.add(own.name.slice(0, -8)); return; }
    if (depth) for (const e of list) if (e.isDirectory()) walk(path.join(dir, e.name), depth - 1);
  };
  walk(path.join(engineRoot, 'Engine', 'Plugins'), 5);
  walk(path.join(projectDir, 'Plugins'), 3);
  return names;
}

function setup(uproject, engineRoot, extra = []) {
  const dir = path.dirname(uproject); const out = [];

  // Read everything first, so that a broken file stops the command before anything is written.
  const project = JSON.parse(read(uproject));
  const mcpFile = path.join(dir, '.mcp.json');
  const mcp = JSON.parse(read(mcpFile) || '{}');

  const engine = engineRoot && JSON.parse(read(path.join(engineRoot, 'Engine', 'Build', 'Build.version')) || '{}');
  if (engine && engine.MajorVersion && `${engine.MajorVersion}.${engine.MinorVersion}` !== '5.9') out.push(`WARNING: tested with Unreal 5.9 only, this engine is ${engine.MajorVersion}.${engine.MinorVersion}`);
  const have = installed(engineRoot, dir);
  const wanted = [...PLUGINS, ...extra];
  const missing = have ? wanted.filter(n => !have.has(n)) : [];
  if (missing.includes(PLUGINS[0])) throw new Error('this engine has no ModelContextProtocol plugin (Unreal 5.9 is needed); nothing was changed');
  project.Plugins = project.Plugins || [];
  const added = [];
  for (const name of wanted.filter(n => !missing.includes(n))) {
    const p = project.Plugins.find(x => x.Name === name);
    if (p && p.Enabled) continue;
    if (p) p.Enabled = true; else project.Plugins.push({ Name: name, Enabled: true });
    added.push(name);
  }
  if (added.length) fs.writeFileSync(uproject, JSON.stringify(project, null, '\t') + '\n');
  out.push(`plugins: ${added.length ? 'turned on ' + added.join(', ') : 'already on'}${missing.length ? ` · not in this engine: ${missing.join(', ')}` : ''}`);

  const iniFile = path.join(dir, 'Config', 'DefaultEditorPerProjectUserSettings.ini');
  let ini = read(iniFile);
  const start = ini.indexOf(SECTION);
  const body = start < 0 ? '' : ini.slice(start + SECTION.length).split(/^\[/m)[0];
  const port = (body.match(/^ServerPortNumber=(\d+)/m) || [, '8000'])[1];
  if (/^bAutoStartServer=True\s*$/mi.test(body)) out.push('auto start: already on');
  else {
    const rest = body.replace(/^bAutoStartServer=.*\r?\n?/mi, '').replace(/^\r?\n/, '');
    ini = start < 0 ? `${ini}${ini && !ini.endsWith('\n') ? '\n' : ''}${SECTION}\nbAutoStartServer=True\n`
      : `${ini.slice(0, start)}${SECTION}\nbAutoStartServer=True\n${rest}${ini.slice(start + SECTION.length + body.length)}`;
    fs.mkdirSync(path.dirname(iniFile), { recursive: true });
    fs.writeFileSync(iniFile, ini);
    out.push('auto start: turned on');
  }

  mcp.mcpServers = mcp.mcpServers || {};
  if (mcp.mcpServers['unreal-mcp']) out.push('.mcp.json: already there');
  else {
    mcp.mcpServers['unreal-mcp'] = { type: 'http', url: `http://127.0.0.1:${port}/mcp` };
    fs.writeFileSync(mcpFile, JSON.stringify(mcp, null, '\t') + '\n');
    out.push('.mcp.json: added unreal-mcp');
  }
  if (added.length || out.some(l => /turned on|added/.test(l))) out.push('next: open the editor again, and start a new Claude session in this folder so that it loads .mcp.json');
  return out.join('\n');
}

function create(dir, name, engineRoot) {
  if (!/^[A-Za-z]\w{0,19}$/.test(name)) throw new Error('use 1-20 letters and digits for the name, starting with a letter');
  if (fs.readdirSync(dir).some(f => f.endsWith('.uproject') || f === 'Source')) throw new Error('this folder already has a project');
  const { MajorVersion, MinorVersion } = JSON.parse(read(path.join(engineRoot, 'Engine', 'Build', 'Build.version')));
  const target = (suffix, type) => `using UnrealBuildTool;

public class ${name}${suffix}Target : TargetRules
{
	public ${name}${suffix}Target(TargetInfo Target) : base(Target)
	{
		Type = TargetType.${type};
		DefaultBuildSettings = BuildSettingsVersion.Latest;
		IncludeOrderVersion = EngineIncludeOrderVersion.Latest;
		ExtraModuleNames.Add("${name}");
	}
}
`;
  const files = {
    [`Source/${name}.Target.cs`]: target('', 'Game'),
    [`Source/${name}Editor.Target.cs`]: target('Editor', 'Editor'),
    [`Source/${name}/${name}.Build.cs`]: `using UnrealBuildTool;

public class ${name} : ModuleRules
{
	public ${name}(ReadOnlyTargetRules Target) : base(Target)
	{
		PCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;
		PublicDependencyModuleNames.AddRange(new string[] { "Core", "CoreUObject", "Engine", "InputCore", "EnhancedInput" });
	}
}
`,
    [`Source/${name}/${name}.cpp`]: `#include "Modules/ModuleManager.h"

IMPLEMENT_PRIMARY_GAME_MODULE(FDefaultGameModuleImpl, ${name}, "${name}");
`,
    [`${name}.uproject`]: `${JSON.stringify({ FileVersion: 3, EngineAssociation: `${MajorVersion}.${MinorVersion}`, Modules: [{ Name: name, Type: 'Runtime', LoadingPhase: 'Default' }] }, null, '\t')}\n`,
  };
  if (!fs.existsSync(path.join(dir, '.gitignore'))) files['.gitignore'] = '/Binaries/\n/Intermediate/\n/Saved/\n/DerivedDataCache/\n.vs/\n*.sln\n*.slnx\n';
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  return path.join(dir, `${name}.uproject`);
}

module.exports = { setup, create };
