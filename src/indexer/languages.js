// Language support for the indexer. Deliberately regex-based and dependency-free: the index
// only needs to find *where* things are and how they connect; the AI model reads the code itself.
// Adding a language = adding an entry to LANGS.

const ID = '[A-Za-z_$][\\w$]*';
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'new', 'else', 'do', 'try', 'with', 'sizeof', 'typeof', 'await', 'yield', 'throw', 'case', 'elif', 'when', 'match', 'loop', 'foreach', 'using', 'lock', 'synchronized', 'super', 'this', 'constructor']);

const C_COMMENT = /^\s*(\/\/+|\/\*+|\*\/?|\*)\s?/;
const HASH_COMMENT = /^\s*#+(?!\[)\s?/; // not Rust attributes #[...]
const DASH_COMMENT = /^\s*--\s?/;

const JS = {
  name: 'javascript',
  symbols: [
    { kind: 'function', re: new RegExp(`^(\\s*)(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?function\\s*\\*?\\s*(${ID})\\s*[(<]`) },
    { kind: 'class', re: new RegExp(`^(\\s*)(?:export\\s+)?(?:default\\s+)?(?:abstract\\s+)?class\\s+(${ID})`) },
    { kind: 'function', re: new RegExp(`^(\\s*)(?:export\\s+)?(?:const|let|var)\\s+(${ID})\\s*(?::[^=]+)?=\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*(?::[^=]+)?=>|${ID}\\s*=>)`) },
    { kind: 'function', re: new RegExp(`^(\\s*)(?:export\\s+)?(?:const|let|var)\\s+(${ID})\\s*=\\s*(?:React\\.)?(?:memo|forwardRef|useCallback)\\(`) },
    { kind: 'type', re: new RegExp(`^(\\s*)(?:export\\s+)?(?:declare\\s+)?(?:interface|type|enum)\\s+(${ID})`) },
    { kind: 'method', re: new RegExp(`^(\\s+)(?:(?:public|private|protected|static|async|readonly|override|get|set)\\s+)*#?(${ID})\\s*(?:<[^>]*>)?\\([^)]*\\)?\\s*(?::\\s*[^{=]+)?\\{\\s*$`) },
  ],
  imports: [/(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]/g, /import\s*['"]([^'"]+)['"]/g, /require\(\s*['"]([^'"]+)['"]\s*\)/g, /import\(\s*['"]([^'"]+)['"]\s*\)/g],
  comment: C_COMMENT,
};

const PY = {
  name: 'python',
  symbols: [
    { kind: 'function', re: /^(\s*)(?:async\s+)?def\s+(\w+)\s*\(/ },
    { kind: 'class', re: /^(\s*)class\s+(\w+)/ },
  ],
  imports: [/^\s*from\s+([.\w]+)\s+import\s/gm, /^\s*import\s+([\w.]+)/gm],
  comment: HASH_COMMENT,
  hashComments: true,
  docstring: true,
};

const GO = {
  name: 'go',
  symbols: [
    { kind: 'function', re: /^()func\s+(?:\([^)]*\)\s*)?(\w+)\s*[[(]/ },
    { kind: 'type', re: /^()type\s+(\w+)\s+(?:struct|interface)\b/ },
  ],
  imports: [/^\s*(?:import\s+)?(?:\w+\s+)?"([\w./-]+)"\s*$/gm],
  comment: C_COMMENT,
};

const JVM_MODS = '(?:(?:public|private|protected|internal|static|final|abstract|override|virtual|async|synchronized|suspend|open|sealed|partial|extern|unsafe|new|default|native|transient|data|inline|operator|infix|tailrec|const|lateinit|required|external)\\s+)*';
const CLASSLIKE = (extra = '') => ({ kind: 'class', re: new RegExp(`^(\\s*)(?:@\\w+(?:\\([^)]*\\))?\\s+)*${JVM_MODS}(?:class|interface|enum|record|struct|object|trait|protocol|extension${extra})\\s+(\\w+)`) });
const C_LIKE_METHOD = { kind: 'method', re: new RegExp(`^(\\s*)${JVM_MODS}(?:[\\w<>\\[\\],.?]+(?:<[^>]*>)?\\s+)+(\\w+)\\s*\\([^;]*$`) };

const JAVA = { name: 'java', symbols: [CLASSLIKE(), C_LIKE_METHOD], imports: [/^\s*import\s+(?:static\s+)?([\w.]+)/gm], comment: C_COMMENT };
const CSHARP = { name: 'csharp', symbols: [CLASSLIKE(), C_LIKE_METHOD], imports: [/^\s*using\s+(?:static\s+)?([\w.]+)\s*;/gm], comment: C_COMMENT };
const KOTLIN = {
  name: 'kotlin',
  symbols: [CLASSLIKE(), { kind: 'function', re: new RegExp(`^(\\s*)${JVM_MODS}fun\\s+(?:<[^>]+>\\s*)?(?:[\\w.]+\\.)?(\\w+)\\s*\\(`) }],
  imports: [/^\s*import\s+([\w.]+)/gm],
  comment: C_COMMENT,
};
const SCALA = { name: 'scala', symbols: [CLASSLIKE(), { kind: 'function', re: new RegExp(`^(\\s*)${JVM_MODS}def\\s+(\\w+)`) }], imports: [/^\s*import\s+([\w.]+)/gm], comment: C_COMMENT };
const SWIFT = { name: 'swift', symbols: [CLASSLIKE(), { kind: 'function', re: new RegExp(`^(\\s*)(?:@\\w+\\s+)*${JVM_MODS}(?:fileprivate\\s+|mutating\\s+|class\\s+)*func\\s+(\\w+)`) }], imports: [/^\s*import\s+(\w+)/gm], comment: C_COMMENT };
const DART = { name: 'dart', symbols: [CLASSLIKE('|mixin'), C_LIKE_METHOD], imports: [/^\s*import\s+['"]([^'"]+)['"]/gm], comment: C_COMMENT };

const RUBY = {
  name: 'ruby',
  symbols: [
    { kind: 'function', re: /^(\s*)def\s+(?:self\.)?([\w?!=]+)/ },
    { kind: 'class', re: /^(\s*)(?:class|module)\s+([\w:]+)/ },
  ],
  imports: [/require(?:_relative)?\s*\(?\s*['"]([^'"]+)['"]/g],
  comment: HASH_COMMENT,
  hashComments: true,
};

const PHP = {
  name: 'php',
  symbols: [
    { kind: 'function', re: /^(\s*)(?:(?:public|private|protected|static|final|abstract)\s+)*function\s+&?(\w+)\s*\(/ },
    { kind: 'class', re: /^(\s*)(?:(?:final|abstract|readonly)\s+)*(?:class|interface|trait|enum)\s+(\w+)/ },
  ],
  imports: [/^\s*use\s+([\w\\]+)/gm, /(?:require|include)(?:_once)?\s*\(?\s*['"]([^'"]+)['"]/g],
  comment: /^\s*(\/\/+|#|\/\*+|\*\/?|\*)\s?/,
};

const RUST = {
  name: 'rust',
  symbols: [
    { kind: 'function', re: /^(\s*)(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"\w+"\s+)?fn\s+(\w+)/ },
    { kind: 'type', re: /^(\s*)(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|union)\s+(\w+)/ },
    { kind: 'class', re: /^(\s*)impl(?:<[^>]*>)?\s+(?:[\w:<>]+\s+for\s+)?(\w+)/ },
  ],
  imports: [/^\s*(?:pub\s+)?use\s+([\w:]+)/gm, /^\s*(?:pub\s+)?mod\s+(\w+)\s*;/gm],
  comment: C_COMMENT,
};

const C = {
  name: 'c',
  symbols: [
    { kind: 'class', re: /^(\s*)(?:template\s*<[^>]*>\s*)?(?:class|struct|namespace)\s+(\w+)\s*[:{]?\s*$/ },
    { kind: 'function', re: /^()(?:[\w:*&<>,]+\s+)+[*&]*([A-Za-z_][\w:~]*)\s*\([^;]*$/ },
  ],
  imports: [/^\s*#\s*include\s+["<]([^">]+)[">]/gm],
  comment: C_COMMENT,
};

const ELIXIR = {
  name: 'elixir',
  symbols: [
    { kind: 'function', re: /^(\s*)defp?\s+(\w+[?!]?)/ },
    { kind: 'class', re: /^(\s*)defmodule\s+([\w.]+)/ },
  ],
  imports: [/^\s*(?:alias|import|use)\s+([\w.]+)/gm],
  comment: HASH_COMMENT,
  hashComments: true,
};

const LUA = { name: 'lua', symbols: [{ kind: 'function', re: /^(\s*)(?:local\s+)?function\s+([\w.:]+)/ }], imports: [/require\s*\(?\s*['"]([^'"]+)['"]/g], comment: DASH_COMMENT };
const SHELL = { name: 'shell', symbols: [{ kind: 'function', re: /^(\s*)(?:function\s+)?([\w-]+)\s*\(\)\s*\{?/ }], imports: [/^\s*(?:source|\.)\s+([\w./-]+)/gm], comment: HASH_COMMENT, hashComments: true };

/** Fallback for any language we have no entry for: the common definition keywords. */
export const GENERIC = { name: 'other', symbols: [{ kind: 'function', re: /^(\s*)(?:function|def|fn|func|fun|sub|proc|procedure)\s+([\w.:]+)/i }], imports: [], comment: /^\s*(\/\/+|#|--|;+|\*)\s?/ };

/** Files that only matter for the UI (no symbols, but they hold the text users click on). */
export const MARKUP = new Set(['.html', '.htm', '.erb', '.ejs', '.hbs', '.handlebars', '.njk', '.jinja', '.jinja2', '.j2', '.twig', '.liquid', '.xml', '.xaml', '.cshtml', '.razor', '.blade.php']);
export const DOCS = new Set(['.md', '.mdx', '.rst', '.adoc', '.txt']);

const BY_EXT = {
  '.js': JS, '.jsx': JS, '.mjs': JS, '.cjs': JS, '.ts': JS, '.tsx': JS, '.mts': JS, '.cts': JS, '.vue': JS, '.svelte': JS, '.astro': JS,
  '.py': PY, '.pyi': PY,
  '.go': GO,
  '.java': JAVA, '.kt': KOTLIN, '.kts': KOTLIN, '.scala': SCALA, '.groovy': JAVA,
  '.cs': CSHARP, '.fs': GENERIC,
  '.swift': SWIFT, '.dart': DART,
  '.rb': RUBY, '.rake': RUBY,
  '.php': PHP,
  '.rs': RUST,
  '.c': C, '.h': C, '.cc': C, '.cpp': C, '.cxx': C, '.hpp': C, '.hh': C, '.m': C, '.mm': C,
  '.ex': ELIXIR, '.exs': ELIXIR,
  '.lua': LUA,
  '.sh': SHELL, '.bash': SHELL, '.zsh': SHELL,
  '.r': GENERIC, '.jl': GENERIC, '.pl': GENERIC, '.pm': GENERIC, '.clj': GENERIC, '.erl': GENERIC, '.hs': GENERIC, '.ml': GENERIC, '.zig': GENERIC, '.nim': GENERIC, '.sql': GENERIC, '.vb': GENERIC,
};

export function languageFor(path) {
  const lower = path.toLowerCase();
  if (lower.endsWith('.blade.php')) return { lang: null, markup: true };
  const ext = lower.slice(lower.lastIndexOf('.'));
  if (BY_EXT[ext]) return { lang: BY_EXT[ext], markup: ['.vue', '.svelte', '.astro', '.jsx', '.tsx', '.php', '.erb'].includes(ext) };
  if (MARKUP.has(ext)) return { lang: null, markup: true };
  if (DOCS.has(ext)) return { lang: null, doc: true };
  return null;
}

export const isKeyword = (name) => KEYWORDS.has(name);
