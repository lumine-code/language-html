const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const path = require("path");
const { Point } = require("lumine");

const HIGHLIGHTS_PATH = path.join(__dirname, "../..", "grammars", "html-highlights.scm");
const SYMBOL_FIXTURES = require("../../spec/fixtures/symbols.json");
const specPackagePath = (name) => {
  const sibling = path.resolve(__dirname, "../../..", name);
  return fs.existsSync(path.join(sibling, "package.json")) ? sibling : name;
};

describe("WASM Tree-sitter HTML grammars", () => {
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-html");
    // EJS injects javascript into its directives; ERB injects ruby, which is not
    // bundled, so its directives stay unhighlighted here. The fixtures assert only
    // the scopes the embedded-template grammars own, so both cases are covered.
    await lumine.packages.activatePackage(
      path.resolve(__dirname, "../../..", "language-javascript"),
    );
  });

  it("tokenizes HTML tags, attributes and values", async () => {
    await runGrammarTests(
      path.join(__dirname, "../../spec/fixtures", "tree-sitter-html.html"),
      /<!--/,
      /-->/,
    );
  });

  for (const [scopeName, fixture] of Object.entries(SYMBOL_FIXTURES)) {
    it(`navigates useful named HTML targets in ${scopeName}`, async () => {
      await lumine.packages.activatePackage(specPackagePath("language-ruby"));
      const symbolPackage = await lumine.packages.activatePackage(
        specPackagePath("symbol-tree-sitter"),
      );
      const provider = symbolPackage.mainModule.provideDocumentSymbolProvider();
      const editor = await lumine.workspace.open();
      editor.setGrammar(lumine.grammars.grammarForScopeName(scopeName));
      editor.setText(fixture.text);
      await editor.whenGrammarSettled();
      assert.equal(
        (
          await provider.getDocumentSymbolSources(editor, { signal: new AbortController().signal })
        )[0].score,
        0.999,
      );
      const symbols = await provider.getDocumentSymbols(editor, {
        sourceId: "symbol-tree-sitter",
        signal: new AbortController().signal,
      });
      const namesAndTags = symbols.map(({ name, tag }) => ({ name, tag }));
      if (fixture.only) assert.deepEqual(namesAndTags, fixture.symbols);
      for (const expected of fixture.symbols)
        assert.ok(
          namesAndTags.some((symbol) => isDeepStrictEqual(symbol, expected)),
          expected.name,
        );
      for (const absent of fixture.absent || [])
        assert.ok(!symbols.map(({ name }) => name).includes(absent));
      for (const symbol of symbols) {
        assert.equal(symbol.range.containsPoint(symbol.position), true);
        assert.ok(editor.getTextInBufferRange(symbol.range).includes(symbol.name));
      }
    });
  }

  it("injects separate script and style bodies without including their tags", async () => {
    await lumine.packages.activatePackage(path.resolve(__dirname, "../../..", "language-css"));
    const editor = await lumine.workspace.open();
    editor.setGrammar(lumine.grammars.grammarForScopeName("text.html.basic"));
    const text =
      "<script>const first = 1;</script><script>const second = 2;</script><style>.card { color: red; }</style><script></script><style></style>";
    editor.setText(text);
    await editor.languageMode.ready;
    await editor.languageMode.atTransactionEnd();
    const layers = editor.languageMode.getAllInjectionLayers();
    assert.equal(layers.filter((layer) => layer.grammar.scopeName === "source.js").length, 2);
    assert.equal(layers.filter((layer) => layer.grammar.scopeName === "source.css").length, 1);
    for (const [needle, scope] of [
      ["first", "source.js"],
      [".card", "source.css"],
    ]) {
      const point = editor.getBuffer().positionForCharacterIndex(text.indexOf(needle));
      assert.ok(editor.scopeDescriptorForBufferPosition(point).getScopesArray().includes(scope));
    }
    assert.ok(
      !editor.scopeDescriptorForBufferPosition([0, 2]).getScopesArray().includes("source.js"),
    );
  });

  it("parses code split across EJS directives as one JavaScript document", async () => {
    const editor = await lumine.workspace.open();
    editor.setGrammar(lumine.grammars.grammarForScopeName("text.html.ejs"));
    editor.setText("<% if (ready) { %>\n<p>content</p>\n<% } %>");
    await editor.languageMode.ready;
    await editor.languageMode.atTransactionEnd();
    const layers = editor.languageMode
      .getAllInjectionLayers()
      .filter((layer) => layer.grammar.scopeName === "source.js");
    assert.equal(layers.length, 1);
    assert.equal(layers[0].tree.rootNode.hasError, false);
    assert.ok(
      editor
        .scopeDescriptorForBufferPosition([1, 1])
        .getScopesArray()
        .includes("entity.name.tag.block.p.html"),
    );
    assert.ok(
      !editor.scopeDescriptorForBufferPosition([1, 1]).getScopesArray().includes("source.js"),
    );
  });

  it("distinguishes both delimiters of empty quoted attributes", async () => {
    const editor = await lumine.workspace.open("empty-attributes.html");
    const text = `<input first="" second=''>`;
    editor.setText(text);
    await editor.languageMode.ready;

    const scopesAt = (needle, occurrence) => {
      let index = -1;
      for (let count = 0; count <= occurrence; count++) index = text.indexOf(needle, index + 1);
      return editor
        .scopeDescriptorForBufferPosition(editor.getBuffer().positionForCharacterIndex(index))
        .getScopesArray();
    };

    for (const [quote, opening, closing] of [
      ['"', 0, 1],
      ["'", 0, 1],
    ]) {
      assert.ok(scopesAt(quote, opening).includes("punctuation.definition.string.begin.html"));
      assert.ok(!scopesAt(quote, opening).includes("punctuation.definition.string.end.html"));
      assert.ok(scopesAt(quote, closing).includes("punctuation.definition.string.end.html"));
      assert.ok(!scopesAt(quote, closing).includes("punctuation.definition.string.begin.html"));
    }
  });

  it("preserves structural, block, inline, custom, and delimiter tag scopes", async () => {
    const editor = await lumine.workspace.open("tag-scopes.html");
    const text = [
      "<html>",
      "<div>",
      "<span>",
      "<custom data-double=\"value\" data-single='other' data-plain=plain />",
      "</span>",
      "</div>",
      "</html>",
    ].join("\r\n");
    editor.setText(text);
    await editor.languageMode.ready;

    const scopesAt = (needle, offset = 0, occurrence = 0) => {
      let index = -1;
      for (let count = 0; count <= occurrence; count++) index = text.indexOf(needle, index + 1);
      return editor
        .scopeDescriptorForBufferPosition(
          editor.getBuffer().positionForCharacterIndex(index + offset),
        )
        .getScopesArray();
    };

    for (const occurrence of [0, 1]) {
      assert.ok(scopesAt("html", 0, occurrence).includes("entity.name.tag.structure.html.html"));
      assert.ok(scopesAt("div", 0, occurrence).includes("entity.name.tag.block.div.html"));
      assert.ok(scopesAt("span", 0, occurrence).includes("entity.name.tag.inline.span.html"));
    }
    assert.ok(scopesAt("custom").includes("entity.name.tag.html"));
    assert.ok(scopesAt("<custom").includes("punctuation.definition.tag.begin.html"));
    assert.ok(scopesAt("/>", 1).includes("punctuation.definition.tag.end.html"));
    assert.ok(scopesAt("</span>").includes("punctuation.definition.tag.begin.html"));
    assert.ok(
      scopesAt("</span>", "</span>".length - 1).includes("punctuation.definition.tag.end.html"),
    );
    assert.ok(scopesAt("data-double").includes("entity.other.attribute-name.html"));
    assert.ok(scopesAt('"value"', 1).includes("string.quoted.double.html"));
    assert.ok(scopesAt("'other'", 1).includes("string.quoted.single.html"));
    assert.ok(scopesAt("plain", 0, 1).includes("string.unquoted.html"));
  });

  it("keeps a six-row tile local inside a 6000-attribute start tag", async () => {
    const editor = await lumine.workspace.open("large-start-tag.html");
    const lines = [
      "<root",
      ...Array.from({ length: 6000 }, (_, index) => `  key_${index}="value_${index}"`),
      ">body</root>",
    ];
    editor.setText(lines.join("\r\n"));
    const languageMode = editor.getBuffer().languageMode;
    await languageMode.ready;
    assert.equal(languageMode.tree.rootNode.hasError, false);

    const startRow = 2998;
    const endRow = startRow + 6;
    const layer = languageMode.rootLanguageLayer;
    const captures = layer.queries.highlightsQuery.captures(layer.tree.rootNode, {
      startPosition: new Point(startRow, 0),
      endPosition: new Point(endRow, 0),
    });

    assert.ok(captures.length <= 60);
    assert.equal(
      captures.every(
        ({ node }) => node.startPosition.row >= startRow && node.startPosition.row < endRow,
      ),
      true,
    );
  });

  it("keeps unbounded tag contexts leaf-rooted", () => {
    const query = fs.readFileSync(HIGHLIGHTS_PATH, "utf8");
    assert.doesNotMatch(query, /^\((?:start_tag|end_tag|self_closing_tag)\b/m);
    assert.ok(query.includes('(#is? test.childOfType "start_tag end_tag")'));
    assert.ok(query.includes('(#is? test.childOfType "start_tag end_tag self_closing_tag")'));
  });

  it("tokenizes EJS directives", async () => {
    await runGrammarTests(
      path.join(__dirname, "../../spec/fixtures", "tree-sitter-ejs.ejs"),
      /<!--/,
      /-->/,
    );
  });

  it("tokenizes ERB directives", async () => {
    await runGrammarTests(
      path.join(__dirname, "../../spec/fixtures", "tree-sitter-erb.erb"),
      /<!--/,
      /-->/,
    );
  });
});
