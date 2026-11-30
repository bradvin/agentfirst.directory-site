import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { renderMarkdown } from "../src/lib/markdown.ts";

const require = createRequire(import.meta.url);

test("rendering resolves the approved Markdown security patch floor", () => {
  assert.equal(require("markdown-it/package.json").version, "14.3.3");
});

test("Markdown keeps typography, links, body formatting and raw-HTML escaping", () => {
  assert.equal(renderMarkdown('A **tool** with [docs](https://example.com).\n\nRaw <script>synthetic</script> is text.'), '<p>A <strong>tool</strong> with <a href="https://example.com">docs</a>.</p>\n<p>Raw &lt;script&gt;synthetic&lt;/script&gt; is text.</p>\n');
  assert.equal(renderMarkdown('"Synthetic" -- ...'), '<p>“Synthetic” – …</p>\n');
  assert.equal(renderMarkdown("https://example.com"), '<p><a href="https://example.com">https://example.com</a></p>\n');
});

// Finite advisory-shaped corpus, not a load test or a timing/complexity proof.
// The patch-floor assertion above prevents reverting either dependency fix.
test("bounded smartquotes and multiline reference corpus renders", { timeout: 5000 }, () => {
  const quotes = renderMarkdown('"a '.repeat(8000) + "b' ".repeat(8000));
  assert.ok(quotes.startsWith("<p>"));
  assert.ok(quotes.includes("a "));
  const references = renderMarkdown('[a]: /u "' + "x\n".repeat(4000));
  assert.ok(references.includes("[a]"));
  assert.ok(references.includes("x\nx"));
});
