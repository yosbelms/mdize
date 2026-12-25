import { load } from "cheerio";
import type { Element } from "domhandler";
import type JSZip from "jszip";

const symbols: Record<string, string> = {
  "×": "times", "÷": "div", "±": "pm", "∓": "mp", "·": "cdot", "⋅": "cdot",
  "≤": "le", "≥": "ge", "≠": "ne", "≈": "approx", "∞": "infty", "→": "to",
  "∈": "in", "∉": "notin", "∂": "partial", "∇": "nabla", "∘": "circ",
  "∑": "sum", "∏": "prod", "∫": "int", "∬": "iint", "∭": "iiint", "∮": "oint",
  "∪": "cup", "∩": "cap", "⋃": "bigcup", "⋂": "bigcap", "…": "ldots",
  "Γ": "Gamma", "Δ": "Delta", "Θ": "Theta", "Λ": "Lambda", "Ξ": "Xi",
  "Π": "Pi", "Σ": "Sigma", "Φ": "Phi", "Ψ": "Psi", "Ω": "Omega",
};
const greek = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi o pi rho varsigma sigma tau upsilon phi chi psi omega".split(" ");
[..."αβγδεζηθικλμνξοπρςστυφχψω"].forEach((char, i) => { symbols[char] = greek[i]; });

function mathText(text: string): string {
  return [...text.normalize("NFKC").replace(/\u2061/g, "").replace(/−/g, "-")]
    .map((char) => {
      if (char === "ο") return "o";
      if (symbols[char]) return "\\" + symbols[char] + " ";
      if (char === "\\") return "\\backslash ";
      return /[{}%$#&_]/.test(char) ? "\\" + char : char;
    }).join("").replace(/\b(sin|cos|tan|cot|log|ln|exp|lim|max|min)\b/g, "\\$1 ");
}

const elements = (node: Element) => node.children.filter((n): n is Element => n.type === "tag");
const tag = (node: Element) => node.name.split(":").pop()!;
const child = (node: Element, name: string) => elements(node).find((n) => tag(n) === name);

function latex(node: Element): string {
  const kind = tag(node);
  if (kind.endsWith("Pr")) return "";
  const children = elements(node);
  const part = (name: string) => {
    const n = child(node, name);
    return n ? latex(n).trim() : "";
  };
  const prop = (name: string, fallback: string) => {
    const props = child(node, kind + "Pr");
    const attrs = props && child(props, name)?.attribs;
    return attrs?.["m:val"] ?? attrs?.val ?? fallback;
  };
  const join = (name: string, separator: string) =>
    children.filter((n) => tag(n) === name).map((n) => latex(n).trim()).join(separator);

  switch (kind) {
    case "t":
      return mathText(node.children.map((n) => n.type === "text" ? n.data : "").join(""));
    case "f": return "\\frac{" + part("num") + "}{" + part("den") + "}";
    case "sSup": return part("e") + "^{" + part("sup") + "}";
    case "sSub": return part("e") + "_{" + part("sub") + "}";
    case "sSubSup": return part("e") + "_{" + part("sub") + "}^{" + part("sup") + "}";
    case "sPre": return "{}_{" + part("sub") + "}^{" + part("sup") + "}" + part("e");
    case "rad": {
      const degree = part("deg");
      return "\\sqrt" + (degree ? "[" + degree + "]" : "") + "{" + part("e") + "}";
    }
    case "nary": {
      const op = mathText(prop("chr", "∫")).trim();
      const sub = part("sub"), sup = part("sup");
      return op + (sub ? "_{" + sub + "}" : "") + (sup ? "^{" + sup + "}" : "") + " " + part("e");
    }
    case "d": {
      const delimiter = (s: string) => s === "⟨" ? "\\langle " : s === "⟩" ? "\\rangle " : mathText(s) || ".";
      return "\\left" + delimiter(prop("begChr", "(")) + join("e", prop("sepChr", "|"))
        + "\\right" + delimiter(prop("endChr", ")"));
    }
    case "m": return "\\begin{matrix}" + join("mr", " \\\\ ") + "\\end{matrix}";
    case "mr": return join("e", " & ");
    case "eqArr": return "\\begin{aligned}" + join("e", " \\\\ ") + "\\end{aligned}";
    case "func": return part("fName") + " " + part("e");
    case "limLow": case "limUpp": return part("e") + (kind === "limLow" ? "_{" : "^{") + part("lim") + "}";
    case "bar": return (prop("pos", "top") === "bot" ? "\\underline{" : "\\overline{") + part("e") + "}";
    case "acc": {
      const accents: Record<string, string> = { "⃗": "vec", "̂": "hat", "̇": "dot", "̈": "ddot", "̃": "tilde", "̅": "bar" };
      return "\\" + (accents[prop("chr", "̂")] ?? "hat") + "{" + part("e") + "}";
    }
    default: return children.map(latex).join("");
  }
}

// Protect math from both Mammoth's unsupported-element handling and
// Turndown's Markdown escaping. Only resave XML parts containing equations.
export async function replaceMath(zip: JSZip, placeholder: (value: string) => string) {
  for (const file of zip.file(/^word\/(?:document|footnotes|endnotes)\.xml$/i)) {
    const xml = await file.async("string");
    if (!xml.includes(":oMath")) continue;
    const $ = load(xml, { xml: true });
    $("m\\:oMathPara, m\\:oMath").each((_, node) => {
      const block = tag(node) === "oMathPara";
      if (!block && $(node).parents("m\\:oMathPara").length) return;
      const text = latex(node).trim().replace(/ +(?=[^a-zA-Z ])/g, "");
      const delimiter = block ? "$$" : "$";
      const token = placeholder(delimiter + text + delimiter);
      const run = "<w:r><w:t>" + token + "</w:t></w:r>";
      $(node).replaceWith($(node).parents("w\\:p").length ? run : "<w:p>" + run + "</w:p>");
    });
    zip.file(file.name, $.xml());
  }
}
