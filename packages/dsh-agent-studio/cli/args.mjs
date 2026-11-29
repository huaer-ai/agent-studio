// A small argument parser: `--name value`, `--name=value`, repeated options, flags, `--` to end options.
export class UsageError extends Error {}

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
