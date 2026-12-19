---
name: "App Quality"
description: "Evaluates Markdown rendering correctness, XSS escaping, and node:test pass proof."
scopeMode: "task"
labels:
  - value: "pass"
    score: 1.0
    description: "Changes are covered by node:test assertions and preserve HTML escaping."
  - value: "fail"
    score: 0.0
    description: "Tests failed or unsafe unescaped HTML output was introduced."
passingScore: 0.8
samplingRate: 100
---
Verify that `npm test` passed and HTML escaping remains intact in `src/app.mjs`.
