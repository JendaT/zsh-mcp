/**
 * Small quote-aware shell splitter, just good enough for the denylist.
 *
 * It answers "which commands would this line start, with which arguments?"
 * without running or expanding anything. Regexes over raw text could not:
 * they lost track of newlines, later arguments and quoting.
 *
 * Not a full zsh grammar. When in doubt it splits too much, not too little.
 */

export interface Command {
  /** Words after quote removal. `$VAR`, `~` and globs are kept as written. */
  argv: string[];
  /** Targets of `>`, `>>`, `&>` and friends. */
  writesTo: string[];
  /** Bodies of `$(...)`, backticks, `<(...)` and `>(...)` found in the words. */
  substitutions: string[];
  /** Text fed to stdin by a heredoc or here-string. */
  stdin: string[];
}

/** Commands joined by `|`. */
export type Pipeline = Command[];

const newCommand = (): Command => ({ argv: [], writesTo: [], substitutions: [], stdin: [] });

/** A heredoc operator and its delimiter, sticky so it matches at one position. */
const HEREDOC = /<<(-?)[ \t]*(['"\\]?)([\w.-]+)['"]?/y;

/** Skip heredoc bodies starting at i. Returns the index after the last one. */
function skipHeredocs(src: string, i: number, ends: string[]): number {
  for (const end of ends) {
    while (i < src.length) {
      const eol = src.indexOf("\n", i);
      const line = src.slice(i, eol < 0 ? src.length : eol);
      i = eol < 0 ? src.length : eol + 1;
      if (line.replace(/^\t+/, "") === end) break;
    }
  }
  return i;
}

/**
 * Index just past the `)` matching the `(` at `open`, honouring quotes and
 * heredocs: `"$(cat <<'EOF' ... EOF)"` often holds text with a stray apostrophe.
 */
function matchParen(src: string, open: number): number {
  let depth = 0;
  let heredocs: string[] = [];
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "\n" && heredocs.length) {
      i = skipHeredocs(src, i + 1, heredocs) - 1;
      heredocs = [];
      continue;
    }
    if (c === "<" && src[i + 1] === "<") {
      HEREDOC.lastIndex = i;
      const m = src[i + 2] === "<" ? null : HEREDOC.exec(src);
      if (m) heredocs.push(m[3]);
      i += m ? m[0].length - 1 : 2;
      continue;
    }
    if (c === "\\") i++;
    else if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) return src.length;
      i = end;
    } else if (c === '"') {
      for (i++; i < src.length && src[i] !== '"'; i++) {
        if (src[i] === "\\") i++;
        else if (src[i] === "$" && src[i + 1] === "(") i = matchParen(src, i + 1) - 1;
      }
    } else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i + 1;
  }
  return src.length;
}

export function parseShell(src: string): Pipeline[] {
  const pipelines: Pipeline[] = [];
  let pipeline: Pipeline = [];
  let cmd = newCommand();
  let word: string | null = null;
  let next: "arg" | "write" | "read" | "herestring" | "heredoc" | "heredoc-tabs" = "arg";
  const heredocs: { cmd: Command; end: string; stripTabs: boolean }[] = [];

  const endWord = () => {
    if (word === null) return;
    if (next === "write") cmd.writesTo.push(word);
    else if (next === "herestring") cmd.stdin.push(word);
    else if (next === "heredoc" || next === "heredoc-tabs") {
      heredocs.push({ cmd, end: word, stripTabs: next === "heredoc-tabs" });
    } else if (next === "arg") cmd.argv.push(word);
    next = "arg";
    word = null;
  };
  const endCommand = () => {
    endWord();
    next = "arg";
    if (cmd.argv.length || cmd.writesTo.length || cmd.substitutions.length) pipeline.push(cmd);
    cmd = newCommand();
  };
  const endPipeline = () => {
    endCommand();
    if (pipeline.length) pipelines.push(pipeline);
    pipeline = [];
  };
  /** Consume `$(..)`, `<(..)` or a backtick body starting at i; returns the index after it. */
  const substitution = (i: number): number => {
    let end: number;
    if (src[i] === "`") {
      end = i + 1;
      while (end < src.length && src[end] !== "`") end += src[end] === "\\" ? 2 : 1;
      end = Math.min(end + 1, src.length);
      cmd.substitutions.push(src.slice(i + 1, end - 1));
    } else {
      end = matchParen(src, i + 1);
      cmd.substitutions.push(src.slice(i + 2, end - 1));
    }
    word = (word ?? "") + src.slice(i, end);
    return end;
  };

  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];

    if (c === "\\") {
      if (n !== "\n") word = (word ?? "") + (n ?? "");
      i += 2;
    } else if (c === "'") {
      const end = src.indexOf("'", i + 1);
      word = (word ?? "") + src.slice(i + 1, end < 0 ? src.length : end);
      i = end < 0 ? src.length : end + 1;
    } else if (c === '"') {
      word ??= "";
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\" && '"\\$`\n'.includes(src[i + 1] ?? "")) {
          if (src[i + 1] !== "\n") word += src[i + 1];
          i += 2;
        } else if ((src[i] === "$" && src[i + 1] === "(") || src[i] === "`") {
          i = substitution(i);
        } else word += src[i++];
      }
      i++;
    } else if ((c === "$" && n === "(") || c === "`") {
      i = substitution(i);
    } else if ((c === "<" || c === ">") && n === "(") {
      endWord();
      i = substitution(i);
    } else if (c === "$" && n === "{") {
      const end = src.indexOf("}", i);
      const stop = end < 0 ? src.length : end + 1;
      word = (word ?? "") + src.slice(i, stop);
      i = stop;
    } else if (c === "#" && word === null) {
      // A comment, but only if zsh has INTERACTIVE_COMMENTS set; otherwise
      // anything after a `;` in it really runs. So split it, but on its own, so
      // that an apostrophe in it can't open a quote that swallows later lines.
      const eol = src.indexOf("\n", i);
      const end = eol < 0 ? src.length : eol;
      pipelines.push(...parseShell(`_${src.slice(i, end)}`));
      i = end;
    } else if (c === "<" || c === ">" || (c === "&" && n === ">")) {
      if (word !== null && /^\d+$/.test(word)) word = null; // `2>`: a file descriptor
      endWord();
      if (c === "<" && src.startsWith("<<<", i)) {
        next = "herestring";
        i += 3;
      } else if (c === "<" && n === "<") {
        const tabs = src[i + 2] === "-";
        next = tabs ? "heredoc-tabs" : "heredoc";
        i += tabs ? 3 : 2;
      } else {
        next = c === "<" ? "read" : "write";
        i += c === "&" ? 2 : 1;
        while (i < src.length && (">&|!".includes(src[i]))) i++;
      }
    } else if (c === "\n") {
      endPipeline();
      i++;
      for (const doc of heredocs.splice(0)) {
        const body: string[] = [];
        while (i < src.length) {
          const eol = src.indexOf("\n", i);
          const raw = src.slice(i, eol < 0 ? src.length : eol);
          i = eol < 0 ? src.length : eol + 1;
          const line = doc.stripTabs ? raw.replace(/^\t+/, "") : raw;
          if (line === doc.end) break;
          body.push(line);
        }
        doc.cmd.stdin.push(body.join("\n"));
      }
    } else if (c === "|" && n !== "|") {
      endCommand();
      i += n === "&" ? 2 : 1;
    } else if (c === ";" || c === "&" || c === "|" || c === "(" || c === ")") {
      endPipeline();
      i++;
      if (c === "&" && (n === "!" || n === "|")) i++; // zsh `&!` / `&|`
    } else if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i++;
    } else {
      word = (word ?? "") + c;
      i++;
    }
  }
  endPipeline();
  return pipelines;
}
