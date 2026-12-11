import type { MarkedToken, Token, Tokens } from "marked";
import { element } from "./dom.mjs";
import { lexer } from "./marked.mjs";

// Skill authors control this Markdown. Build a document from text and formatting
// tokens only, without executing HTML or loading resources from the document.
function parts(tokens: Token[]): (string | HTMLElement)[] {
  return (tokens as MarkedToken[]).map((token) => {
    switch (token.type) {
      case "heading":
        return element(
          (["h1", "h2", "h3", "h4", "h5", "h6"] as const)[token.depth - 1]!,
          {},
          ...parts(token.tokens),
        );
      case "paragraph":
        return element("p", {}, ...parts(token.tokens));
      case "strong":
      case "em":
      case "del":
      case "blockquote":
        return element(token.type, {}, ...parts(token.tokens));
      case "br":
      case "hr":
        return element(token.type);
      case "code":
        return element("pre", {}, element("code", {}, token.text));
      case "codespan":
        return element("code", {}, token.text);
      case "list":
        return element(
          token.ordered ? "ol" : "ul",
          token.start ? { start: token.start } : {},
          ...token.items.map((item) => element("li", {}, ...parts(item.tokens))),
        );
      case "table": {
        const row = (cells: Tokens.TableCell[]) =>
          element(
            "tr",
            {},
            ...cells.map((cell) => element(cell.header ? "th" : "td", {}, ...parts(cell.tokens))),
          );
        return element(
          "table",
          {},
          element("thead", {}, row(token.header)),
          element("tbody", {}, ...token.rows.map(row)),
        );
      }
      case "link":
        return /^https:\/\//i.test(token.href)
          ? element(
              "a",
              { href: token.href, target: "_blank", rel: "noopener noreferrer" },
              ...parts(token.tokens),
            )
          : token.text;
      case "image":
      case "escape":
        return token.text;
      case "text":
        return token.tokens ? element("span", {}, ...parts(token.tokens)) : token.text;
      case "space":
      case "def":
        return "";
      default:
        return token.raw;
    }
  });
}

export function renderSkillMarkdown(text: string): HTMLElement {
  try {
    return element("div", {}, ...parts(lexer(text)));
  } catch {
    return element("pre", {}, text);
  }
}
