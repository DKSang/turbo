import assert from "node:assert/strict";
import test from "node:test";
import { escapeHtml, renderMarkdownToHtml } from "../src/app.mjs";

test("escapeHtml escapes special characters", () => {
  assert.equal(escapeHtml('<script>"x"</script>'), "&lt;script&gt;&quot;x&quot;&lt;/script&gt;");
});

test("renderMarkdownToHtml renders headings, bullets, and paragraphs", () => {
  const html = renderMarkdownToHtml("# Hello\n\n- Item A\n\nBody text");
  assert.equal(
    html,
    "<h1>Hello</h1>\n<li>Item A</li>\n<p>Body text</p>",
  );
});
