"""Browser-only editor regression. No application listener or real storage backend."""
import json, mimetypes, os, sys, tempfile, time, traceback
from pathlib import Path
from urllib.parse import urlparse,parse_qs
from playwright.sync_api import sync_playwright,expect
ROOT=Path(__file__).resolve().parent
flavor=sys.argv[1]; assert flavor in {'baseline','candidate'}
native=len(sys.argv)>2 and sys.argv[2]=='native-tabs'; proc=None; output_log=None
out=ROOT/('out-'+flavor); artifact=Path(tempfile.mkdtemp(dir=ROOT,prefix='run-'+flavor+'-')); print(artifact,flush=True)
TMP=Path(tempfile.mkdtemp(dir=ROOT,prefix='t')); os.environ['TMPDIR']=str(TMP)
file='/shared-fixture/shared.txt'; v0='initial shared bytes'; v1='saved once by A'; v2='saved twice by A'; draft='unsaved local draft in B'; disk={'content':v0,'mtimeMs':1000}
log=[]; checks=[]; errors=[]; blocked=[];start=time.monotonic()
def record(kind,**kw):log.append({'ms':round((time.monotonic()-start)*1000), 'kind':kind, **kw})
def check(name,value):checks.append(name);record('check',name=name,value=value); print(name,value,flush=True)
def handler(route):
 req=route.request; parsed=urlparse(req.url); path=parsed.path
 page_id=parse_qs(urlparse(req.frame.url).query).get('session',['?'])[0]
 if parsed.netloc!='editor32.test':blocked.append(req.url); route.abort();return
 if path.startswith('/assets/') or path=='/':
  f=out / ('index.html' if path=='/' else path[1:]); assert out in f.resolve().parents
  route.fulfill(body=f.read_bytes(),content_type=mimetypes.guess_type(f.name)[0] or 'application/octet-stream');return
 if path=='/favicon.ico':route.fulfill(status=204);return
 def ok(x):route.fulfill(json={'ok':True,'value':x})
 if path.startswith('/sidebar/api/'):
  method=path.rsplit('/',1)[-1]; body=req.post_data_json
  record(method,page=page_id,body=body,**({'read':dict(disk)} if method=='fs.read' else {}))
  if method=='fs.read':
   assert body['path']==file and body['sessionId']==('same-session' if native else page_id);ok({'path':file,'kind':'text','size':len(disk['content']),'truncated':False,**disk});return
  if method=='changes.ops':ok({'events':[],'lastSeq':0});return
 if path=='/sidebar/write':
  query={k:v[0] for k,v in parse_qs(parsed.query).items()}; body=req.post_data; assert query['path']==file and query['sessionId']==('same-session' if native else page_id)
  expected=query.get('expectedMtimeMs'); conflict=expected is not None and expected!=str(disk['mtimeMs']);record('write',page=page_id,query=query,body=body,conflict=conflict,status=409 if conflict else 200)
  if conflict:
   route.fulfill(status=409,json={'ok':False,'error':{'code':'fs-conflict','message':'fixture disk changed'}});return
  disk.update(content=body,mtimeMs=disk['mtimeMs']+1);ok({'ok':True,'mtimeMs':disk['mtimeMs']});return
 blocked.append(req.url);record('UNEXPECTED-REQUEST',url=req.url);route.fulfill(status=404,json={'ok':False,'error':{'code':'fixture','message':'unhandled'}})
def cm(pg):return pg.locator('.cm-content')
def dot(pg):return pg.locator('[class*="dirtyDot"]')
def type_text(pg,txt):
 cm(pg).click();pg.keyboard.press('Control+a');pg.keyboard.insert_text(txt);expect(cm(pg)).to_have_text(txt);expect(dot(pg)).to_have_count(1)
def front(pg,background):
 pg.bring_to_front();pg.wait_for_function("document.visibilityState==='visible' && document.hasFocus()");background.wait_for_function("document.visibilityState==='hidden'",polling=50)
 record('native-tab-activation',front=pg.url,back=background.url,backState=background.evaluate('document.visibilityState'))
def park(pg):
 if native:front(a,pg)
 else:pg.locator('#park').click();expect(pg.locator('#pane')).to_be_hidden()
 assert cm(pg).count()==1

def show(pg):
 if native:front(pg,a)
 else:pg.locator('#open').click();expect(pg.locator('#pane')).to_be_visible()
def save(pg,txt):
 pg.keyboard.press('Control+s');expect(dot(pg)).to_have_count(0);assert disk['content']==txt

def count_reads(sid):return sum(x['kind']=='fs.read' and x['page']==sid for x in log)
summary={}
try:
 with sync_playwright() as pw:
  env={**{k:v for k,v in os.environ.items() if k in ['DISPLAY','XAUTHORITY','PATH','LANG','TMPDIR']},'HOME':str(TMP),'XDG_CONFIG_HOME':str(TMP/'config'),'XDG_CACHE_HOME':str(TMP/'cache')}
  args=['--no-sandbox','--disable-background-networking','--disable-component-update','--disable-sync','--disable-domain-reliability','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND']
  if native:
   import subprocess
   profile=TMP/'profile'; profile.mkdir(); output_log=(artifact/'chromium.log').open('wb');proc=subprocess.Popen([pw.chromium.executable_path,*args,'--remote-debugging-port=0','--remote-debugging-address=127.0.0.1','--disable-default-apps','--disable-extensions','--password-store=basic','--use-mock-keychain','--no-default-browser-check','--disable-search-engine-choice-screen','--user-data-dir='+str(profile),'about:blank'],env=env,stdout=output_log,stderr=subprocess.STDOUT)
   devtools=profile/'DevToolsActivePort'; end=time.monotonic()+10
   while not devtools.exists() and time.monotonic()<end and proc.poll() is None:time.sleep(.02)
   port,endpoint=devtools.read_text().splitlines();assert int(port)>10000
   b=pw.chromium.connect_over_cdp('ws://127.0.0.1:'+port+endpoint,no_defaults=True,artifacts_dir=TMP)
  else:b=pw.chromium.launch(executable_path=pw.chromium.executable_path,headless=True,env=env,args=args)
  summary.update(chromium=b.version,mode='same-session physical browser tabs' if native else 'keep-mounted editor seat under separate scopes');contexts=[];pages=[]
  for sid in 'AB':
   ctx=b.contexts[0] if native else b.new_context(service_workers='block',viewport={'width':800,'height':500})
   if ctx not in contexts:contexts.append(ctx);ctx.route('**/*',handler)
   pg=ctx.pages[0] if native and sid=='A' else ctx.new_page();pg.set_default_timeout(5000);pg.bring_to_front();pages.append(pg)
   pg.on('pageerror',lambda err,s=sid:(errors.append(str(err)),record('pageerror',session=s,msg=str(err)),print('pageerror',s,err,flush=True)));pg.on('console',lambda msg,s=sid:record('console',session=s,type=msg.type,msg=msg.text) if msg.type in ['warn','error'] else None)
   pg.goto('http://editor32.test/?session='+sid+('&same=1' if native else ''));expect(cm(pg)).to_have_text(v0,timeout=5000)
  a,bpage=pages; check('two actual browser pages rendered initial CM',v0)
  if native:
   ids=[contexts[0].new_cdp_session(pg).send('Browser.getWindowForTarget')['windowId'] for pg in pages];assert ids[0]==ids[1];check('A/B use one physical Chromium window and identical sessionId/cwd/path',ids)
   front(bpage,a)
  bpage.evaluate('window.originalCM=document.querySelector(".cm-content")');park(bpage);type_text(a,v1);save(a,v1);check('A saved via CodeMirror shortcut',disk.copy())
  assert count_reads('B')==1,log
  n=count_reads('B');show(bpage)
  if flavor=='baseline':
   # Wait through the published 2.5s ops cadence: the mock returns no tool events.
   bpage.wait_for_timeout(3000);expect(cm(bpage)).to_have_text(v0);assert count_reads('B')==n;check('negative control: reactivated B remains stale',cm(bpage).inner_text())
  else:
   expect(cm(bpage)).to_have_text(v1,timeout=5000);assert count_reads('B')>n;expect(dot(bpage)).to_have_count(0);check('B automatically renders A saved bytes on reactivation',cm(bpage).inner_text())
  bpage.screenshot(path=artifact/'clean-reactivated.png');type_text(bpage,draft);bpage.evaluate('window.dirtyCM=document.querySelector(".cm-content")');park(bpage);type_text(a,v2);save(a,v2);check('A saved newer revision while B dirty and parked',disk.copy());show(bpage)
  bpage.wait_for_timeout(750);expect(cm(bpage)).to_have_text(draft);expect(dot(bpage)).to_have_count(1); assert bpage.evaluate('window.dirtyCM===document.querySelector(".cm-content")');assert disk['content']==v2;check('B dirty CM instance and visible draft retained; no overwrite',cm(bpage).inner_text());bpage.screenshot(path=artifact/'dirty-reactivated.png')
  if flavor=='candidate':
   warning=bpage.locator('[role=status]').filter(has_text='changed on disk').or_(bpage.locator('[role=status]').filter(has_text='磁盘文件已更改'))
   expect(warning).to_be_visible();check('dirty B receives explicit disk-change warning before save',warning.inner_text())
  cm(bpage).click();bpage.keyboard.press('Control+s'); deadline=time.monotonic()+3
  while not any(r['kind']=='write' and r['page']=='B' for r in log) and time.monotonic()<deadline:bpage.wait_for_timeout(25)
  bwrites=[r for r in log if r['kind']=='write' and r['page']=='B'];assert len(bwrites)==1 and bwrites[0]['conflict'] and disk['content']==v2,bwrites
  expect(cm(bpage)).to_have_text(draft);expect(dot(bpage)).to_have_count(1);check('stale B save refused; disk and draft unchanged',bwrites[0]);bpage.screenshot(path=artifact/'conflict.png')
  assert [(r['page'],r['query'].get('expectedMtimeMs'),r['status']) for r in log if r['kind']=='write']==[('A','1000',200),('A','1001',200),('B','1001' if flavor=='candidate' else '1000',409)]
  assert [r['read']['mtimeMs'] for r in log if r['kind']=='fs.read' and r['page']=='B']==([1000,1001,1002] if flavor=='candidate' else [1000])
  assert not errors and not blocked,(errors,blocked)
  for c in contexts:c.close()
  b.close();summary['pass']=True
except Exception as e: summary['exception']=traceback.format_exc();print(summary['exception'],file=sys.stderr)
finally:
 if proc is not None:
  proc.terminate()
  try:proc.wait(5)
  except Exception:proc.kill();proc.wait()
 if output_log:output_log.close()
 summary.update(flavor=flavor,checks=checks,errors=errors,blocked=blocked,disk=disk,events=log);(artifact/'evidence.json').write_text(json.dumps(summary,indent=2))
sys.exit(0 if summary.get('pass') else 1)
