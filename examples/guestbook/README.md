# Guestbook

A web app that runs on your machine and opens from a link in anyone's browser. `server.mjs` is the whole
backend; `public/` is an ordinary web page that uses `fetch` and an event stream.

```bash
npm install @xtr-dev/rondevu-client @roamhq/wrtc
npx @xtr-dev/rondevu-cli login
npx @xtr-dev/rondevu-cli init
node server.mjs
```

It prints an invite link. Open it in a browser, or send it to someone: they see the guestbook, and what
they write appears for everyone who has it open. Entries live in memory and are gone when the program
stops.
