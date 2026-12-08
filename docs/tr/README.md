# Turkish docs

The Turkish translation of the e2e docs. The site serves each page here at
`/docs/tr/<path>`; a page without a translation shows the English page with a
notice. English stays the source of truth.

This translation is best effort. English changes don't wait for it, so a page
here can lag behind its English page until someone who reads Turkish updates
it. `pnpm docs:check` warns when a page's outline or code blocks differ from
the English page, or when `navigation.json` is missing a tab or group key or
carries one `docs/docs.json` no longer has. It does not catch changed English
prose or label text.

## Layout

- `docs/tr/<path>.mdx` translates `docs/<path>.mdx`: same path, same file name.
- `navigation.json` holds the Turkish labels for every tab and group in
  `docs/docs.json` (`tabs`, `groups`), keyed by the English label. The
  navigation order and pages come from `docs/docs.json`; there is no second
  navigation to keep in sync.
- Images, snippets, and `docs/examples/` are shared with the English pages.

## Updating a translation

1. Translate the text: prose, frontmatter `title`, `description`, and
   `sidebarTitle`, and the human-readable attributes of components (`title`
   on `<Card>`, `<Accordion>`, `<Tab>`, `<Step>`, and the text inside `<Note>`,
   `<Warning>`, `<Tip>`).
2. Keep the outline: the same headings (h1 to h4) at the same levels in the
   same order, the same `<Tab>` and `<Accordion>` elements in the same order,
   and every `id="..."`. The site gives a translated heading the English
   heading's id by position, so links and the language switcher land on the
   same section. `pnpm docs:check` (`scripts/check-docs-translations.ts`) warns
   when the outline drifts.
3. Leave code alone: fenced code blocks (including comments and fence titles),
   inline code, URLs, link targets, and `#anchors` stay exactly as on the
   English page. `pnpm docs:check` warns when a code block differs. Links stay
   docs-root relative (`/quickstart#install`); the site points them at the
   Turkish pages.
4. Keep snippet imports relative to the translated file by adding one `..`
   level for `docs/tr/`: `./snippets/x.jsx` becomes `../snippets/x.jsx` at the
   docs root, and `../snippets/x.jsx` becomes `../../snippets/x.jsx` under a
   nested folder such as `docs/tr/ci/`.

When you update a page, bring its outline, code, and labels in line with the
English page, including changes English made since. An English placeholder
heading is fine until someone translates it; deleting the translated page
falls back to English. When an English page moves or is deleted, its
translation moves or goes with it in the same change.

After applying a GitHub review suggestion on wrapped prose, reread the whole
paragraph against the English page. `pnpm docs:check` fails if a line repeats
the end of the line above it, but it cannot detect a silently dropped sentence.

## Style

- Do not translate word for word. Prioritize natural, fluent Turkish phrasing
  over literal accuracy, while keeping every fact, caveat, and detail from the
  original page in the same section. Turkish puts the verb last, so reorder
  the sentence instead of following the English word order.
- Plain, concise technical Turkish. Prefer active verbs over long passive or
  noun-heavy constructions (`-ma/-me` chains such as "yapılandırılmasının
  sağlanması"). Split a long English sentence into two rather than chaining
  relative clauses.
- Address the reader with informal *sen* (*sen*, *seni*, *sana*, *senin*) and
  second-person singular imperatives: "Paketi kur", "Testi çalıştır", not
  *siz* and not impersonal passive phrasing ("Kurulması gerekir").
- Write the way Turkish developers read and work. Use natural Turkish words
  where they are standard (*tarayıcı*, *cihaz*, *uygulama*, *ekran görüntüsü*,
  *yapılandırma*, *hata ayıklama*, *önbellek*, *sürüm*). Keep established
  terms that developers say in English as is (*cache* only in code, *workflow*,
  *pull request*, *deep link*, *test ID*, *keychain*, *bug bash*).
- Avoid calques and machine-translation phrasing: say "tarayıcıyı kontrol
  eder" or "tarayıcıyı yönetir" for "drives a browser", not a word-for-word
  rendering of "drive". Do not stack *-dır/-dir* statements where a plain verb
  works, and do not leave English word order ("Bu, bir testtir ki ...").
- Headings and titles use sentence case, like the English pages: only the first
  word and proper names start with a capital letter.
- Use straight double quotes ("...") in prose, as the English pages do. Inline
  code and code blocks keep their own quotes.
- Do not use en dashes or em dashes anywhere in the locale. Use a colon, comma,
  parentheses, or a plain hyphen (`-`) instead, and write numeric ranges with
  words ("10 ile 16 saniye arası", "285 ile 335 ms arası").
- Keep product, package, and API names in English and Latin script: e2e,
  Playwright, `@e2e-dev/web`, MCP, CI, GitHub Actions, Pixel Fold. Keep literal
  CLI option labels such as **Web**, **Mobile**, and **Skip for now**
  unchanged so readers can match them in the terminal.
- Turkish suffixes attach to Latin names and acronyms with an apostrophe and
  follow how the word is read aloud: "e2e'nin", "CI'da", "MCP sunucusu",
  "Playwright'ın", "`e2e.config.ts` dosyasında". Never inflect inline code
  directly: put a Turkish noun after it ("`agent.act` adımı", "`expect` çağrısı").
  Words in the TDK dictionary (*test*, *site*, *sunucu*) take no apostrophe
  ("testin", "sitede"). The apostrophe also drops after institution names
  ("Türk Dil Kurumundan"), but stays after product names such as GitHub.
- Follow the TDK spelling guide (<https://yazim.tdk.gov.tr/>): *yapay zekâ*, *de/da*
  and *ki* written by their rules, *-ken* attached, *ya da* split.
- Use "parametre" (not "bayrak") for CLI flags, "MCP sunucusu" for the MCP
  server, "e2e skill'i" for the e2e skill, and "iz" or "iz sayfası" for a
  trace page.
- Translate prose in exported prompt strings (such as `setupPrompt` on
  `quickstart.mdx`), keeping commands, code, and URLs unchanged. Code inside
  fenced blocks stays unchanged, including comments and prompt strings.
- Link to a reference page as "X başvurusu" or "X API başvurusu" in prose.

| English | Turkish |
| --- | --- |
| app, application | uygulama |
| open source | açık kaynak |
| test, test suite | test, test paketi |
| end-to-end test | uçtan uca test |
| agent, agentic | ajan, ajan tabanlı |
| AI, artificial intelligence | yapay zekâ |
| agent step | ajan adımı |
| agent turn | ajan turu |
| deterministic | deterministik |
| engine | motor |
| runner | çalıştırıcı |
| fixture | fixture |
| harness | harness |
| locator | locator |
| matcher | matcher |
| step | adım |
| goal | hedef |
| assertion, check | doğrulama |
| target | target (hedef ile karışmasın diye çevrilmez) |
| cache, replay cache | önbellek, yeniden oynatma önbelleği |
| strict cache mode | katı önbellek modu |
| recording | kayıt |
| replay (verb) | yeniden oynatmak |
| hand-off (to the agent) | ajana devretme |
| executor | executor |
| provider | sağlayıcı |
| hosted browser, hosted device | barındırılan tarayıcı, barındırılan cihaz |
| device | cihaz |
| simulator, emulator | simülatör, emülatör |
| real device, physical device | gerçek cihaz, fiziksel cihaz |
| lease (a device) | kiralamak |
| launch arguments | başlatma argümanları |
| permissions | izinler |
| warm-up | ön ısınma |
| daemon | daemon |
| bundle ID | bundle ID |
| test ID | test ID |
| tap, swipe | dokunma, kaydırma (`tap`, `swipe` kod adı olarak kalır) |
| keychain | keychain |
| deep link | deep link |
| worker | worker |
| retry | yeniden deneme |
| flaky test | kararsız (flaky) test |
| attempt | deneme |
| run (noun) | çalıştırma |
| trace, trace page | iz, iz sayfası |
| artifact | artifact |
| report, reporter | rapor, reporter |
| credentials | kimlik bilgileri |
| secret | gizli bilgi (secret) |
| redact | maskelemek |
| session | oturum |
| judge | hakem model (`judge`) |
| verdict | karar |
| decision model | karar modeli |
| coding agent | kodlama ajanı |
| skill, e2e skill | skill, e2e skill'i |
| plugin | eklenti |
| prompt | prompt |
| wizard | kurulum sihirbazı |
| bug bash | bug bash |
| visual testing | görsel test |
| self-healing tests | kendini onaran testler |
| user flow | kullanıcı akışı |
| flow | akış |
| pull request | pull request |
| commit (verb) | commit'lemek |
| mock | mock, mock'lamak |
| config, configuration | yapılandırma, config dosyası |
| flag (CLI) | parametre |
| MCP server | MCP sunucusu |
| debugging | hata ayıklama |
| screenshot | ekran görüntüsü |
| snapshot | snapshot |
| semantic tree | semantik ağaç |
| accessibility tree | erişilebilirlik ağacı |
| viewport | viewport |
| headed, headless | headed, headless |
| browser | tarayıcı |
| build, debug build, release build | derleme, debug derlemesi, release derlemesi |
| deploy, deployment | dağıtım, deploy |
| staging, production | staging, production |
| preview (deployment) | önizleme (preview) |
| timeout | zaman aşımı |
| CI job, workflow | CI job'u, workflow |
| shard, sharding | shard, shard'lama |
| required check | zorunlu kontrol |
| merge queue | birleştirme kuyruğu |
| affected tests | değişiklikten etkilenen testler |
| exit code | çıkış kodu |
| subscription | abonelik |
| sign in | giriş yapmak |
| dev server | geliştirme sunucusu |
| reference (docs) | Başvuru (sekme, kartlar); X başvurusu (metin) |
| Next (closing heading) | Sıradaki adımlar |
