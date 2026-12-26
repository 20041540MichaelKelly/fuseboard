# Fuseboard

Fuseboard reads a codebase, finds its features and the outside services they lean on, and puts a switch on each one. When something breaks, you turn off that part and the rest keeps running. Nobody writes flags, and nothing is added to your source.

[![Two copies of one online shop. A supplier is down: the one on the left shows an error, the one on the right is still selling.](docs/fuseboard-demo.jpg)](docs/fuseboard-demo.mp4)

**[Watch the demo](docs/fuseboard-demo.mp4)** (2 minutes, with captions)

**It is new.** It has been tested on its own examples and on other people's software, but no company runs on it yet. It covers JavaScript and TypeScript: React, Next.js, and Node servers built with Express, Koa, Fastify, Hono or plain `http`. Modules and CommonJS both work, whether the code is bundled, compiled with `tsc` or run as it is.

## See what it finds in your app

This only reads. It needs Node 20.16 or newer.

    git clone https://github.com/20041540MichaelKelly/fuseboard
    cd fuseboard/engine && npm ci && npm run build && npm link
    cd /path/to/your/app
    fuseboard                       # lists what it found
    fuseboard report --out r.html   # the same, as one page you can send to someone

You get your pages, parts of pages, endpoints, jobs, outside services and recent merges, grouped into circuits. For each one it says what happens when it is off and what else would notice. It also says which services can take you down today because nothing catches it when they fail.

It isn't on npm. Don't `npx fuseboard`: that name could belong to anyone.

## Put the switches in

    fuseboard weave --out build     # a copy with switches in it; your files are untouched
    cd build && npm run build       # your usual build; for Next.js, run npm ci here first

If your image copies only some folders into its last stage, copy `.fuseboard` too. (Code compiled with `tsc` doesn't need this: there it is compiled along with the rest.)

Type-check and lint your own source first, as you do now, and turn those off for the woven copy. It is generated code.

In CI or Docker, use `weave --in-place` so nothing generated is ever committed. The build needs git history, so fetch more than one commit (`fetch-depth: 0` in GitHub Actions).

To try it with no server, use a file:

    FUSEBOARD=fuses.json node build/server.js
    fuseboard off section-reviews
    fuseboard on section-reviews

A running server notices within about a second. Writing the file again also clears anything that switched itself off.

## Run the board

The board is one small Go program with no database.

    go install github.com/20041540MichaelKelly/fuseboard/board/cmd/fuseboard-board@latest
    fuseboard-board                 # http://127.0.0.1:4100, this machine only

For anything other people can reach, make tokens first. It won't start on an open address without them.

    export FUSEBOARD_TOKENS=tokens.json
    fuseboard-board token "Una Byrne" operator "shop/*"    # may flip switches
    fuseboard-board token shop-app    app       "shop/*"    # the running app
    fuseboard-board token ci          publisher "shop/*"    # your build

Then tell the board about each build, and point the app at it:

    FUSEBOARD_TOKEN=... fuseboard publish https://fuses.example.com/v1/boards/shop/production
    FUSEBOARD=https://fuses.example.com/v1/boards/shop/production FUSEBOARD_TOKEN=... node build/server.js

`deploy/` has a Dockerfile and a Kubernetes manifest. Set `FUSEBOARD_WEBHOOK` to a Slack-style webhook to hear about every flip and trip. `GET /metrics` is for Prometheus and needs a token.

## What "off" means

| | When it is off | Does it switch itself off? |
|---|---|---|
| Page | Visitors see a short note that it is closed | No |
| Part of a page | It disappears, and the rest stays | In a browser, when it crashes, for that visitor |
| Endpoint | Answers 503 at once | No |
| Job | Sits out its runs | No |
| Outside service | Calls to it stop. Code that can manage without gets nothing, `null` or an empty list, depending on what its type allows. Code that can't fails at once, with no waiting | After 3 failures in a row. It is tried again after 15 seconds, then less and less often, up to every 5 minutes |
| Recent merge | The code from before it runs | After 3 crashes in a minute on a server, or 1 in a browser |

A failure is a network error or a 5xx answer. A crash is a `TypeError`, `ReferenceError` or `RangeError`. A declined card is neither, so it never trips anything.

A request keeps the merges and features it started with, even if someone flips a switch halfway through.

## What it won't switch

Fuseboard would rather say no than half work, and it says why on the board. These stay on:

- databases and queues, because they hold your data
- merges that change anything other than JavaScript or TypeScript, move a package to another version, change how `package.json` loads things, or change code that runs once at start-up
- classes' constructors and fields, and `forwardRef`
- components drawn by something it can't follow, such as one returned by another function

Two things to know before you flip something. Switching off changes the code, not what it already did. And turning a merge off brings back code that may not understand data written since.

## Settings

Put a `fuseboard.json` at the top of your repo if you want to change what it decides. Everything is optional, and `fuseboard` shows the ids.

    {
      "names": { "supplier-stripe": "Card payments" },
      "circuits": { "section-reviews": "Trust" },
      "critical": ["page-checkout"],
      "ignore": ["src/admin/**"],
      "timeouts": { "supplier-stripe": 4000 }
    }

Switching off something `critical` needs a reason. `timeouts` are in milliseconds, apply to calls made with `fetch`, and cover the wait for an answer to begin.

## If the board goes away

Apps carry on with the last settings they were given, and anything that switches itself off in the meantime stays off until the board has heard about it. Set `FUSEBOARD_FALLBACK` to a file path and new copies start from those settings too. Without it, a copy that starts while the board is down starts with everything on, and says so in its log.

In browsers, a Next.js app passes the settings on by itself, checked about every 10 seconds. Other apps need `window.FUSEBOARD_URL` set to an address that returns `{ "off": [], "tripped": [] }`.

## How it was tested

| What | Result |
|---|---|
| Example app: every combination of its merges, each against a real `git revert` | 48 combinations, 2,592 pages, all identical |
| Random small programs with random histories, in TypeScript, modules and CommonJS: every setting tried against a real `git revert` | 2,374 settings, all identical |
| The same server built eight ways: `tsc` to CommonJS and to modules, run directly, and so on | All start, trip and follow a flip |
| Example shop: each feature off in turn, against what the survey said would notice | 90 checks, nothing it hadn't predicted |
| Next.js 16.5.3: built, started and flipped while running | Pages, parts, endpoints, server actions and pages drawn at build time all follow |
| Vercel's Commerce, a Next.js shop: compiled with switches in | Compiles as it did before. It hasn't been run, as it needs a Shopify account |
| Hono, a web framework: its own 5,746 tests with switches in | All pass |
| Hono: each of its 15 switchable merges off, against its tests from before that merge | All pass |
| Fastify, a CommonJS web framework: its own tests with switches in | All 2,526 that passed before still pass. One times out here with or without switches |
| Fastify: each of its 6 switchable merges off, against its tests from before that merge | The same as a real revert, except one check of the version number in `package.json`, which a switch doesn't touch |
| Excalidraw, 172,653 lines: 72 switches flipped one at a time in a real browser | None broke it |
| Three copies of an app on one board, which is then killed | All keep going, and catch up when it returns |
| A flip reaching a running app, all on one machine | About 10 ms |

`proof/` has the Hono, Fastify and Excalidraw checks, ready to run. It has also read Documenso, Outline, Papermark, Formbricks and Umami, up to 731,229 lines. The compiler finds no missing names in what it wrote for them, but none of the five has been run.

    node engine/test/fuzz.mjs 260 1000   # more random programs, from any seed you like

    cd engine && npm test           # needs Go too, for the test against the real board
    cd board && go test -race ./...
    cd examples/next && npm ci && node check.mjs

## How it works

    engine/   TypeScript. Reads the code with the TypeScript compiler, plans, and writes the woven copy
      src/survey.ts     finds features, services and who leans on whom
      src/plan.ts       decides which merges can be switched, and what goes with what
      src/weave.ts      writes both into a copy of your source
      src/layout.ts     works out how each file is built, so what is added loads the same way
      src/runtime/      the part that ships inside your app
    board/    Go, standard library only. Keeps the switches and tells apps the moment one changes
      internal/journal  every change on its own line, each carrying the hash of the one before
      internal/state    works out how each board stands from the journal
    examples/ a made-up shop, and a small Next.js app
    site/     the demo page
    proof/    the checks on other people's software
    deploy/   Dockerfile and Kubernetes manifest

[SECURITY.md](SECURITY.md) covers who can do what, and what Fuseboard does and doesn't protect against.

## Not done yet

- Languages other than JavaScript and TypeScript
- Single sign-on. People sign in with a token
- More than one copy of the board. Apps don't need it to be up, but nobody can flip a switch while it is down
- Next.js on the edge runtime or behind a `basePath`
- Turning something on for a share of visitors
