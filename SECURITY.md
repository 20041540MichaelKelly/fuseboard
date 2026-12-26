# Security

## Who can do what

| Role | May |
|---|---|
| viewer | look at a board and its history |
| operator | look, and flip switches |
| app | hear about changes, and report crashes and services that stop answering |
| publisher | send a new build's list of switches |

Each token has one role and a list of boards. An app's token can't flip a switch, but it can report a crash, which turns a merge off. Treat it as a secret. Someone who can make new code crash three times in a minute, with odd input say, can also trip that one merge. The code from before it then runs.

## What the board does

- Tokens are 32 random bytes. Only their SHA-256 is kept.
- People swap a token for a cookie that scripts can't read. It lasts 12 hours. Taking someone out of the tokens file signs them out within about two seconds.
- Changes made with the cookie also need a header that another site can't add.
- It refuses to listen beyond the local machine without a tokens file. Without one it also ignores requests sent by other websites open in your browser.
- `GET /metrics` shows numbers only for the boards the token may look at, so give Prometheus a viewer token.
- Every change is saved to disk before it takes effect, on a line that carries the hash of the line before it. `fuseboard-board verify` finds any line that was edited, moved or removed.

## What it doesn't do

- It doesn't serve HTTPS. Put it behind something that does.
- The journal shows tampering by someone who edits it. It doesn't stop someone who can replace the whole file and work out every hash again, so copy it somewhere else if that matters to you.
- Switching something off isn't access control. The code is still in the build.
- In a Next.js app, `/.fuseboard/state` is public. It lists the ids of what is off and nothing else. The JavaScript sent to browsers includes the id and label of every switch, so don't put secrets in route names.

## Reading a repo

The survey parses source and never runs it. It makes no network requests. `weave` writes only to the folder you name, or over the checkout with `--in-place`.

## Telling us about a problem

Please use "Report a vulnerability" on this repo's Security tab, not a public issue.
