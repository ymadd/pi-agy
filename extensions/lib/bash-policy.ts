/**
 * bash-policy: deterministic first pass for jev-permission-gate.ts.
 *
 * Every bash command lands in one of three tiers:
 *   ask   — always ask the user (deploys, push to main/master or forced, installs, destructive git, rm -r outside the
 *           workspace, privilege escalation, system config, secrets, writes to external services, remote shells,
 *           destructive SQL).
 *   allow — run without asking (reads, build/test/lint, local git, file changes inside the workspace or /tmp,
 *           network reads, `gh pr create`).
 *   judge — anything else; jev-permission-gate.ts asks Jev whether it is irreversible or affects things outside.
 *
 * The command is tokenized (quotes, heredocs, redirections, && || ; | & and newlines) and every simple command is
 * judged on its own; the strictest tier wins. Wrappers (env, timeout, npx, uv run, bash -c, …) are unwrapped.
 * Command substitution ($( ), backticks, <( ), >( )) can never be "allow": at best it goes to Jev.
 * No pi imports, so it can be tested on its own.
 */
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

export type Tier = "allow" | "judge" | "ask";
export interface Assessment { tier: Tier; reasons: string[] }
export interface PolicyOptions {
  /** Workspace root (pi's cwd). Writes inside it or the temp dirs count as local. */
  cwd: string;
  /** Current branch of the repository at `dir`; undefined when unknown. Overridable for tests. */
  branchOf?: (dir: string) => string | undefined;
}

const PROTECTED_BRANCHES = new Set(["main", "master"]);
const RANK: Record<Tier, number> = { allow: 0, judge: 1, ask: 2 };

type V = { tier: Tier; reason?: string };
const ALLOW: V = { tier: "allow" };
const judge = (reason?: string): V => ({ tier: "judge", reason });
const ask = (reason: string): V => ({ tier: "ask", reason });

function defaultBranchOf(dir: string): string | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir, timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
    const branch = out.toString().trim();
    return branch && branch !== "HEAD" ? branch : undefined;
  } catch {
    return undefined;
  }
}

// ---- tokenizer --------------------------------------------------------------------------------------------

interface Redir { op: string; target: string }
interface Simple { words: string[]; redirs: Redir[] }
interface Parsed { commands: Simple[]; complex: boolean; heredocBodies: string[] }

/** Split a command line into simple commands. Good enough for policy purposes; anything odd sets `complex`. */
export function parse(input: string): Parsed {
  const s = input.replace(/\\\r?\n/g, " ");
  const commands: Simple[] = [];
  let complex = false;
  let words: string[] = [];
  let redirs: Redir[] = [];
  let word = "";
  let inWord = false;
  let pendingRedir: string | undefined;
  const heredocs: string[] = [];
  const heredocBodies: string[] = [];

  const endWord = () => {
    if (!inWord) return;
    if (pendingRedir !== undefined) {
      if (pendingRedir === "<<" || pendingRedir === "<<-") heredocs.push(word);
      else redirs.push({ op: pendingRedir, target: word });
      pendingRedir = undefined;
    } else words.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length || redirs.length) commands.push({ words, redirs });
    words = [];
    redirs = [];
  };

  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      const end = j < 0 ? s.length : j;
      word += s.slice(i + 1, end);
      inWord = true;
      i = end + 1;
      continue;
    }
    if (c === '"') {
      i++;
      inWord = true;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === "\\" && i + 1 < s.length) { word += s[i + 1]; i += 2; continue; }
        if (s[i] === "`" || (s[i] === "$" && s[i + 1] === "(")) complex = true;
        word += s[i++];
      }
      i++;
      continue;
    }
    if (c === "\\" && i + 1 < s.length) { word += s[i + 1]; inWord = true; i += 2; continue; }
    if (c === "`" || (c === "$" && s[i + 1] === "(") || ((c === "<" || c === ">") && s[i + 1] === "(")) {
      complex = true;
      word += c;
      inWord = true;
      i++;
      continue;
    }
    if (c === "#" && !inWord) {
      while (i < s.length && s[i] !== "\n") i++;
      continue;
    }
    if (c === "\n") {
      endCommand();
      i++;
      // Skip heredoc bodies that started on the line just ended.
      while (heredocs.length) {
        const delim = heredocs.shift()!;
        const bodyStart = i;
        let bodyEnd = s.length;
        while (i < s.length) {
          const nl = s.indexOf("\n", i);
          const line = s.slice(i, nl < 0 ? s.length : nl);
          i = nl < 0 ? s.length : nl + 1;
          if (line.trim() === delim) { bodyEnd = i - line.length - 1; break; }
        }
        heredocBodies.push(s.slice(bodyStart, Math.max(bodyStart, bodyEnd)));
      }
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") { endWord(); i++; continue; }
    if (c === "&" && s[i + 1] === "&") { endCommand(); i += 2; continue; }
    if (c === "|" && s[i + 1] === "|") { endCommand(); i += 2; continue; }
    if (c === ";" || c === "|" || (c === "&" && s[i + 1] !== ">")) { endCommand(); i++; continue; }
    if (c === "(" || c === ")" || c === "{" && !inWord && /\s/.test(s[i + 1] ?? " ") || c === "}" && !inWord) {
      // Subshells and groups: treat their contents as more commands.
      endCommand();
      i++;
      continue;
    }
    // Redirections: [n]> [n]>> [n]< &> >& << <<- <<<
    const redir = /^(\d*)(&>>?|>>?&?|<<<|<<-?|<&?)/.exec(s.slice(i));
    if (redir) {
      if (inWord && /^\d+$/.test(word)) { word = ""; inWord = false; }
      else endWord();
      const op = redir[2];
      i += redir[0].length;
      if (op.endsWith("&") && /^[\d-]/.test(s[i] ?? "")) {
        // >&1, 2>&-, <&0
        let n = "";
        while (i < s.length && /[\d-]/.test(s[i])) n += s[i++];
        redirs.push({ op, target: `&${n}` });
        continue;
      }
      while (s[i] === " " || s[i] === "\t") i++;
      pendingRedir = op === "<<<" ? "<<<" : op.replace(/&$/, "");
      continue;
    }
    word += c;
    inWord = true;
    i++;
  }
  endCommand();
  return { commands, complex, heredocBodies };
}

// ---- paths ------------------------------------------------------------------------------------------------

type Place = "local" | "outside" | "sensitive";

const HOME = os.homedir();
const TEMP_DIRS = [...new Set(["/tmp", "/var/tmp", os.tmpdir()])];
const SENSITIVE = [
  /^\/(etc|usr|bin|sbin|lib|lib64|boot|sys|proc|System|Library|opt\/homebrew\/bin)(\/|$)/,
  new RegExp(`^${escapeRe(HOME)}/\\.(ssh|gnupg|aws|kube|docker|config/gh)(/|$)`),
  new RegExp(`^${escapeRe(HOME)}/\\.(bashrc|bash_profile|profile|zshrc|zprofile|zshenv|bash_login|netrc|npmrc|gitconfig)$`),
  new RegExp(`^${escapeRe(HOME)}/\\.pi/agent/(auth\\.json|settings\\.json|extensions)(/|$)`),
];

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function within(p: string, dir: string) {
  return p === dir || p.startsWith(dir.endsWith("/") ? dir : dir + "/");
}

function resolvePath(raw: string, cwd: string): string | undefined {
  if (/\$|`/.test(raw)) return undefined; // variables: unknown target
  const expanded = raw === "~" ? HOME : raw.startsWith("~/") ? HOME + raw.slice(1) : raw;
  if (expanded.startsWith("~")) return undefined; // ~otheruser
  return path.resolve(cwd, expanded);
}

function place(raw: string, cwd: string, root: string): Place {
  const p = resolvePath(raw, cwd);
  if (!p) return "outside";
  if (p === HOME || p === "/") return "sensitive";
  if (SENSITIVE.some((re) => re.test(p))) return "sensitive";
  if (within(p, root) || TEMP_DIRS.some((t) => within(p, t))) return "local";
  return "outside";
}

// ---- helpers ----------------------------------------------------------------------------------------------

const isFlag = (w: string) => w.startsWith("-") && w !== "-";
const positional = (args: string[]) => args.filter((a) => !isFlag(a));
const hasFlag = (args: string[], ...names: string[]) => args.some((a) => names.some((n) => a === n || a.startsWith(n + "=")));
const RISKY_TARGET = /deploy|publish|release|upload|\bprod\b|production|ship/i;

function worst(vs: V[]): V {
  let best: V = ALLOW;
  for (const v of vs) if (RANK[v.tier] > RANK[best.tier]) best = v;
  return best;
}

interface Env { cwd: string; root: string; branchOf: (dir: string) => string | undefined; depth: number }

/** Writes to paths: local → allow, sensitive → ask, outside/unknown → judge. */
function writesTo(paths: string[], env: Env, what: string): V {
  const places = paths.map((p) => place(p, env.cwd, env.root));
  if (places.includes("sensitive")) return ask(`${what} modifies system/secret locations`);
  if (places.includes("outside")) return judge(`${what} modifies files outside the working directory`);
  return ALLOW;
}

// ---- command rules ----------------------------------------------------------------------------------------

const READ_ONLY = new Set([
  "ls", "ll", "la", "pwd", "cat", "bat", "head", "tail", "less", "more", "wc", "rg", "grep", "egrep", "fgrep", "ag", "ack",
  "fd", "tree", "file", "stat", "du", "df", "which", "whereis", "type", "echo", "printf", "date", "cal", "whoami", "id",
  "hostname", "uname", "uptime", "sort", "uniq", "cut", "tr", "diff", "cmp", "comm", "jq", "yq", "column", "nl", "od",
  "xxd", "hexdump", "strings", "basename", "dirname", "realpath", "readlink", "true", "false", "test", "[", "sleep",
  "seq", "ps", "pgrep", "lsof", "man", "help", "tldr", "sha256sum", "sha1sum", "md5sum", "shasum", "md5", "base64",
  "awk", "gawk", "mawk", "paste", "fold", "fmt", "rev", "tac", "expr", "bc", "free", "vmstat", "nproc", "locale",
  "tput", "clear", "history", "alias", "export", "unset", "set", "shopt", "source", ".", "wait", "jobs", "read",
  "column", "delta", "difft", "tokei", "cloc", "scc", "exa", "eza", "zoxide", "ldd", "nm", "objdump", "otool",
  "pdftotext", "identify", "ffprobe", "mediainfo", "dig", "nslookup", "host", "ping", "traceroute", "nc", "netstat",
  "ss", "open", "xdg-open", "code", "cursor", "pbpaste", "pbcopy", "xclip", "wl-copy", "tmux", "screen",
]);

const DEV_TOOLS = new Set([
  "pytest", "vitest", "jest", "mocha", "ava", "tap", "playwright", "cypress", "tsc", "tsx", "ts-node", "eslint",
  "prettier", "biome", "oxlint", "ruff", "mypy", "pyright", "basedpyright", "black", "isort", "flake8", "pylint",
  "rustfmt", "rustc", "gofmt", "goimports", "golangci-lint", "shellcheck", "shfmt", "stylua", "clang-format",
  "clang", "gcc", "g++", "cc", "cmake", "ninja", "meson", "javac", "java", "kotlinc", "swift", "swiftc", "xcodebuild",
  "dotnet", "mvn", "gradle", "./gradlew", "gradlew", "vite", "next", "astro", "nuxt", "webpack", "rollup", "esbuild",
  "turbo", "nx", "storybook", "tailwindcss", "postcss", "sass", "lessc", "svelte-check", "vue-tsc", "knip", "depcheck",
  "hyperfine", "ffmpeg", "convert", "magick", "pandoc", "sqlite-utils", "datasette", "hugo", "zola", "mdbook",
  "typst", "latexmk", "pdflatex", "xelatex", "dprint", "taplo", "markdownlint", "lychee", "deno", "pi",
]);

const FILE_WRITERS = new Set(["mkdir", "touch", "cp", "mv", "ln", "rmdir", "truncate", "tee", "install", "unzip", "zip", "gzip", "gunzip", "bzip2", "xz", "tar", "patch", "chmod", "rsync"]);

const SYSTEM = new Set([
  "systemctl", "launchctl", "service", "crontab", "shutdown", "reboot", "halt", "poweroff", "fdisk", "parted",
  "diskutil", "dd", "mount", "umount", "iptables", "nft", "ufw", "useradd", "userdel", "usermod", "groupadd",
  "passwd", "chsh", "visudo", "scutil", "pmset", "nvram", "csrutil", "sysctl", "modprobe", "insmod", "rmmod",
]);

const PACKAGE_MANAGERS_INSTALL: Record<string, Set<string>> = {
  brew: new Set(["install", "reinstall", "upgrade", "uninstall", "remove", "rm", "tap", "untap", "link", "unlink", "update", "cleanup", "bundle", "services"]),
  apt: new Set(["install", "remove", "purge", "upgrade", "update", "full-upgrade", "dist-upgrade", "autoremove"]),
  "apt-get": new Set(["install", "remove", "purge", "upgrade", "update", "dist-upgrade", "autoremove"]),
  dnf: new Set(["install", "remove", "upgrade", "update", "erase"]),
  yum: new Set(["install", "remove", "upgrade", "update", "erase"]),
  pacman: new Set(["-S", "-Syu", "-R", "-U", "-Rns", "-Sy"]),
  snap: new Set(["install", "remove", "refresh"]),
  gem: new Set(["install", "uninstall", "update", "push", "yank"]),
  pipx: new Set(["install", "uninstall", "upgrade", "inject", "reinstall", "upgrade-all", "ensurepath"]),
  mise: new Set(["install", "use", "upgrade", "uninstall", "self-update", "plugins"]),
  asdf: new Set(["install", "uninstall", "plugin", "global", "local", "set"]),
  rustup: new Set(["install", "update", "toolchain", "component", "target", "default", "self", "uninstall"]),
  conda: new Set(["install", "remove", "update", "create", "uninstall"]),
  mamba: new Set(["install", "remove", "update", "create", "uninstall"]),
  nix: new Set(["profile", "-i", "install"]),
  "nix-env": new Set(["-i", "--install", "-e", "--uninstall", "-u", "--upgrade"]),
  composer: new Set(["install", "require", "update", "remove", "global"]),
  bundle: new Set(["install", "update", "add", "remove"]),
};

/** Commands whose subcommands decide everything; anything not listed goes to Jev. */
interface CliRule { read: RegExp; ask?: RegExp; what: string }
const CLOUD: Record<string, CliRule> = {
  aws: { read: /^(describe|list|get|ls|help|--version|sts\s+get-caller-identity|configure\s+list)/, what: "AWS operation" },
  gcloud: { read: /\b(list|describe|get|info|help|--version|config\s+(list|get)|auth\s+list)\b/, what: "GCP operation" },
  az: { read: /\b(list|show|get|--version|help|account\s+show)\b/, what: "Azure operation" },
  doctl: { read: /\b(list|get|--version)\b/, what: "DigitalOcean operation" },
  kubectl: { read: /^(get|describe|logs|top|explain|version|api-resources|api-versions|cluster-info|config\s+(view|get-contexts|current-context)|auth\s+can-i|diff)\b/, what: "Kubernetes change" },
  helm: { read: /^(list|ls|status|get|template|show|lint|search|history|version|env|dependency\s+(list|build))\b/, what: "Helm release change" },
  terraform: { read: /^(plan|validate|fmt|show|init|output|version|providers|graph|console|state\s+(list|show)|workspace\s+(list|show|select))\b/, ask: /^(apply|destroy|import|taint|untaint|state|workspace\s+delete|force-unlock)\b/, what: "Terraform change" },
  tofu: { read: /^(plan|validate|fmt|show|init|output|version|providers|graph|console|state\s+(list|show))\b/, ask: /^(apply|destroy|import|taint|untaint|state)\b/, what: "OpenTofu change" },
  pulumi: { read: /^(preview|stack\s+(ls|output|select)|whoami|version|about|config(\s+get)?$|logs)\b/, ask: /^(up|update|destroy|refresh|import|cancel|state)\b/, what: "Pulumi change" },
  vercel: { read: /^(whoami|ls|list|logs|inspect|dev|build|env\s+(ls|pull)|pull|link|domains\s+ls|projects\s+ls|login|help|--version|-v)\b/, what: "Vercel deploy/change" },
  netlify: { read: /^(status|whoami|dev|build|serve|logs|sites:list|env:list|link|login|help|--version)\b/, what: "Netlify deploy/change" },
  wrangler: { read: /^(dev|whoami|tail|types|login|--version|-v|help|deployments\s+list|kv\s+(key\s+)?(list|get)|d1\s+(list|info)|r2\s+bucket\s+list)\b/, what: "Cloudflare deploy/change" },
  fly: { read: /^(status|logs|info|list|ls|apps\s+list|version|auth\s+whoami|dashboard|doctor|config\s+(show|validate))\b/, what: "Fly.io deploy/change" },
  flyctl: { read: /^(status|logs|info|list|ls|apps\s+list|version|auth\s+whoami|doctor|config\s+(show|validate))\b/, what: "Fly.io deploy/change" },
  firebase: { read: /^(emulators:start|emulators:exec|serve|projects:list|apps:list|login|use|help|--version|hosting:channel:list|functions:log)\b/, what: "Firebase deploy/change" },
  railway: { read: /^(status|logs|whoami|list|link|run|shell|variables$|help|--version)\b/, what: "Railway deploy/change" },
  heroku: { read: /^(apps$|apps:info|logs|ps$|config$|config:get|releases$|whoami|help|--version|local)\b/, what: "Heroku deploy/change" },
  serverless: { read: /^(info|logs|print|invoke\s+local|package|offline|--version)\b/, what: "Serverless deploy" },
  sls: { read: /^(info|logs|print|invoke\s+local|package|offline|--version)\b/, what: "Serverless deploy" },
  cdk: { read: /^(synth|diff|ls|list|doctor|docs|--version|init)\b/, what: "AWS CDK deploy" },
  sam: { read: /^(build|validate|local|logs|list|--version|init)\b/, what: "AWS SAM deploy" },
  eas: { read: /^(whoami|build:list|build:view|project:info|config|diagnostics|--version)\b/, what: "EAS build/publish" },
  supabase: { read: /^(start|stop|status|init|link|gen|db\s+(diff|lint|dump)|migration\s+(list|new)|functions\s+serve|--version|projects\s+list|login)\b/, what: "Supabase change" },
};

function rmRule(args: string[], env: Env): V {
  const recursive = args.some((a) => a === "--recursive" || /^-[a-zA-Z]*[rR]/.test(a));
  const targets = positional(args);
  if (targets.length === 0) return ALLOW;
  if (recursive) {
    if (targets.every((t) => { const p = resolvePath(t, env.cwd); return p && TEMP_DIRS.some((d) => p !== d && within(p, d)); })) return ALLOW;
    for (const t of targets) {
      const p = resolvePath(t, env.cwd);
      if (!p || /^\*|^\.\.?\/?$/.test(t) || p === env.root || within(env.root, p)) {
        return ask(`Dangerous rm -r target (${t})`);
      }
      const where = place(t, env.cwd, env.root);
      if (where !== "local") return ask(`rm -r outside the working directory (${t})`);
    }
    return judge("rm -r inside the working directory");
  }
  return writesTo(targets, env, "rm");
}

function gitPushRule(args: string[], env: Env): V {
  if (args.some((a) => /^(-f|--force|--force-with-lease|--force-if-includes|--mirror|--all|--delete|-d|--tags|--prune)(=|$)/.test(a) || /^-[a-zA-Z]*f/.test(a) && !a.startsWith("--"))) {
    return ask("git push with force/bulk/delete option");
  }
  // Flags that take a value: skip it.
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^(--repo|--receive-pack|--exec|-o|--push-option|--signed)$/.test(a)) { i++; continue; }
    if (!isFlag(a)) rest.push(a);
  }
  const refspecs = rest.slice(1); // first positional is the remote
  if (refspecs.length === 0) {
    const branch = env.branchOf(env.cwd);
    if (!branch) return ask("git push: current branch unknown");
    return PROTECTED_BRANCHES.has(branch) ? ask(`git push to ${branch}`) : ALLOW;
  }
  for (const spec of refspecs) {
    if (spec.startsWith("+")) return ask("git push force refspec (+)");
    if (spec.startsWith(":")) return ask("git push deleting a remote branch");
    let dst = spec.includes(":") ? spec.slice(spec.indexOf(":") + 1) : spec;
    if (dst === "HEAD" || dst === "@") {
      const branch = env.branchOf(env.cwd);
      if (!branch) return ask("git push: current branch unknown");
      dst = branch;
    }
    dst = dst.replace(/^refs\/heads\//, "");
    if (PROTECTED_BRANCHES.has(dst)) return ask(`git push to ${dst}`);
    if (dst.startsWith("refs/tags/") || dst.startsWith("v") && /^v\d/.test(dst)) return ask("tag push (may trigger a release)");
  }
  return ALLOW;
}

function gitRule(argsIn: string[], env: Env): V {
  const args = [...argsIn];
  // Global options before the subcommand.
  while (args.length && isFlag(args[0])) {
    const o = args.shift()!;
    if (o === "-C" && args.length) env = { ...env, cwd: resolvePath(args.shift()!, env.cwd) ?? env.cwd };
    else if ((o === "-c" || o === "--git-dir" || o === "--work-tree" || o === "--namespace") && args.length) args.shift();
  }
  const sub = args.shift() ?? "";
  const a = args;
  switch (sub) {
    case "status": case "diff": case "log": case "show": case "rev-parse": case "ls-files": case "ls-tree": case "ls-remote":
    case "blame": case "grep": case "describe": case "shortlog": case "cat-file": case "rev-list": case "merge-base":
    case "name-rev": case "show-ref": case "for-each-ref": case "whatchanged": case "range-diff": case "cherry": case "help":
    case "version": case "--version": case "fetch": case "pull": case "clone": case "add": case "commit": case "switch":
    case "merge": case "rebase": case "cherry-pick": case "revert": case "am": case "apply": case "format-patch":
    case "init": case "mv": case "rm": case "submodule": case "worktree": case "notes": case "bisect": case "sparse-checkout":
    case "lfs": case "maintenance": case "check-ignore": case "check-attr": case "count-objects": case "fsck": case "var":
      return ALLOW;
    case "push":
      return gitPushRule(a, env);
    case "reset":
      return hasFlag(a, "--hard") ? ask("git reset --hard (discards uncommitted changes)") : ALLOW;
    case "clean":
      return a.some((x) => /^-[a-zA-Z]*[fx]/.test(x) || x === "--force") && !a.some((x) => /^-[a-zA-Z]*n/.test(x) || x === "--dry-run") ? ask("git clean -f (deletes untracked files)") : ALLOW;
    case "branch":
      return a.some((x) => x === "-D" || /^-[a-zA-Z]*D/.test(x)) || (hasFlag(a, "--delete") && hasFlag(a, "--force", "-f")) ? ask("git branch -D (deletes unmerged branch)") : ALLOW;
    case "checkout":
      if (a.includes("--") || hasFlag(a, "-f", "--force") || a.includes(".")) return ask("discarding changes via git checkout");
      return ALLOW;
    case "restore":
      return a.every((x) => !isFlag(x) || x === "--staged" || x === "-S") && hasFlag(a, "--staged", "-S") && !hasFlag(a, "--worktree", "-W") ? ALLOW : ask("discarding changes via git restore");
    case "stash": {
      const s = a.find((x) => !isFlag(x)) ?? "push";
      return s === "drop" || s === "clear" ? ask("git stash drop/clear") : ALLOW;
    }
    case "tag":
      return ALLOW;
    case "remote":
      return ALLOW;
    case "config":
      return hasFlag(a, "--global", "--system") && positional(a).length > 1 ? judge("modifying global git config") : ALLOW;
    case "reflog":
      return a[0] === "expire" || a[0] === "delete" ? ask("deleting git reflog") : ALLOW;
    case "gc":
      return a.some((x) => x.startsWith("--prune")) ? ask("git gc --prune") : ALLOW;
    case "filter-branch": case "filter-repo":
      return ask("rewriting history (filter-branch/filter-repo)");
    case "update-ref":
      return a.includes("-d") ? ask("git update-ref -d") : judge();
    default:
      return judge();
  }
}

function ghRule(args: string[]): V {
  const [group = "", sub = ""] = positional(args);
  const key = `${group} ${sub}`.trim();
  if (/^(pr|issue|run|repo|release|workflow|gist|label|search|cache|ruleset|project|codespace|org|status|browse|extension) (view|list|ls|status|diff|checks|watch|download)$/.test(key)) return ALLOW;
  if (/^(status|browse|search|help|version|--version)/.test(group)) return ALLOW;
  if (key === "pr create" || key === "pr checkout" || key === "repo clone" || key === "repo fork" || key === "auth status") return ALLOW;
  if (key === "pr merge") return ask("gh pr merge (merges into main)");
  if (key === "auth token") return ask("displays gh auth token");
  if (/^release (create|delete|upload|edit)$/.test(key)) return ask("creating/modifying GitHub Release");
  if (/^workflow (run|enable|disable)$/.test(key) || key === "run rerun" || key === "run cancel") return ask("running GitHub Actions (may deploy)");
  if (/^repo (create|delete|edit|rename|archive|unarchive|sync|set-default)$/.test(key)) return ask(`gh ${key} (modifies repository settings)`);
  if (/^(secret|variable) /.test(key)) return ask("GitHub secret/variable operation");
  if (group === "api") {
    const write = args.some((x, i) => (x === "-X" || x === "--method") && !/^get$/i.test(args[i + 1] ?? "") || /^-X(?!GET$)\w+/.test(x) || /^--method=(?!GET$)/i.test(x))
      || hasFlag(args, "-f", "-F", "--field", "--raw-field", "--input");
    const graphqlMutation = args.includes("graphql") && args.some((x) => /\bmutation\b/.test(x));
    return write || graphqlMutation ? ask("write to GitHub API") : ALLOW;
  }
  return judge(`gh ${key}`);
}

const LOCAL_HOST = /^(https?:\/\/)?(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|host\.docker\.internal)(:\d+)?(\/|$)/;

function httpRule(cmd: string, args: string[], env: Env): V {
  let write = false;
  const outputs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const x = args[i];
    if (cmd === "curl") {
      if (x === "-X" || x === "--request") { if (!/^(GET|HEAD|OPTIONS)$/i.test(args[i + 1] ?? "")) write = true; i++; continue; }
      if (/^-X(?!GET$|HEAD$)\w+/.test(x)) write = true;
      if (/^(-d|--data.*|-F|--form.*|-T|--upload-file|--json)$/.test(x) || /^-d./.test(x) || /^--(data|form|json)/.test(x)) write = true;
      if (x === "-o" || x === "--output") { outputs.push(args[i + 1] ?? ""); i++; }
      if (x === "-K" || x === "--config") return judge("curl -K");
    } else {
      if (/^--(post-data|post-file|method|body-data|body-file)/.test(x)) write = true;
      if (x === "-O" || x === "--output-document") { if (args[i + 1] !== "-") outputs.push(args[i + 1] ?? ""); i++; }
    }
  }
  const urls = positional(args).filter((x) => /^(https?:\/\/|[\w.-]+\.[a-z]{2,}(\/|:|$)|localhost|127\.)/i.test(x));
  if (write && !(urls.length > 0 && urls.every((u) => LOCAL_HOST.test(u)))) return ask(`external write via ${cmd} (POST/PUT/DELETE etc.)`);
  if (outputs.length) return writesTo(outputs, env, `${cmd} output destination`);
  return ALLOW;
}

function nodePmRule(cmd: string, args: string[], env: Env): V {
  const pos = positional(args);
  const sub = pos[0] ?? "";
  const INSTALL = /^(install|i|in|ins|inst|isntall|add|a|ci|update|up|upgrade|uninstall|remove|rm|r|un|unlink|link|ln|dedupe|prune|rebuild|import|fetch|patch|patch-commit)$/;
  const PUBLISH = /^(publish|unpublish|deprecate|dist-tag|owner|access|login|logout|adduser|token|deploy)$/;
  if (cmd === "yarn" && pos.length === 0) return ask("yarn (installs dependencies)");
  if (cmd === "bun" && sub === "pm") return judge();
  if (hasFlag(args, "-g", "--global") || sub === "global") return ask(`global install via ${cmd}`);
  if (PUBLISH.test(sub)) return ask(`${cmd} ${sub} (publish/deploy)`);
  if (INSTALL.test(sub)) return ask(`${cmd} ${sub} (modifies/installs dependencies)`);
  if (sub === "audit") return hasFlag(args, "fix") || pos.includes("fix") ? ask(`${cmd} audit fix`) : ALLOW;
  // Wrappers that run a package binary.
  if (sub === "exec" || sub === "x" || sub === "dlx") return unwrapRunner(pos.slice(1), env);
  if (sub === "run" || sub === "run-script") {
    const script = pos[1] ?? "";
    if (cmd === "bun" && /\.(m?[jt]sx?|cjs)$/.test(script)) return ALLOW;
    return RISKY_TARGET.test(script) ? ask(`${cmd} run ${script} (deploy/publish script)`) : ALLOW;
  }
  if (cmd === "npm") {
    if (/^(test|t|tst|start|stop|restart|ls|list|ll|la|outdated|view|v|info|show|why|explain|doctor|pack|version|help|search|init|config|get|root|prefix|bin|fund|query|-v|--version)$/.test(sub) || sub === "") {
      return sub === "config" && /^(set|delete|edit)$/.test(pos[1] ?? "") ? judge("modifying npm config") : ALLOW;
    }
    return judge();
  }
  // pnpm / yarn / bun: unknown subcommands are package.json scripts (or bun files / bun built-ins).
  if (cmd === "bun" && /^(build|test|init|create|repl|upgrade)$/.test(sub)) return sub === "upgrade" ? ask("bun upgrade") : ALLOW;
  if (cmd === "pnpm" && sub === "deploy") return ask("pnpm deploy");
  if (/^(test|t|start|ls|list|outdated|why|info|view|licenses|store|env|config|help|--version|-v|create|init)$/.test(sub) || sub === "") return ALLOW;
  return RISKY_TARGET.test(sub) ? ask(`${cmd} ${sub} (deploy/publish script)`) : ALLOW;
}

function pythonPmRule(cmd: string, args: string[], env: Env): V {
  const pos = positional(args);
  const sub = pos[0] ?? "";
  if (cmd === "uv") {
    if (sub === "run") return unwrapRunner(skipValueFlags(args.slice(args.indexOf("run") + 1), ["--with", "--python", "-p", "--package", "--directory", "--project", "--env-file", "--extra", "--group", "--with-requirements", "--index", "--index-url"]), env);
    if (sub === "publish") return ask("uv publish (publish)");
    if (sub === "pip") return /^(install|uninstall|sync)$/.test(pos[1] ?? "") ? ask(`uv pip ${pos[1]} (installs dependencies)`) : ALLOW;
    if (sub === "tool") return /^(install|uninstall|upgrade)$/.test(pos[1] ?? "") ? ask(`uv tool ${pos[1]}`) : pos[1] === "run" ? unwrapRunner(pos.slice(2), env) : ALLOW;
    if (/^(add|remove|sync|self)$/.test(sub) || (sub === "lock" && hasFlag(args, "--upgrade", "-U", "--upgrade-package", "-P"))) return ask(`uv ${sub} (modifies/installs dependencies)`);
    if (sub === "python") return pos[1] === "install" || pos[1] === "uninstall" ? ask(`uv python ${pos[1]}`) : ALLOW;
    return ALLOW; // lock, venv, tree, init, build, export, version, cache …
  }
  if (cmd === "pip" || cmd === "pip3") return /^(install|uninstall|download)$/.test(sub) ? ask(`${cmd} ${sub} (installs packages)`) : ALLOW;
  if (cmd === "poetry" || cmd === "pdm" || cmd === "hatch" || cmd === "rye" || cmd === "pipenv") {
    if (sub === "run" || sub === "shell") return unwrapRunner(pos.slice(1), env);
    if (/^(publish|upload)$/.test(sub)) return ask(`${cmd} ${sub} (publish)`);
    if (/^(add|install|remove|update|sync|lock|upgrade|uninstall)$/.test(sub)) return ask(`${cmd} ${sub} (modifies/installs dependencies)`);
    return ALLOW;
  }
  if (cmd === "twine") return ask("twine (publishes to PyPI)");
  return judge();
}

function skipValueFlags(args: string[], valueFlags: string[]): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < args.length && isFlag(args[i])) {
    if (valueFlags.includes(args[i])) i++;
    i++;
  }
  for (; i < args.length; i++) out.push(args[i]);
  return out;
}

/** npx/bunx/uvx/uv run …: judge the command they run. */
function unwrapRunner(rest: string[], env: Env): V {
  const words = skipValueFlags(rest, ["-p", "--package", "--from", "--with", "-c", "--call"]);
  if (words[0] === "--") words.shift();
  if (words.length === 0) return ALLOW;
  // npx @scope/pkg@1.2 → pkg
  const name = words[0].replace(/^(@[^/]+\/)?([^@]+)(@.*)?$/, "$2");
  return simpleRule([name, ...words.slice(1)], [], env);
}

function makeRule(cmd: string, args: string[]): V {
  const targets = positional(args).filter((x) => !x.includes("="));
  const bad = targets.find((t) => RISKY_TARGET.test(t) || /^install$/.test(t));
  return bad ? ask(`${cmd} ${bad} (deploy/publish/install target)`) : ALLOW;
}

function interpreterRule(cmd: string, args: string[], env: Env): V {
  if (hasFlag(args, "-c", "-e", "--eval", "-p", "--print")) return judge(`${cmd} inline code`);
  const mIdx = args.indexOf("-m");
  if (mIdx >= 0) {
    const mod = args[mIdx + 1] ?? "";
    const rest = args.slice(mIdx + 2);
    if (mod === "pip") return pythonPmRule("pip", rest, env);
    if (mod === "twine") return ask("twine (publish to PyPI)");
    return ALLOW; // pytest, http.server, venv, mypy …
  }
  return ALLOW; // running a script file in the repo
}

function simpleRule(wordsIn: string[], redirs: Redir[], env: Env): V {
  const results: V[] = [];
  for (const r of redirs) {
    if (r.op.startsWith("<") || r.target.startsWith("&")) continue;
    if (/^\/dev\/(null|stdout|stderr|tty|fd\/\d)$/.test(r.target)) continue;
    results.push(writesTo([r.target], env, "redirect"));
  }

  const words = [...wordsIn];
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  if (words.length === 0) return worst(results);
  if (env.depth > 6) return judge("nesting too deep");
  const inner = (w: string[]) => simpleRule(w, [], { ...env, depth: env.depth + 1 });

  const raw = words[0];
  const cmd = raw.includes("/") && !raw.startsWith("./") ? path.basename(raw) : raw;
  const args = words.slice(1);
  const pos = positional(args);

  const v = ((): V => {
    // Privilege escalation and system configuration.
    if (cmd === "sudo" || cmd === "su" || cmd === "doas" || cmd === "pkexec") return ask("privilege escalation (sudo etc.)");
    if (SYSTEM.has(cmd) || /^mkfs/.test(cmd)) return ask(`system config/disk operation (${cmd})`);
    if (cmd === "defaults" && /^(write|delete|import)$/.test(pos[0] ?? "")) return ask("modifies macOS defaults");
    if (cmd === "security" && /find-.*-password|dump-keychain|export/.test(pos[0] ?? "")) return ask("reads secrets from keychain");

    // Wrappers.
    if (cmd === "env") {
      const rest = skipValueFlags(args, ["-u", "--unset", "-C", "--chdir", "-S"]);
      while (rest.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0])) rest.shift();
      return rest.length ? inner(rest) : ask("dumps all env vars (may contain secrets)");
    }
    if (cmd === "printenv") return pos.length ? ALLOW : ask("dumps all env vars (may contain secrets)");
    if (/^(time|nice|nohup|command|builtin|exec|stdbuf|caffeinate|unbuffer|chronic|ionice)$/.test(cmd)) {
      const rest = skipValueFlags(args, ["-n", "-o", "-e", "-i", "-c"]);
      return rest.length ? inner(rest) : ALLOW;
    }
    if (cmd === "timeout" || cmd === "gtimeout") {
      const rest = skipValueFlags(args, ["-s", "--signal", "-k", "--kill-after"]);
      return inner(rest.slice(1));
    }
    if (cmd === "watch") return inner(skipValueFlags(args, ["-n", "--interval", "-d"]));
    if (cmd === "xargs") {
      const rest = skipValueFlags(args, ["-n", "-I", "-i", "-P", "-d", "-L", "-s", "-E", "-a", "--max-args", "--max-procs", "--delimiter", "--arg-file"]);
      if (rest.length === 0) return ALLOW; // echo
      const r = inner(rest);
      const target = path.basename(rest[0]);
      return FILE_WRITERS.has(target) || target === "rm" || target === "kill" ? worst([r, judge(`xargs ${target} (targets depend on input)`)]) : r;
    }
    if (/^(sh|bash|zsh|dash|ksh|fish)$/.test(cmd)) {
      const ci = args.findIndex((x) => /^-[a-z]*c[a-z]*$/.test(x));
      if (ci >= 0 && args[ci + 1] !== undefined) {
        const a = assessInner(args[ci + 1], { ...env, depth: env.depth + 1 });
        return { tier: a.tier, reason: a.reasons.join(" / ") || undefined };
      }
      return pos.length ? judge(`runs shell script (${pos[0]})`) : judge("interactive shell");
    }
    if (cmd === "eval") return judge("eval");
    if (cmd === "npx" || cmd === "bunx" || cmd === "uvx" || cmd === "pnpx") return unwrapRunner(args, env);
    if (cmd === "bundle" && pos[0] === "exec") return inner(pos.slice(1));

    // Read-only and local.
    if (cmd === "cd" || cmd === "pushd" || cmd === "popd") return ALLOW;
    if (READ_ONLY.has(cmd)) return ALLOW;
    if (DEV_TOOLS.has(cmd)) {
      if (cmd === "deno") return /^(install|uninstall|publish|deploy|upgrade|add|remove)$/.test(pos[0] ?? "") ? ask(`deno ${pos[0]}`) : interpreterRule(cmd, args, env);
      if (cmd === "dotnet") return /^(add|tool|nuget|publish|workload)$/.test(pos[0] ?? "") ? ask(`dotnet ${pos[0]}`) : ALLOW;
      if (cmd === "mvn" || cmd === "gradle" || cmd === "gradlew" || cmd === "./gradlew") return args.some((x) => /deploy|publish|release/i.test(x)) ? ask(`${cmd} deploy/publish task`) : ALLOW;
      if (cmd === "pi") return judge("runs pi");
      return ALLOW;
    }
    if (cmd === "sed" || cmd === "gsed" || cmd === "perl") {
      const inplace = args.some((x) => /^-[a-zA-Z]*i/.test(x) || x.startsWith("--in-place"));
      if (cmd === "perl" && hasFlag(args, "-e", "-E") && !inplace) return judge("perl inline code");
      if (!inplace) return ALLOW;
      const hasScriptFlag = hasFlag(args, "-e", "-f", "--expression", "--file");
      const files = hasScriptFlag ? pos.filter((x, i) => !(args[args.indexOf(x) - 1] ?? "").match(/^-(e|f)$/)) : pos.slice(1);
      return writesTo(files, env, `${cmd} -i`);
    }
    if (cmd === "find" || cmd === "fd") {
      if (args.some((x) => /^-(delete|exec|execdir|ok|okdir|fprint|fprintf|fls)$/.test(x) || x === "-x" || x === "-X" || x === "--exec" || x === "--exec-batch")) return judge(`${cmd} -exec/-delete`);
      return ALLOW;
    }
    if (cmd === "rm" || cmd === "trash" || cmd === "shred" || cmd === "unlink") return cmd === "shred" ? ask("shred") : rmRule(args, env);
    if (cmd === "chmod") {
      if (args.some((x) => /^0?777$|a\+w|o\+w|^-[a-zA-Z]*R/.test(x) && /777|\+w/.test(x))) return ask("chmod 777 / world-writable");
      return writesTo(pos.slice(1), env, "chmod");
    }
    if (cmd === "chown" || cmd === "chgrp") return ask(`${cmd} (changes owner)`);
    if (cmd === "rsync") {
      if (pos.some((x) => /^[^/]*:/.test(x) && !/^\w:\\/.test(x))) return ask("rsync transfer to remote");
      if (hasFlag(args, "--delete", "--delete-after", "--delete-before", "--delete-during", "--remove-source-files")) return judge("rsync --delete");
      return writesTo(pos.slice(-1), env, "rsync");
    }
    if (cmd === "tar") {
      const extract = args.some((x) => /^-?[a-zA-Z]*x/.test(x) && !x.startsWith("--"));
      const ci = args.findIndex((x) => x === "-C" || x === "--directory");
      if (extract && ci >= 0) return writesTo([args[ci + 1] ?? ""], env, "tar -x");
      const fi = args.findIndex((x) => /^-?[a-zA-Z]*f$/.test(x) && !x.startsWith("--"));
      if (!extract && fi >= 0) return writesTo([args[fi + 1] ?? ""], env, "tar");
      return ALLOW;
    }
    if (cmd === "unzip") {
      const di = args.indexOf("-d");
      return di >= 0 ? writesTo([args[di + 1] ?? ""], env, "unzip") : ALLOW;
    }
    if (cmd === "install" && args.length) return writesTo(pos.slice(-1), env, "install");
    if (FILE_WRITERS.has(cmd)) {
      if (cmd === "ln") return writesTo(pos.slice(-1), env, "ln");
      return writesTo(pos, env, cmd);
    }
    if (cmd === "kill" || cmd === "pkill" || cmd === "killall") return judge(`${cmd} (stops processes)`);

    // VCS and hosting.
    if (cmd === "git") return gitRule(args, env);
    if (cmd === "gh") return ghRule(args);
    if (cmd === "glab") return judge("glab");

    // Network.
    if (cmd === "curl" || cmd === "wget") return httpRule(cmd, args, env);
    if (/^(ssh|scp|sftp|mosh|telnet|ftp)$/.test(cmd)) return ask(`${cmd} (remote connection)`);

    // Package managers and build tools.
    if (/^(npm|pnpm|yarn|bun)$/.test(cmd)) return nodePmRule(cmd, args, env);
    if (/^(uv|pip|pip3|poetry|pdm|hatch|rye|pipenv|twine)$/.test(cmd)) return pythonPmRule(cmd, args, env);
    if (/^(python|python3|python3\.\d+|node|ruby|php|lua|Rscript|julia|elixir|swift)$/.test(cmd)) return interpreterRule(cmd, args, env);
    if (cmd === "cargo") {
      const sub = pos[0] ?? "";
      if (/^(publish|yank|owner|login)$/.test(sub)) return ask(`cargo ${sub} (publish)`);
      if (/^(add|install|remove|rm|update|uninstall)$/.test(sub)) return ask(`cargo ${sub} (changes/installs dependencies)`);
      return ALLOW;
    }
    if (cmd === "go") {
      const sub = pos[0] ?? "";
      if (sub === "get" || sub === "install" || (sub === "mod" && /^(download|tidy)$/.test(pos[1] ?? ""))) return ask(`go ${pos.slice(0, 2).join(" ")} (changes/installs dependencies)`);
      return ALLOW;
    }
    if (PACKAGE_MANAGERS_INSTALL[cmd]) {
      const sub = cmd === "pacman" || cmd === "nix-env" ? args.find(isFlag) ?? "" : pos[0] ?? "";
      if (cmd === "mise" && (sub === "run" || sub === "r")) return makeRule(cmd, pos.slice(1));
      if (cmd === "mise" && sub === "exec") return inner(pos.slice(1).filter((x) => x !== "--"));
      if (cmd === "gem" && (sub === "push" || sub === "yank")) return ask("gem publish");
      return PACKAGE_MANAGERS_INSTALL[cmd].has(sub) ? ask(`${cmd} ${sub} (install/modify)`) : ALLOW;
    }
    if (cmd === "make" || cmd === "just" || cmd === "task") return makeRule(cmd, args);
    if (cmd === "docker" || cmd === "podman") {
      const sub = pos[0] ?? "";
      if (sub === "push" || (sub === "buildx" && hasFlag(args, "--push")) || (sub === "image" && pos[1] === "push") || sub === "login") return ask(`${cmd} ${sub} (publish to registry)`);
      if (/^(ps|images|logs|inspect|version|info|build|stats|top|port|diff|history|search|pull|context)$/.test(sub)) return ALLOW;
      if (sub === "compose") return /^(ps|logs|config|build|ls|images|top|version|pull)$/.test(pos[1] ?? "") ? ALLOW : judge(`docker compose ${pos[1] ?? ""}`);
      return judge(`${cmd} ${sub}`);
    }
    if (CLOUD[cmd]) {
      const rule = CLOUD[cmd];
      const rest = args.filter((x) => !/^--?(profile|region|project|context|namespace|n|app|a|scope|team|cwd)(=|$)/.test(x)).join(" ");
      const subline = positional(args).join(" ");
      if (rule.ask?.test(subline)) return ask(rule.what);
      if (rule.read.test(subline) || rule.read.test(rest) || subline === "" && /--version|-v|help/.test(rest)) return ALLOW;
      return ask(rule.what);
    }
    if (cmd === "prisma" || cmd === "drizzle-kit" || cmd === "knex" || cmd === "sequelize" || cmd === "alembic" || cmd === "dbmate" || cmd === "atlas") {
      const line = pos.join(" ");
      if (/migrate (deploy|reset)|db push|db execute|push|drop|reset|migrate:(rollback|reset|fresh)|downgrade|schema apply/.test(line)) return ask(`${cmd} ${line} (changes DB schema/data)`);
      return ALLOW;
    }
    if (/^(psql|mysql|mariadb|sqlite3|mongosh|mongo|redis-cli|duckdb|clickhouse-client|cqlsh)$/.test(cmd)) return judge(`DB client (${cmd})`);
    return judge();
  })();

  results.push(v);
  return worst(results);
}

// ---- whole-command checks ---------------------------------------------------------------------------------

/** Patterns checked on the raw text, so they also catch things inside quotes, $( ) or bash -c. */
const RAW_RULES: [RegExp, string][] = [
  [/\b(curl|wget)\b[^|;&\n]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/, "curl | sh (runs remote script)"],
  [/(^|[\s'"=:/<>])\.env(\.(?!example\b|sample\b|template\b|dist\b|defaults?\b)[\w.-]+)?(?=$|[\s'";|&)])/, "access to .env (secrets)"],
  [/(^|[\s'"=])(~|\$HOME|\/home\/[^/\s]+|\/Users\/[^/\s]+)?\/?\.ssh(\/|\b)/, "access to ~/.ssh"],
  [/\b(id_rsa|id_ed25519|id_ecdsa)\b|\.(pem|p12|pfx|keystore)(?=$|[\s'";|&)])|(^|[\s/'"])[\w.-]+\.key(?=$|[\s'";|&)])/, "access to private key file"],
  [/\.pi\/agent\/auth\.json|\.netrc\b|\.aws\/credentials|\.config\/gh\/hosts\.yml|\.docker\/config\.json|\.kube\/config/, "access to credentials file"],
  [/\/proc\/[^/\s]+\/environ/, "reads process environment variables"],
  [/\b(DROP\s+(TABLE|DATABASE|SCHEMA|INDEX|VIEW)|TRUNCATE\s+(TABLE\s+)?\w|DELETE\s+FROM\s+\w+\s*(;|$|["'])|FLUSHALL|FLUSHDB|dropDatabase\(\))/i, "destructive SQL/DB operation"],
  [/(^|[\s;|&])(:\(\)\s*\{|fork\s*bomb)/, "fork bomb"],
];

function assessInner(command: string, env: Env): Assessment {
  const askReasons: string[] = [];
  const judgeReasons: string[] = [];
  let tier = "allow" as Tier; // widened: bump() reassigns it inside a closure
  const bump = (v: V) => {
    if (v.reason) (v.tier === "ask" ? askReasons : v.tier === "judge" ? judgeReasons : []).push(v.reason);
    if (RANK[v.tier] > RANK[tier]) tier = v.tier;
  };

  // Raw checks skip heredoc bodies: text written to a file is data, not a command.
  const parsed = parse(command);
  let rawText = command.replace(/\\\r?\n/g, " ");
  for (const body of parsed.heredocBodies) if (body) rawText = rawText.replace(body, "");
  for (const [re, why] of RAW_RULES) if (re.test(rawText)) bump(ask(why));

  let cwd = env.cwd;
  for (const c of parsed.commands) {
    const w = c.words.filter((x) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(x));
    if ((w[0] === "cd" || w[0] === "pushd") && w[1] && !isFlag(w[1])) {
      cwd = resolvePath(w[1], cwd) ?? cwd;
      continue;
    }
    bump(simpleRule(c.words, c.redirs, { ...env, cwd }));
  }
  if (parsed.complex) bump(judge("contains command substitution ($( ) / `…`)"));
  return { tier, reasons: [...new Set(tier === "ask" ? askReasons : tier === "judge" ? judgeReasons : [])] };
}

/** Decide the tier of a bash command. */
export function assessCommand(command: string, opts: PolicyOptions): Assessment {
  const root = path.resolve(opts.cwd);
  return assessInner(command, { cwd: root, root, branchOf: opts.branchOf ?? defaultBranchOf, depth: 0 });
}
