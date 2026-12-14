
import {readFileSync, realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import {resolve, join} from 'node:path';
import {parseArgs} from 'node:util';

const commands = {
  'chat channel list': [], 'chat member list': [], 'chat dm list': [],
  'chat dm open': ['member'], 'chat message list': ['conversation', 'thread?', 'limit?', 'cursor?'],
  'chat message send': ['conversation', 'text', 'reply-to?', 'ref?'],
  'chat unread list': [], 'chat unread mark-read': ['conversation', 'through'],
  'dashboard inbox': [], 'dashboard recent': [], 'dashboard briefing': [],
};
const globals = ['root-dir', 'graph', 'output'];
const flags = Object.fromEntries([...new Set([...globals, ...Object.values(commands).flat().map(s => s.replace(/\?$/, ''))])].map(key => [key, {type: 'string'}]));
flags.help = {type: 'boolean', short: 'h'};
const failure = (code, message) => Object.assign(new Error(message), {code});
function firstCommand(args) {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith('-')) return arg;
    if (flags[arg.slice(2)]?.type === 'string') index++;
  }
}
function usage(group) {
  return Object.entries(commands).filter(([cmd]) => !group || cmd.startsWith(group)).map(([cmd, opts]) =>
    'logseq ' + cmd + opts.map(opt => opt.endsWith('?') ? ' [--' + opt.slice(0,-1) + ' <value>]' : ' --' + opt + ' <value>').join('') + ' --graph <name>').join('\n');
}
async function run(args, group) {
  let command = group;
  let json = args.includes('json') || args.includes('--output=json');
  try {
    const {values, positionals} = parseArgs({args, options: flags, allowPositionals: true});
    command = positionals.join(' ');
    json = values.output === 'json';
    if (values.help || command === group) {
      const help = usage(command);
      if (!help) throw failure('invalid-command', 'Unknown workspace command: ' + command);
      console.log(json ? JSON.stringify({status:'ok', command, data:{message:help}}) : help);
      return;
    }
    if (!Object.hasOwn(commands, command)) throw failure('invalid-command', 'Unknown workspace command: ' + command);
    if (values.output && !['json','human'].includes(values.output)) throw failure('invalid-input','Use --output json or human for workspace commands.');
    const options = commands[command];
    const input = {};
    for (const spec of options) {
      const name = spec.replace(/\?$/, '');
      const value = values[name];
      if (!spec.endsWith('?') && !value?.trim()) throw failure('invalid-input', 'Missing --' + name);
      if (value !== undefined) input[name] = value;
    }
    for (const key of Object.keys(values)) {
      if (!globals.includes(key) && !options.some(spec => spec.replace(/\?$/, '') === key)) throw failure('invalid-input','Unexpected --' + key);
    }
    if (!values.graph?.trim()) throw failure('graph-required', 'Choose a registered graph with --graph.');
    if (input.limit !== undefined && (!/^[1-9]\d*$/.test(input.limit) || Number(input.limit)>100)) throw failure('invalid-input','Use a limit from 1 to 100.');
    const root = realpathSync(resolve(values['root-dir'] || process.env.LOGSEQ_CLI_ROOT_DIR || join(homedir(), 'logseq')));
    let api;
    try { api = JSON.parse(readFileSync(join(root,'workspace-api.json'),'utf8')); }
    catch { throw failure('desktop-unavailable','Configure this profile with the port and bearer token of its local Logseq API.'); }
    if (!Number.isInteger(api.port) || api.port < 1 || api.port > 65535 || !api.token) throw failure('desktop-unavailable','Invalid local API configuration.');
    const res = await fetch('http://127.0.0.1:' + api.port + '/api', {method:'POST', redirect:'error', signal:AbortSignal.timeout(30000),
      headers:{'content-type':'application/json', authorization:'Bearer ' + api.token},
      body:JSON.stringify({method:'cli@workspace_command',args:[{root,graph:values.graph,command,input}]})});
    if (!res.ok) throw failure(res.status===401?'access-denied':'desktop-unavailable','Local Logseq API returned ' + res.status);
    const result = await res.json();
    if (result.status!=='ok') throw failure(result.code || 'desktop-unavailable', result.message || 'The desktop does not provide this operation.');
    if (json) console.log(JSON.stringify({status:'ok',command,data:result.data}));
    else if (Array.isArray(result.data.items) && result.data.items.length) console.table(result.data.items);
    else console.log(JSON.stringify(result.data,null,2));
  } catch (error) {
    const code = error.code && !String(error.code).startsWith('ERR_') ? error.code :
      error.code?.startsWith('ERR_PARSE_ARGS') ? 'invalid-input' : 'desktop-unavailable';
    const message = error.message || String(error);
    const result = {status:'error',command,error:{code,message}};
    if(json) console.log(JSON.stringify(result)); else console.error(message);
    process.exitCode = 1;
  }
}
export function handleWorkspace() {
  const args = process.argv.slice(2), first = firstCommand(args);
  if (first === 'chat' || first === 'dashboard') { void run(args, first); return true; }
  if (!first && (args.includes('--help') || args.includes('-h')) && !args.includes('json') && !args.includes('--output=json'))
    process.on('beforeExit', () => console.log('\nWorkspace commands:\n  logseq chat --help\n  logseq dashboard --help'));
  return false;
}
