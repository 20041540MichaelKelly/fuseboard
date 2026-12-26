# Opens a woven Excalidraw in Chrome and flips every switch, one at a time. See README.md here for how to set it up.
#   python3 excalidraw.py WOVEN_CHECKOUT
import http.server, threading, json, shutil, sys
from playwright.sync_api import sync_playwright
ROOT=sys.argv[1]
D=ROOT+'/excalidraw-app/build'
class H(http.server.SimpleHTTPRequestHandler):
    def __init__(s,*a): super().__init__(*a,directory=D)
    def log_message(s,*a): pass
srv=http.server.ThreadingHTTPServer(('127.0.0.1',8201),H); threading.Thread(target=srv.serve_forever,daemon=True).start()
fuses=json.load(open(ROOT+'/.fuseboard/board.json'))['fuses']
ids=[f['id'] for f in fuses if not f['locked']]
with sync_playwright() as p:
    b=p.chromium.launch(executable_path=shutil.which('google-chrome') or shutil.which('chromium'),args=['--no-sandbox'])
    ctx=b.new_context(viewport={'width':1280,'height':800}); g=ctx.new_page(); errs=[]
    g.route('**/*',lambda r: r.continue_() if '127.0.0.1' in r.request.url or r.request.url.startswith(('data:','blob:')) else r.abort())
    g.on('pageerror',lambda e: errs.append(str(e)[:200]))
    g.goto('http://127.0.0.1:8201/'); g.wait_for_selector('canvas.interactive',timeout=60000); g.wait_for_timeout(1500)
    print('up; page errors with everything on:',errs, 'switches known in page:', g.evaluate('fuseboard.status().length')); errs.clear()
    # draw something so the shape panels are on screen
    g.keyboard.press('r'); g.mouse.move(500,300); g.mouse.down(); g.mouse.move(700,450); g.mouse.up(); g.wait_for_timeout(400)
    seen=[]; bad=[]
    full=g.evaluate('document.querySelector(".excalidraw").innerHTML.length')
    for i in ids:
        errs.clear(); g.evaluate('i=>fuseboard.set(i,false)',i); g.wait_for_timeout(120)
        n=g.evaluate('document.querySelector(".excalidraw")?.innerHTML.length ?? 0'); alive=g.locator('canvas.interactive').count()
        tripped=g.evaluate('fuseboard.status().filter(f=>f.tripped).map(f=>f.id)')
        if n!=full: seen.append(i)
        if not alive or errs or tripped: bad.append((i,alive,list(errs),tripped))
        g.evaluate('i=>fuseboard.set(i,true)',i); g.wait_for_timeout(60)
    # still a working drawing app afterwards
    before=g.evaluate('JSON.parse(localStorage.getItem("excalidraw")||"[]").length'); g.keyboard.press('Escape'); g.keyboard.press('o'); g.mouse.move(300,500); g.mouse.down(); g.mouse.move(420,600); g.mouse.up(); g.wait_for_timeout(1200)
    after=g.evaluate('JSON.parse(localStorage.getItem("excalidraw")||"[]").length')
    print(len(ids),'flipped one at a time;',len(seen),'visibly changed the screen;',len(bad),'left it broken'); print(bad[:8]); print(seen); print('shapes saved before/after',before,after)
    b.close()
    sys.exit(1 if bad or after <= before else 0)
