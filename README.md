# Workers env

A Chrome extension for replacing build and runtime variables and secrets on a Cloudflare Worker from a pasted `.env` file.

## Use it

1. Open your Worker in the Cloudflare dashboard and go to **Settings**.
2. Open the extension on that tab, pick **Build** or **Runtime**, and choose **Production** or **Previews Base** (all four targets keep separate staged `.env` lists). **Sync** is enabled once the extension finds the matching section and environment on the page.
3. Click any cell and paste — a whole `.env`, or columns copied from a spreadsheet, fills rows from that cell down. Typing in a cell works the same as any spreadsheet; the last row is always blank.
4. **Sync** deletes existing variables in that section on Cloudflare and adds your staged rows (or removes all variables on Cloudflare if your staged list is empty). **Clear Cloudflare** deletes every variable in that section without clearing your staged list.

Rows with no name are ignored. New names default to Secret; public prefixes (`VITE_`, `PUBLIC_`, `NEXT_PUBLIC_`, `NUXT_PUBLIC_`, `REACT_APP_`, `EXPO_PUBLIC_`, `GATSBY_`) default to Variable.

The popup matches any `dash.cloudflare.com` tab and finds each section by its markup, so no account or worker id is baked into the manifest.

## Notes

- State is kept in `browser.storage.local` so closing the popup does not lose it. It is not encrypted.
- The content script targets:
  - **Build**: the `SettingsCard` identified by `KumoBuildVariableEditorRow` / `WorkersBuildVariablesTable.tsx` markers.
  - **Runtime**: the `PageSettingsSection#variables` section (`WorkersVariablesTable.tsx` + `AddEnvironmentVariableDialog.tsx`).
- Cloudflare's dashboard markup is not a public API. If the Settings page changes, update the selectors in `src/entrypoints/content.ts`.
- Sync is destructive. If it fails midway, the section can be left empty; the popup reports what happened but cannot roll back.

## Develop

```sh
bun install
bun run dev        # load .output/chrome-mv3 as an unpacked extension
bun run test       # parser and validation checks
bun run check      # svelte-check
bun run build
```
