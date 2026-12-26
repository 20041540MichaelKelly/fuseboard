# Tried on other people's software

These are the checks behind the claims about Hono and Excalidraw, so you can run them yourself. They need Node 22, Chrome and Python with Playwright. Neither project has anything to do with Fuseboard.

## Hono, a web framework (commit 4e045df)

    git clone https://github.com/honojs/hono && git -C hono checkout 4e045df
    mkdir tools && cp hono.config.mjs tools/config.mjs && cd tools
    npm init -y && npm i --ignore-scripts vitest@3.2.4 vite@6.3.5 jsdom@26.1.0 zod@3.25.76 @types/node@22 msw@2.10.2 undici@7 arktype@2.1.20
    cd .. && ln -s "$PWD/tools/node_modules" hono/node_modules
    node hono.mjs "$PWD/hono" "$PWD/tools" on
    node hono.mjs "$PWD/hono" "$PWD/tools" off

`on` runs Hono's 5,746 tests with switches in and everything on. `off` takes each of the 15 recent merges that can be switched, reverts it for real to get the tests as they would then be, and runs those with only the switch off. Every run passes.

This uses a plain Vitest setup rather than Hono's own, which wants packages newer than its lockfile allows here.

## Excalidraw, a drawing app (commit c2afe49)

    git clone https://github.com/excalidraw/excalidraw && cd excalidraw && git checkout c2afe49
    npx pnpm@11.28.12 install --ignore-scripts --frozen-lockfile
    fuseboard weave --in-place

Turn off its type-check and lint in `excalidraw-app/vite.config.mts` (the `checker(...)` plugin), build, and run:

    (cd excalidraw-app && npx vite build)
    python3 ../excalidraw.py "$PWD"

It draws a shape, then turns each of the 72 switches off and on in the running page. After each one the canvas has to be there with no errors, and at the end it has to be able to draw and save another shape. 17 of the 72 change something you can see on that screen. The rest belong to panels that aren't open.

With the type-check left on, there is one error, from a function whose type TypeScript works out in a way a wrapper can't repeat.
