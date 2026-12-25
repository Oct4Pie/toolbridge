import { expect } from "chai";
import { describe, it } from "mocha";

import { findToolCalls } from "../../../parsers/callDetector.js";

interface TestCase {
  name: string;
  content: string;
  parameters: string[];
}

describe("Testing Tool Call Validation with Problematic Content in Parameters", function () {
  const knownTools: string[] = [
    "insert_edit_into_file",
    "read_file",
    "run_in_terminal",
    "create_file",
  ];

  const testCases: TestCase[] = [
    {
      name: "HTML doctype and structure",
      content: `<insert_edit_into_file>
  <explanation>Add HTML content</explanation>
  <filePath>/path/to/file.html</filePath>
  <code><!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Document</title>
</head>
<body>
    <h1>Hello World</h1>
</body>
</html></code>
</insert_edit_into_file>`,
      parameters: ["explanation", "filePath", "code"],
    },

    {
      name: "HTML with comments and invalid XML structure",
      content: `<insert_edit_into_file>
  <explanation>Add HTML with comments</explanation>
  <filePath>/test/file.html</filePath>
  <code><!-- HTML comment -->
<div class="container">
  <p>This is a paragraph with a self-closing tag <br> and unclosed angle brackets size < 10</p>
</div></code>
</insert_edit_into_file>`,
      parameters: ["explanation", "filePath", "code"],
    },

    {
      name: "JavaScript code with angle brackets",
      content: `<insert_edit_into_file>
  <explanation>Add JavaScript</explanation>
  <filePath>/test/file.js</filePath>
  <code>function compareValues(a, b) {
  if (a < b) {
    return -1;
  } else if (a > b) {
    return 1;
  }
  return 0;
}</code>
</insert_edit_into_file>`,
      parameters: ["explanation", "filePath", "code"],
    },

    {
      name: "Python code with angle brackets",
      content: `<insert_edit_into_file>
  <explanation>Add Python code</explanation>
  <filePath>/test/file.py</filePath>
  <code>def filter_items(items):
    return [i for i in items if i < 10 and i > 0]
  
# Testing with list comprehension
filtered = [x for x in range(20) if x < 15]</code>
</insert_edit_into_file>`,
      parameters: ["explanation", "filePath", "code"],
    },

    {
      name: "XML content inside tool parameter",
      content: `<create_file>
  <filePath>/test/config.xml</filePath>
  <content><?xml version="1.0" encoding="UTF-8"?>
<configuration>
  <appSettings>
    <add key="theme" value="dark" />
    <add key="fontSize" value="12" />
    <setting enabled="true">
      <n>AutoSave</n>
      <value>300</value>
    </setting>
  </appSettings>
</configuration></content>
</create_file>`,
      parameters: ["filePath", "content"],
    },
  ];

  testCases.forEach((testCase) => {
    it(`handle ${testCase.name}`, function () {
      const calls = findToolCalls(testCase.content, knownTools).calls;
      expect(calls).to.have.length(1);
      expect(calls[0]?.arguments).to.have.all.keys(testCase.parameters);
    });
  });
});
