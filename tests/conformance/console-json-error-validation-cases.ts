import assert from "node:assert/strict";
import test from "node:test";
import { jsonErrorOffset, jsonObjectProblem } from "../../apps/controller/src/console/dom.mts";
import { at } from "./console-json-error-expected.ts";

export function registerConsoleJsonErrorValidationCases(): void {
  test("empty, valid and non-object input keep their messages", () => {
    assert.equal(jsonObjectProblem(""), "Enter a valid JSON object.");
    assert.equal(jsonObjectProblem(" \n\t"), "Enter a valid JSON object.");
    assert.equal(jsonObjectProblem('{"a": [1, {"b": null}]}'), undefined);
    for (const value of ["[]", "null", "1", '"x"', "true"]) {
      assert.equal(
        jsonObjectProblem(value),
        "Enter a valid JSON object, not an array or a single value.",
      );
    }
  });

  test("deeply nested input still gets a position without overflowing the stack", () => {
    const depth = 200_000;
    assert.equal(jsonObjectProblem(`{"a": ${"[".repeat(depth)}x`), at(1, depth + 7));
    assert.equal(jsonErrorOffset("[".repeat(depth) + "]".repeat(depth)), undefined);
  });

  test("Configuration rejects nested numbers that would be saved as null", () => {
    const problem = "A number is too large or too small to save. Use a number closer to zero.";
    for (const number of ["1e400", "-1E400", "9".repeat(400)]) {
      assert.equal(jsonObjectProblem(`{"thresholds":[1,{"value":${number}},3]}`), problem);
    }
    // Syntax and root-shape errors keep their existing, more specific feedback.
    assert.equal(jsonObjectProblem('{"value":1e400,}'), at(1, 16));
    assert.equal(
      jsonObjectProblem("[1e400]"),
      "Enter a valid JSON object, not an array or a single value.",
    );
  });

  test("Configuration checks the value of each number against its saved decimal form", () => {
    for (const token of [
      "9007199254740993",
      "-9007199254740993.0",
      "9.007199254740993e15",
      "0.10000000000000001",
    ]) {
      assert.match(jsonObjectProblem(`{"values":[1,{"id":${token}}]}`) ?? "", /would be rounded/);
    }
    for (const token of ["1e-400", "-0.5E-500"]) {
      assert.match(jsonObjectProblem(`{"ratio":${token}}`) ?? "", /saved as zero/);
    }
    assert.equal(jsonObjectProblem('{"id":9007199254740993,}'), at(1, 24));
    assert.equal(
      jsonObjectProblem(
        String.raw`{"1e-400":"a \"9007199254740993\"","values":[9007199254740992,9.007199254740994e15,5e-324,0e-400,-0.00E+999,9.50e-2]}`,
      ),
      undefined,
    );
  });

  test("only the last value of a repeated object key can change on save", () => {
    for (const token of ["1e400", "1e-400", "9007199254740993"]) {
      assert.equal(jsonObjectProblem(`{"amount":${token},"amount":2}`), undefined);
      assert.equal(
        jsonObjectProblem(String.raw`{"draft":[{"a":${token}}],"dr\u0061ft":null}`),
        undefined,
      );
      assert.equal(
        jsonObjectProblem(`{"items":[{"amount":2,"amount":${token}},{"amount":2}]}`),
        jsonObjectProblem(`{"amount":${token}}`),
      );
    }
    assert.match(
      jsonObjectProblem(String.raw`{"v":1e400,"\u0076":0,"ok":1,"bad":1e-400}`) ?? "",
      /saved as zero/,
    );
  });

  test("Configuration keeps finite exponents, null and numeric-looking strings valid at depth", () => {
    const depth = 20_000;
    const wrap = (value: string) => `{"nested":${"[".repeat(depth)}${value}${"]".repeat(depth)}}`;
    assert.equal(
      jsonObjectProblem(wrap('[null,"1e400","-1E400",1e308,-1E308,2.5e-3,0]')),
      undefined,
    );
    assert.equal(
      jsonObjectProblem(wrap("-1e400")),
      "A number is too large or too small to save. Use a number closer to zero.",
    );
    assert.match(jsonObjectProblem(wrap("1e-400")) ?? "", /saved as zero/);
    assert.equal(jsonObjectProblem(wrap('{"a":1e400,"a":2}')), undefined);
  });

  test("the scan agrees with the engine wherever the engine names a position", () => {
    // Every one-character deletion, insertion and replacement of a document that uses each part
    // of the grammar: the scan finds an error exactly when JSON.parse throws, and at the same
    // offset whenever V8's message names one.
    const base =
      '{\n  "a": [1, -2.5e+3, 4E-1, 0, true, false, null, "x\\n\\u00e9\\"y\\/\\r"],\n  "b": {"c": {}, "d": []}\r\n}';
    const characters = [...'"{}[],:x01-.eE+/u\\ \t\n\rt', "\u0001", "\uFEFF"];
    const variants = new Set<string>();
    for (let index = 0; index <= base.length; index += 1) {
      variants.add(base.slice(0, index));
      variants.add(base.slice(0, index) + base.slice(index + 1));
      for (const character of characters) {
        variants.add(base.slice(0, index) + character + base.slice(index));
        variants.add(base.slice(0, index) + character + base.slice(index + 1));
      }
    }
    let positioned = 0;
    for (const text of variants) {
      let message;
      try {
        JSON.parse(text);
      } catch (error) {
        assert.ok(error instanceof SyntaxError);
        message = error.message;
      }
      const offset = jsonErrorOffset(text);
      assert.equal(offset === undefined, message === undefined, JSON.stringify(text));
      const engine = /at position (\d+)/.exec(message ?? "");
      if (engine) {
        positioned += 1;
        assert.equal(offset, Number(engine[1]), `${JSON.stringify(text)}: ${message}`);
      }
    }
    assert.ok(positioned > 1000, `only ${positioned} positioned engine errors`);
  });
}
