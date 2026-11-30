export function syntaxSources(language) {
  const grammars = language.inline ? [language, language.inline] : [language];
  return grammars.flatMap(({ wasm, queries, injections }) => [wasm, ...(queries ?? []), ...(injections ?? [])]);
}
