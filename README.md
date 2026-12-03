# curl-grab

| Pick a request | Copied, and remembered for the site |
|---|---|
| <img src="docs/pick.png" width="400" /> | <img src="docs/copied.png" width="400" /> |

| Recording clicks | Hidden requests, grouped |
|---|---|
| <img src="docs/recording.png" width="400" /> | <img src="docs/hidden.png" width="400" /> |

A Chrome extension that copies a page's requests as curl in one click, without opening DevTools.

Click the icon (or press Option+Shift+C). It reloads the tab, captures the requests the way DevTools does, and copies one as a curl command:

- If only one page or API request went to the site you're on, it's copied right away.
- If you picked a request on this site before, the matching one is copied right away. IDs in the path don't matter: picking `GET api.example.com/orders/42` also matches `/orders/77` next time.
- Otherwise the popup lists the candidates with the likeliest one highlighted. Click it (or press Enter) to copy it, and that becomes the pick for the site.

The top of the popup always shows the command itself. A solid band means it's on the clipboard, with the reason it was picked. A dashed band means nothing's copied yet and shows what Enter would copy. Secret header values and cookies are masked there; the clipboard gets the real command.

Scripts, styles, images, fonts, CORS preflights, and requests to other sites are hidden by default. "Show N hidden" lists them in their own group.

**Record clicks** captures without reloading, for requests that only fire when you do something on the page (submitting a form, clicking a button). A page that came from a form POST is recorded instead of reloaded, since reloading it would send the form again. **Leave out cookies** copies the curl without the `-b` cookie flag, for sharing; changing it re-copies what's on the clipboard. The `Authorization` header stays in, so check it before you paste the curl anywhere public.

Pasting is safe in bash and zsh: every value is quoted so it stays one literal argument (history expansion included), and `--globoff` stops curl from expanding `{}` and `[]` in URLs into extra requests.

## Privacy

Nothing leaves the browser. The extension makes no network requests (its content security policy sets `connect-src 'none'`), loads no remote code, and has no dependencies. Captured requests, which include cookies and tokens, stay in memory and in `chrome.storage.session` (also memory only, cleared when Chrome quits). The only thing written to disk is the remembered pick per site, a method plus host and path pattern like `GET api.example.com/orders/:id`.

It uses Chrome's `debugger` permission to see full request headers, the same source DevTools reads from. While it's capturing, Chrome shows a "curl-grab started debugging this browser" bar. The bar goes away when the capture ends, and cancelling it stops the capture.

## Install

1. Open `chrome://extensions` and turn on Developer mode.
2. Click **Load unpacked** and choose the `extension/` folder.
3. Pin the extension. To change the shortcut, go to `chrome://extensions/shortcuts`.

To update, `git pull`, then click the reload arrow on curl-grab's card in `chrome://extensions`. Chrome doesn't update unpacked extensions on its own.

Chrome 118 or newer.

## Development

```sh
npm test          # unit tests for curl building and request picking
npm install       # Playwright, for the end-to-end run
npx playwright install chromium
npm run e2e       # drives the extension against a local site, runs the copied curls, saves screenshots to tmp/screenshots/
```

`npm run screenshots` reruns the end-to-end tests with the test site served as `app.example.com` and copies the README images into `docs/`.

The end-to-end run uses headless Chromium, so its clipboard is the browser's own and your system clipboard isn't touched.
