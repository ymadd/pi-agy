/**
 * Policy helpers for REPL tool calls (`python` / `js` from extensions/rlm): the code can do anything a
 * shell command can (files, processes, network), so guard.ts and jev-permission-gate.ts look at it too.
 *
 * - stringLiterals(): the quoted strings in a cell (shell commands passed to bash(), paths, URLs).
 * - sideEffectApis(): which APIs with side effects the cell names. A cell that names none (pure
 *   computation over variables, llm()/session.* calls, reading via the REPL's own variables) is routine.
 *
 * Heuristics, deliberately conservative: anything that might write, delete, spawn or reach the network
 * goes on to the normal tiers (bash-policy rules on its string literals, then Jev on the whole cell).
 * Reading files with open()/fs.readFileSync counts as routine, like the built-in read tool; secret
 * paths are blocked separately by guard.ts. Pi tools the cell calls through `tools.<name>(...)` (rlm
 * feature `tools`) are not side-effect APIs of the cell: each call runs through ctx.executeTool(), so
 * the tool_call gates judge it like a call of the model.
 */

export const REPL_TOOLS = new Set(["python", "js"]);

const SECRET_PATHS = [
  /(^|\/)\.env(\.(?!example$|sample$|template$)[^/]*)?$/,
  /\.(pem|key)$/,
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)\.pi\/agent\/auth\.json/,
];

export const isSecretPath = (path: string) => SECRET_PATHS.some((p) => p.test(path));

/** Secret paths named in the string literals of a REPL cell (whole literal or any whitespace-separated word). */
export const secretPathsInCode = (code: string): string[] => {
  const found = new Set<string>();
  for (const literal of stringLiterals(code)) {
    for (const word of [literal.trim(), ...literal.split(/[\s;|&<>()=,'"]+/)]) {
      if (word && isSecretPath(word)) found.add(word);
    }
  }
  return [...found];
};

/** Contents of '…', "…", `…` and Python triple-quoted strings (escapes kept as written). */
export function stringLiterals(code: string): string[] {
  const out: string[] = [];
  const re = /("""|'''|"|'|`)((?:\\[\s\S]|(?!\1)[\s\S])*?)\1/g;
  for (const m of code.matchAll(re)) {
    if (m[1].length === 1 && m[2].includes("\n") && m[1] !== "`") continue; // not a real single-line string
    out.push(m[2]);
  }
  return out;
}

const PY_SIDE_EFFECTS: [RegExp, string][] = [
  [/(?<!(?<![\w.])(?:a?tools|pi_tools|piTools)\.)\bbash\s*\(/, "bash()"], // not tools.bash(): nested tool calls pass the tool_call gates themselves
  [/(?<![\w.])bg\s*\(/, "bg() background command"],
  [/\bsubprocess\b|\bos\.(system|popen|exec\w*|spawn\w*|fork)\b|\bpty\b/, "process spawn"],
  [/\bos\.(remove|unlink|rmdir|removedirs|rename|renames|replace|chmod|chown|kill|killpg|truncate|symlink|link|makedirs|mkdir|utime|setuid|setgid)\b/, "os file/process change"],
  [/\bshutil\.\w+/, "shutil"],
  [/\bopen\s*\([^)]*,\s*(mode\s*=\s*)?['"][rbt]*[wax+][^'"]*['"]/, "open() for writing"],
  [/\.(write_text|write_bytes|unlink|rmdir|rename|replace|touch|mkdir|chmod|symlink_to|hardlink_to)\s*\(/, "pathlib change"],
  [/\b(requests|urllib|http\.client|httpx|aiohttp|socket|smtplib|ftplib|paramiko|boto3|ssl)\b/, "network"],
  [/\b(ctypes|__import__|importlib)\b|(?<![.\w])(exec|eval|compile)\s*\(/, "dynamic code"],
  [/\b(sqlite3|psycopg\w*|pymysql|sqlalchemy)\b/, "database"],
  [/\bsignal\.\w+|\bsys\.exit\b/, "signals/exit"],
  [/\bpip\b|\bensurepip\b/, "package install"],
];

const JS_SIDE_EFFECTS: [RegExp, string][] = [
  [/(?<!(?<![\w.])(?:a?tools|pi_tools|piTools)\.)\bbash\s*\(/, "bash()"], // not tools.bash(): nested tool calls pass the tool_call gates themselves
  [/(?<![\w.])bg\s*\(/, "bg() background command"],
  [/child_process|\bexec(Sync|File\w*)?\s*\(|\bspawn(Sync)?\s*\(|\bfork\s*\(|Bun\.spawn|Deno\.(run|Command)/, "process spawn"],
  [/\b(writeFile|appendFile|rm|rmdir|unlink|rename|copyFile|cp|mkdir|chmod|chown|symlink|link|truncate|utimes|createWriteStream|open)(Sync)?\s*\(/, "fs change"],
  [/\bfetch\s*\(|\bhttps?\b\s*\.|require\s*\(\s*['"](node:)?(http|https|net|tls|dgram|dns)['"]|WebSocket|XMLHttpRequest/, "network"],
  [/\b(require|import)\s*\(|\beval\s*\(|\bnew\s+Function\b|\bvm\./, "dynamic code"],
  [/\bprocess\.(kill|exit|chdir|abort|setuid|setgid)\b/, "process control"],
  [/\b(npm|pnpm|yarn|bun)\s+(i|install|add)\b/, "package install"],
];

/** Labels of the side-effect APIs the cell names (empty = pure computation / reads). */
export function sideEffectApis(code: string, lang: "python" | "js"): string[] {
  const table = lang === "js" ? JS_SIDE_EFFECTS : PY_SIDE_EFFECTS;
  const found = table.filter(([re]) => re.test(code)).map(([, label]) => label);
  // `tools.bash(...)` is exempt above only while `tools` is the REPL's tools object. The REPL is
  // persistent, so a cell that rebinds or patches it is judged itself, whatever else it does.
  if (REBINDS_TOOLS.test(code)) found.push("rebinds tools");
  if (/\b_rlm_kernel\b/.test(code)) found.push("kernel internals");
  return [...new Set(found)];
}

const TOOLS_NAME = String.raw`(?:a?tools|pi_tools|piTools)`;
/** Code that binds one of the names of the REPL's tools object to something else, or patches the object or the globals. */
const REBINDS_TOOLS = new RegExp(
  [
    String.raw`\b${TOOLS_NAME}\s*(=(?!=)|:=)`, // tools = …, tools := …
    String.raw`\b${TOOLS_NAME}\s*(\.\s*\w+|\[[^\]]*\])\s*=(?!=)`, // tools.bash = …, tools["x"] = …
    String.raw`\bas\s+${TOOLS_NAME}\b`, // import … as tools
    String.raw`\b(const|let|var|function|class|def|del)\s+${TOOLS_NAME}\b`,
    String.raw`\bfor\s+${TOOLS_NAME}\s+(in|of)\b`,
    String.raw`\b(setattr|delattr)\s*\(`,
    String.raw`__setattr__|__delattr__|__dict__|__class__`,
    String.raw`\bglobals\s*\(\s*\)|\bglobalThis\s*(\[|\.\s*${TOOLS_NAME}\b)`,
    String.raw`\b(Object|Reflect)\.(defineProperty|defineProperties|setPrototypeOf|assign|deleteProperty|set)\s*\(`,
  ].join("|"),
);
