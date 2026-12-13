// A small argument parser: `--name value`, `--name=value`, repeated options, flags, `--` to end options.
export class UsageError extends Error {}

export function commandKey([first, second], commands) {
  const pair = `${first} ${second}`;
  return Object.hasOwn(commands, pair) ? pair : Object.hasOwn(commands, first) ? first : undefined;
}

/** Global options can stand anywhere before `--`, except as a command option's value. */
export function extractGlobals(argv, {root, isTTY = false, commands = {}} = {}) {
  const rest = [];
  let help = false, format;
  for (let at = 0; at < argv.length; at++) {
    const item = argv[at];
    if (item === '--') { rest.push(...argv.slice(at)); break; }
    if (item === '--help' || item === '-h') { help = true; continue; }
    if (item === '--state' || item.startsWith('--state=')) {
      root = item === '--state' ? argv[++at] : item.slice(8);
      if (!root || root.startsWith('--')) throw new UsageError('--state needs a directory');
      continue;
    }
    if (item === '--json' || item === '--format' || item.startsWith('--format=')) {
      const next = item === '--json' ? 'json' : item === '--format' ? argv[++at] : item.slice(9);
      if (next !== 'json' && next !== 'table') throw new UsageError('--format needs table or json');
      if (format && format !== next) throw new UsageError('conflicting output formats');
      format = next;
      continue;
    }
    // Match parseArgs: a separate value is literal, even if it looks like --json or --state.
    const spec = commands[commandKey(rest, commands)]?.spec;
    rest.push(item);
    if (spec && item.startsWith('--') && !item.includes('=') && at + 1 < argv.length) {
      const name = item.slice(2);
      if (spec.values?.includes(name) || spec.lists?.includes(name)) rest.push(argv[++at]);
    }
  }
  return {rest, root, help, version: argv.length === 1 && argv[0] === '--version', format: format ?? (isTTY ? 'table' : 'json')};
}

/**
 * @param argv the arguments after the program name
 * @param spec {flags:[names], values:[names that take one value], lists:[names that take one value and may repeat]}
 * @returns {positional:[...], options:{name:value|true|[values]}}
 */
export function parseArgs(argv,{flags=[],values=[],lists=[]}={}) {
  const positional=[],options={};
  const known=new Set([...flags,...values,...lists]);
  for(let at=0;at<argv.length;at++) {
    const item=argv[at];
    if(item==='--') {positional.push(...argv.slice(at+1));break;}
    if(!item.startsWith('--') || item.length===2) {positional.push(item);continue;}
    const eq=item.indexOf('=');
    const name=item.slice(2,eq===-1?undefined:eq);
    if(!known.has(name)) throw new UsageError(`unknown option --${name}`);
    if(flags.includes(name)) {
      if(eq!==-1) throw new UsageError(`--${name} takes no value`);
      options[name]=true;continue;
    }
    let value;
    if(eq!==-1) value=item.slice(eq+1);
    else {
      value=argv[++at];
      if(value===undefined) throw new UsageError(`--${name} needs a value`);
    }
    if(lists.includes(name)) (options[name]??=[]).push(value);else options[name]=value;
  }
  return {positional,options};
}
