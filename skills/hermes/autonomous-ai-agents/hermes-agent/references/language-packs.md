# Adding a UI language to the desktop app

`display.language` (aliases like `pt-br` -> `pt`) localizes CLI/gateway/TUI strings
from `locales/<lang>.yaml` + `locales/<lang>.tui.yaml`. The DESKTOP app's language
switcher is a separate list: its bundled locales live in
`apps/desktop/src/i18n/languages.ts` (LOCALE_OPTIONS — e.g. en/es/fr/de/ja/zh/zh-hant/ar/ru/it
by version; check the file). A core language missing there (pt!) never appears in
the picker, and setting display.language to it changes nothing on the desktop UI.

Fix: install a community **language-pack plugin** that registers the desktop surface.

1. Find it: `manage_catalog action=search query=portuguese` (or the language name) ->
   e.g. `hermes-lang-pt-br` (StudioCodeAI repo; core+tui+desktop surfaces). The
   desktop's in-chat approval card may settle as `not_connected`/deadline when no
   desktop UI is attached — installing via CLI is the working path.
2. `hermes plugins install hermes-lang-pt-br` (clones the repo to ~/.hermes/plugins/)
3. `hermes plugins enable hermes-lang-pt-br` — prints
   "Gateway reloaded plugins — active in the running gateway now: locales."
4. `hermes config set display.language pt-br` — a pack-supplied id wins over the
   alias, so use the pack's exact id (check `pack_languages()`).
5. Verify what the backend will serve (MUST run `discover_plugins()` first, else
   the pack layer is invisible and you get 0 keys):
   `python3 -c "from hermes_cli.plugins import discover_plugins;discover_plugins();from agent import i18n;from agent.i18n_layers import pack_languages;print(sorted(pack_languages()));rid=i18n.resolve_language_id('pt-br');print(rid,[ (s,len(i18n.surface_catalog(rid,s))) for s in ('core','tui','desktop')])"`
   Also `i18n.language_options()` must list the id with `surfaces` containing
   `desktop` and `source` `plugin:<name>`.
6. Restart the desktop app (or reconnect its socket): the picker then shows the
   endonym ("Português (Brasil)") and the app applies display.language on boot.

Pack never auto-changes display.language — the user always opts in.
