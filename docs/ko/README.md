# Korean docs

The Korean translation of the e2e docs. The site serves each page here at
`/docs/ko/<path>`; a page without a translation shows the English page with a
notice. English stays the source of truth.

This translation is best effort. English changes don't wait for it, so a page
here can lag behind its English page until someone who reads Korean updates
it. `pnpm docs:check` warns when a page's outline or code blocks differ from
the English page, or when `navigation.json` is missing a tab or group key or
carries one `docs/docs.json` no longer has. It does not catch changed English
prose or label text.

## Layout

- `docs/ko/<path>.mdx` translates `docs/<path>.mdx`: same path, same file name.
- `navigation.json` holds the Korean labels for every tab and group in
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
   Korean pages.
4. Keep snippet imports relative to the translated file by adding one `..`
   level for `docs/ko/`: `./snippets/x.jsx` becomes `../snippets/x.jsx` at the
   docs root, and `../snippets/x.jsx` becomes `../../snippets/x.jsx` under a
   nested folder such as `docs/ko/ci/`.

When you update a page, bring its outline, code, and labels in line with the
English page, including changes English made since. An English placeholder
heading is fine until someone translates it; deleting the translated page
falls back to English. When an English page moves or is deleted, its
translation moves or goes with it in the same change.

After applying a GitHub review suggestion on wrapped prose, reread the whole
paragraph against the English page. `pnpm docs:check` fails if a line repeats
the end of the line above it, but it cannot detect a silently dropped sentence.

## Style

- Write plain, concise technical Korean that a developer would say out loud.
  Prefer the polite informal style (해요체) in running prose and imperative
  verb endings for instructions («패키지를 설치하세요», «테스트를 실행하세요»).
  Avoid stiff 하십시오체 and literary endings.
- Keep sentences short, as in the English pages. Split a long English
  sentence into two rather than chaining relative clauses.
- Leave a half-width space between a Latin word or inline code and the
  Korean word that follows it: `e2e 설정`, `` `test()` 호출 ``.
- Attach a Korean particle (은/는, 이/가, 을/를, 에, 에서, 으로, 와/과, 의, 도,
  만, 입니다) directly to the Latin word, inline code, or link before it, with
  no space: «e2e가», «`test()`를 호출합니다», «GitHub Actions에서». The one
  exception is bold text whose closing `**` follows a code span or
  punctuation: CommonMark does not close it when Hangul follows directly, so
  keep one space (`` **`acquire`** 는 ``). Bold that closes after a letter
  attaches the particle as usual («**Mobile**을»).
- Keep product, package, and API names in English and Latin script: e2e,
  Playwright, `@e2e-dev/web`, MCP, CI, GitHub Actions. Keep literal CLI
  option labels such as **None** and **Skip for now** unchanged so readers
  can match them in the terminal.
- Never inflect inline code or Latin-script names. When a sentence needs a
  Korean particle, attach it directly after the Latin term, following the
  particle rule above («GitHub Actions에서», «`e2e.config.ts` 파일에서»).
- Headings and titles use sentence case for Latin words, like the English
  pages: only the first word and proper names start with a capital letter.
- Do not use en dashes or em dashes. Use a colon, comma, parentheses, or a
  plain hyphen (`-`) instead, and write numeric ranges with words
  («10초에서 16초», «285ms에서 335ms»).
- Use Korean quotation marks («…») in prose when quoting Korean text. Inline
  code and code blocks keep their own quotes.
- Follow the same pattern as [`docs/ja/README.md`](../ja/README.md).
  Framework nouns stay the loanword Korean developers already say, the way
  Japanese keeps テストスイート, ランナー, ステップ, ターゲット,
  プロバイダー, プルリクエスト, and リファレンス. Ordinary words stay
  Korean (*설정*, *실행*, *설치*). Microsoft Terminology is only a
  cross-check for those ordinary words. It is not the wording of this table.
- Distinguish *goal* («목표», Japanese ゴール) from *target* («타깃»,
  ターゲット). «골» is not used. *deterministic* is «결정론적»
  (決定論的). *redact* is «가리다» and pixel *mask* is «마스킹», the same
  split as Japanese 秘匿 and マスキング.
- Translate prose in exported prompt strings (such as `setupPrompt` on
  `quickstart.mdx`), keeping commands, code, and URLs unchanged. Code inside
  fenced blocks stays unchanged, including comments and prompt strings.
- Link to a reference page as «X 레퍼런스» in prose (Japanese
  «X リファレンス»). The closing heading «Next» is «다음».

| English | Korean | Japanese |
| --- | --- | --- |
| test, test suite | 테스트, 테스트 스위트 | テスト, テストスイート |
| agent, agentic | 에이전트, 에이전트형 | エージェント, エージェント型 |
| deterministic | 결정론적 | 決定論的 |
| engine | 엔진 | エンジン |
| runner | 러너 | ランナー |
| fixture | 픽스처 | フィクスチャ |
| locator | 로케이터 | ロケーター |
| step | 스텝 | ステップ |
| goal | 목표 | ゴール |
| assertion, check | 어설션, 확인 | アサーション |
| target | 타깃 | ターゲット |
| replay cache | 리플레이 캐시 | リプレイキャッシュ |
| executor | 익스큐터 | エグゼキューター |
| provider | 프로바이더 | プロバイダー |
| hosted browser, hosted device | 호스팅 브라우저, 호스팅 디바이스 | ホスト型ブラウザ |
| device | 디바이스 | デバイス |
| worker | 워커 | ワーカー |
| retry | 재시도 | リトライ |
| report, reporter | 리포트, 리포터 | レポート, レポーター |
| secret | 시크릿 | シークレット |
| redact | 가리다 | 秘匿 |
| mask (pixels) | 마스킹 | マスキング |
| session | 세션 | セッション |
| judge | 판정 모델 | ジャッジ |
| decision model, decision filter | 디시전 모델, 디시전 필터 | デシジョンモデル |
| coding agent | 코딩 에이전트 | コーディングエージェント |
| skill | 스킬 | スキル |
| pull request | 풀 리퀘스트 | プルリクエスト |
| config, configuration | 설정, 구성 | 設定 |
| screenshot | 스크린샷 | スクリーンショット |
| semantic tree | 시맨틱 트리 | セマンティックツリー |
| trace, trace page | 트레이스, 트레이스 페이지 | トレース |
| reference (docs) | 레퍼런스 | リファレンス |
| timeout | 타임아웃 | タイムアウト |
| daemon | 데몬 | デーモン |
| plugin | 플러그인 | プラグイン |
| preview | 프리뷰 | プレビュー |
| CI job | CI 잡 | ジョブ |
| continuous integration | 지속적 통합 | 継続的インテグレーション |
| fall back | 폴백하다 | フォールバック |
| origin | 오리진 | オリジン |
| form | 폼 | フォーム |
| self-healing | 셀프 힐링 | セルフヒーリング |
| bug bash | 버그 배시 | バグバッシュ |
| required check | 필수 체크 | チェック |
| checkout | 체크아웃 | チェックアウト |
| quickstart | 퀵스타트 | クイックスタート |
| open source | 오픈소스 | オープンソース |
| end-to-end test | 엔드투엔드 테스트 | エンドツーエンドテスト |
| subscription | 구독 | サブスクリプション |
| simulator, emulator | 시뮬레이터, 에뮬레이터 | シミュレーター, エミュレーター |
| real device | 실기기 | 実機 |
| launch arguments | 실행 인자 | 起動引数 |
| deep link | 딥 링크 | ディープリンク |
| shard, sharding | 샤드, 샤딩 | シャーディング |
| flaky test | 불안정한 테스트 (flaky) | |
| merge request | 머지 리퀘스트 | マージリクエスト |
| harness | 하네스 | |
| Next (closing heading) | 다음 | 次 |
