import { readdirSync, readFileSync } from "node:fs";
import { dirname, posix, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

interface SourceFile {
  path: string;
  content: string;
}

interface CssRule {
  file: string;
  selector: string;
  properties: Set<string>;
}

interface ScopedRule {
  file: string;
  selector: string;
  /** Each entry is one ancestor selector segment (OR within a segment, AND across segments). */
  ancestorGroups: string[][];
  properties: Set<string>;
}

export interface CssScopeViolation {
  kind: "split-scope-control" | "orphaned-scoped-control";
  className: string;
  location: string;
  detail: string;
}

const BOX_VISUAL_PROPS = new Set([
  "background",
  "background-color",
  "border",
  "border-color",
]);

const GEOMETRY_PROPS = new Set([
  "padding",
  "padding-inline",
  "padding-block",
  "padding-left",
  "padding-right",
  "padding-top",
  "padding-bottom",
  "font-size",
  "min-height",
  "height",
]);

const NON_SUBSTANTIVE_BASE_PROPS = new Set([
  "outline",
  "outline-color",
  "outline-offset",
  "outline-style",
  "outline-width",
]);

/** Narrow matcher for genuine Tailwind utility tokens that may occasionally be tweaked inside a scoped CSS rule (e.g. `.im-work-tool-body .text-xs`). */
const TAILWIND_TEXT_UTILITY_RE =
  /^(?:[a-z0-9-]+:)*text-(?:xs|sm|base|lg|xl|[2-9]xl|\[.+\])$/;

const ROOT_SRC = resolve(__dirname, "..");

function walkFiles(dir: string, suffix: string, out: SourceFile[] = []): SourceFile[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "test" || entry.name === "__tests__") continue;
      walkFiles(full, suffix, out);
      continue;
    }
    if (!entry.name.endsWith(suffix)) continue;
    if (
      entry.name.endsWith(`.test${suffix}`) ||
      entry.name.endsWith(`.spec${suffix}`) ||
      entry.name.endsWith(`-fixture${suffix}`)
    ) {
      continue;
    }
    out.push({
      path: relative(ROOT_SRC, full).split("\\").join("/"),
      content: readFileSync(full, "utf8"),
    });
  }
  return out;
}

/** Parse CSS into flat selector/property rules while descending into @media/@container/@supports/@layer blocks. */
function parseCssRules(file: string, rawCss: string): CssRule[] {
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: CssRule[] = [];

  function walkBlock(text: string): void {
    let i = 0;
    while (i < text.length) {
      while (i < text.length && /\s/.test(text[i])) i += 1;
      if (i >= text.length) break;

      const openIdx = text.indexOf("{", i);
      const semiIdx = text.indexOf(";", i);
      if (semiIdx !== -1 && (openIdx === -1 || semiIdx < openIdx)) {
        i = semiIdx + 1;
        continue;
      }
      if (openIdx === -1) break;

      const prelude = text.slice(i, openIdx).trim();
      let depth = 1;
      let j = openIdx + 1;
      while (j < text.length && depth > 0) {
        if (text[j] === "{") depth += 1;
        else if (text[j] === "}") depth -= 1;
        j += 1;
      }
      const body = text.slice(openIdx + 1, j - 1);
      i = j;

      if (prelude.startsWith("@")) {
        if (/^@(?:media|container|supports|layer)\b/i.test(prelude)) {
          walkBlock(body);
        }
        continue;
      }

      const props = new Set<string>();
      for (const match of body.matchAll(/(?:^|;)\s*([a-zA-Z-]+)\s*:/g)) {
        props.add(match[1].toLowerCase());
      }
      if (props.size === 0) continue;

      for (const sel of splitTopLevel(prelude, ",")) {
        const normalized = sel.replace(/\s+/g, " ").trim();
        if (normalized) {
          rules.push({ file, selector: normalized, properties: props });
        }
      }
    }
  }

  walkBlock(css);
  return rules;
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === delimiter) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

/** Split a selector into combinator-separated compound segments at top-level parenthesis depth. */
function splitCompoundSegments(selector: string): string[] {
  const segments: string[] = [];
  let depth = 0;
  let current = "";
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i];
    if (ch === "(" || ch === "[") {
      depth += 1;
      current += ch;
    } else if (ch === ")" || ch === "]") {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (depth === 0 && (ch === " " || ch === ">" || ch === "+" || ch === "~")) {
      if (current.trim()) {
        segments.push(current.trim());
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function stripNotPseudo(segment: string): string {
  return segment.replace(/:not\([^)]*\)/g, "");
}

function extractClasses(segment: string): string[] {
  const cleaned = stripNotPseudo(segment);
  const out: string[] = [];
  for (const m of cleaned.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) {
    out.push(m[1]);
  }
  return out;
}

interface ControlUsage {
  file: string;
  line: number;
  classes: string[];
}

function readBalancedBraces(source: string, openBraceIndex: number): { content: string; endIndex: number } {
  let depth = 1;
  let i = openBraceIndex + 1;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    i += 1;
  }
  return { content: source.slice(openBraceIndex + 1, i - 1), endIndex: i };
}

function extractClassTokensFromExpr(expr: string): string[] {
  const out: string[] = [];
  const addTokens = (text: string) => {
    for (const token of text.split(/\s+/)) {
      if (token && /^[a-zA-Z0-9_:-]+$/.test(token)) out.push(token);
    }
  };
  for (const tpl of expr.matchAll(/`([^`]+)`/g)) {
    const staticText = tpl[1].replace(/\$\{[^}]*\}/g, " ");
    addTokens(staticText);
    for (const innerLit of tpl[1].matchAll(/['"]([^'"]+)['"]/g)) {
      addTokens(innerLit[1]);
    }
  }
  const withoutTemplates = expr.replace(/`[^`]+`/g, " ");
  for (const lit of withoutTemplates.matchAll(/['"]([^'"]+)['"]/g)) {
    addTokens(lit[1]);
  }
  return out;
}

function extractJsxClassNames(tsx: string): Set<string> {
  const classes = new Set<string>();
  const attrRe = /\bclassName\s*=\s*/g;
  for (const m of tsx.matchAll(attrRe)) {
    const pos = m.index + m[0].length;
    if (tsx[pos] === '"') {
      const end = tsx.indexOf('"', pos + 1);
      if (end !== -1) {
        for (const token of tsx.slice(pos + 1, end).split(/\s+/)) {
          if (token) classes.add(token);
        }
      }
    } else if (tsx[pos] === "{") {
      const { content } = readBalancedBraces(tsx, pos);
      for (const token of extractClassTokensFromExpr(content)) {
        classes.add(token);
      }
    }
  }
  return classes;
}

function extractControlUsages(file: string, tsx: string): ControlUsage[] {
  const usages: ControlUsage[] = [];
  const openTagRe = /<(?:button|Link|a|input|select|textarea)(?=[\s>])/g;
  for (const m of tsx.matchAll(openTagRe)) {
    let i = m.index + m[0].length;
    let tokens: string[] = [];
    while (i < tsx.length) {
      if (tsx[i] === ">") break;
      if (tsx[i] === "{") {
        i = readBalancedBraces(tsx, i).endIndex;
        continue;
      }
      if (tsx.startsWith("className", i) && /[\s=]/.test(tsx[i + 9] ?? "")) {
        const after = tsx.slice(i + 9).match(/^\s*=\s*/);
        if (after) {
          const valPos = i + 9 + after[0].length;
          if (tsx[valPos] === '"') {
            const end = tsx.indexOf('"', valPos + 1);
            if (end !== -1) {
              tokens = tsx.slice(valPos + 1, end).split(/\s+/).filter(Boolean);
              i = end + 1;
              continue;
            }
          } else if (tsx[valPos] === "{") {
            const balanced = readBalancedBraces(tsx, valPos);
            tokens = extractClassTokensFromExpr(balanced.content);
            i = balanced.endIndex;
            continue;
          }
        }
      }
      i += 1;
    }
    if (tokens.length === 0) continue;
    const line = tsx.slice(0, m.index).split("\n").length;
    usages.push({ file, line, classes: tokens });
  }
  return usages;
}

function extractHookClassNames(source: string): Set<string> {
  const classes = new Set<string>();
  for (const m of source.matchAll(/['"]([a-z][a-z0-9-]+)['"]/g)) {
    classes.add(m[1]);
  }
  return classes;
}

function extractWrappingComponents(tsx: string): Set<string> {
  // Components rendered as paired `<Wrapper ...>...</Wrapper>` tags can supply ancestor classes to children.
  const wrappers = new Set<string>();
  for (const m of tsx.matchAll(/<\/([A-Z][A-Za-z0-9_]*)\s*>/g)) {
    wrappers.add(m[1]);
  }
  return wrappers;
}

interface RelativeImport {
  moduleKey: string;
  specifiers: string[];
}

/** Parse individual ES import statements without letting one import clause bleed across statements. */
function extractRelativeImports(file: string, tsx: string): RelativeImport[] {
  const stripped = tsx
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  const imports: RelativeImport[] = [];
  const baseDir = dirname(file);

  // Match only a single import statement's clause (default, namespace, or named bindings) up to `from '...'`.
  const singleImportRe =
    /(?:^|[\r\n;])\s*import\s+(?:type\s+)?((?:\*\s+as\s+[A-Za-z_$][\w$]*|[A-Za-z_$][\w$]*(?:\s*,\s*(?:\{[^;{}]*\}|\*\s+as\s+[A-Za-z_$][\w$]*))?|\{[^;{}]*\}))\s+from\s+['"](\.[^'"]+)['"]/g;

  for (const m of stripped.matchAll(singleImportRe)) {
    const clause = m[1];
    const spec = m[2];
    if (spec.endsWith(".css")) continue;
    const moduleKey = posix
      .normalize(posix.join(baseDir, spec))
      .replace(/\.(?:ts|tsx|js|jsx)$/, "");

    // Capture local binding names (handle `Orig as Local` by taking the local identifier).
    const specifiers: string[] = [];
    for (const part of clause.replace(/[{}]/g, ",").split(",")) {
      const cleaned = part.replace(/^\s*type\s+/, "").trim();
      if (!cleaned) continue;
      const alias = cleaned.match(/\bas\s+([A-Za-z_$][\w$]*)$/);
      if (alias) {
        specifiers.push(alias[1]);
      } else if (/^[A-Za-z_$][\w$]*$/.test(cleaned)) {
        specifiers.push(cleaned);
      }
    }
    imports.push({ moduleKey, specifiers });
  }
  return imports;
}

function hasAny(set: Set<string>, needles: Set<string>): boolean {
  for (const n of needles) {
    if (set.has(n)) return true;
  }
  return false;
}

function isBareBaseClassSelector(segment: string): string | null {
  // Accept plain `.cls` or `button.cls` / `a.cls`, rejecting pseudo-classes (`:hover`, `:focus-visible`),
  // pseudo-elements (`::before`), attributes (`[disabled]`), and compound modifier selectors (`.a.b`).
  const m = segment.match(/^(?:[a-z]+)?\.([a-zA-Z_-][a-zA-Z0-9_-]*)$/);
  return m ? m[1] : null;
}

/**
 * Audit CSS/TSX pairs for two root-cause styling regressions:
 * 1. split-scope-control: any control class that defines bare box visual styles (background/border)
 *    without bare geometry (padding/font-size/height), while relying on an ancestor-scoped rule
 *    (`.parent .btn`) for geometry — banned globally so controls remain self-contained across hosts.
 * 2. orphaned-scoped-control: a control whose project-defined CSS classes lack any self-contained bare
 *    base styling and are only styled under ancestor selectors, yet some render host path fails to
 *    supply all required ancestor segments for at least one matching rule.
 */
export function auditCssScopeContracts(
  cssFiles: SourceFile[],
  tsxFiles: SourceFile[],
): CssScopeViolation[] {
  const allRules = cssFiles.flatMap((cf) => parseCssRules(cf.path, cf.content));

  const bareBaseProps = new Map<string, Set<string>>();
  const scopedRulesByTarget = new Map<string, ScopedRule[]>();

  for (const rule of allRules) {
    const segments = splitCompoundSegments(rule.selector);
    if (segments.length === 0) continue;

    if (segments.length === 1) {
      const bareCls = isBareBaseClassSelector(segments[0]);
      if (bareCls) {
        let props = bareBaseProps.get(bareCls);
        if (!props) {
          props = new Set<string>();
          bareBaseProps.set(bareCls, props);
        }
        for (const p of rule.properties) props.add(p);
      }
      continue;
    }

    const targetClasses = extractClasses(segments[segments.length - 1]);
    const ancestorGroups = segments
      .slice(0, -1)
      .map((seg) => extractClasses(seg))
      .filter((group) => group.length > 0);
    if (ancestorGroups.length === 0) continue;

    for (const cls of targetClasses) {
      let list = scopedRulesByTarget.get(cls);
      if (!list) {
        list = [];
        scopedRulesByTarget.set(cls, list);
      }
      list.push({
        file: rule.file,
        selector: rule.selector,
        ancestorGroups,
        properties: rule.properties,
      });
    }
  }

  // A bare base class is self-contained when its non-pseudo base rule sets substantive styling
  // (not merely an outline reset; pseudo rules like `:focus-visible` are already excluded from `bareBaseProps`).
  const isSelfContainedBare = (cls: string): boolean => {
    const props = bareBaseProps.get(cls);
    if (!props) return false;
    for (const p of props) {
      if (!NON_SUBSTANTIVE_BASE_PROPS.has(p)) return true;
    }
    return false;
  };

  const jsxClassesByFile = new Map<string, Set<string>>();
  const fileByModuleKey = new Map<string, SourceFile>();
  const importsByFile = new Map<string, RelativeImport[]>();
  const controlUsages: ControlUsage[] = [];
  const controlClassesUsed = new Set<string>();
  const importersByModule = new Map<string, string[]>();

  for (const tf of tsxFiles) {
    const moduleKey = tf.path.replace(/\.(?:ts|tsx)$/, "");
    fileByModuleKey.set(moduleKey, tf);
    jsxClassesByFile.set(tf.path, extractJsxClassNames(tf.content));
    const usages = extractControlUsages(tf.path, tf.content);
    for (const usage of usages) {
      controlUsages.push(usage);
      for (const c of usage.classes) controlClassesUsed.add(c);
    }
    const imports = extractRelativeImports(tf.path, tf.content);
    importsByFile.set(tf.path, imports);
    for (const imp of imports) {
      let list = importersByModule.get(imp.moduleKey);
      if (!list) {
        list = [];
        importersByModule.set(imp.moduleKey, list);
      }
      list.push(tf.path);
    }
  }

  // Enrich each file's effective ancestor classes with:
  // (a) hook modules (`use-*.tsx`) it imports to build root classNames, and
  // (b) paired `<Wrapper>...</Wrapper>` components it actually wraps children inside (never self-closing `<Child />`).
  const effectiveClassesByFile = new Map<string, Set<string>>();
  for (const tf of tsxFiles) {
    const combined = new Set(jsxClassesByFile.get(tf.path) ?? []);
    const wrappers = extractWrappingComponents(tf.content);
    for (const imp of importsByFile.get(tf.path) ?? []) {
      const target = fileByModuleKey.get(imp.moduleKey);
      if (!target) continue;
      const baseName = posix.basename(target.path);
      if (baseName.startsWith("use-")) {
        for (const cls of extractHookClassNames(target.content)) combined.add(cls);
      } else if (imp.specifiers.some((s) => wrappers.has(s))) {
        for (const cls of jsxClassesByFile.get(target.path) ?? []) combined.add(cls);
      }
    }
    effectiveClassesByFile.set(tf.path, combined);
  }

  const violations: CssScopeViolation[] = [];
  const seenKeys = new Set<string>();

  // Rule 1: split-scope-control (global invariant across all control classes)
  for (const cls of [...controlClassesUsed].sort()) {
    const bp = bareBaseProps.get(cls);
    if (!bp) continue;
    if (!hasAny(bp, BOX_VISUAL_PROPS) || hasAny(bp, GEOMETRY_PROPS)) continue;

    const scopedWithGeometry = (scopedRulesByTarget.get(cls) ?? []).filter((r) =>
      hasAny(r.properties, GEOMETRY_PROPS),
    );
    if (scopedWithGeometry.length === 0) continue;

    const key = `split:${cls}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const sample = scopedWithGeometry[0];
    const requiredAncestors = [
      ...new Set(scopedWithGeometry.flatMap((r) => r.ancestorGroups.flat())),
    ];
    violations.push({
      kind: "split-scope-control",
      className: cls,
      location: `${sample.file} (${sample.selector})`,
      detail: `Class .${cls} defines bare box visual styles without bare padding/font-size/height, while relying on ancestor-scoped "${sample.selector}" (requires: ${requiredAncestors.join(", ")}) for geometry.`,
    });
  }

  // Rule 2: orphaned-scoped-control
  for (const usage of controlUsages) {
    // Ground membership in actual project CSS declarations instead of regex-guessing Tailwind prefixes,
    // so custom classes like `group-settings-*` or `accent-ghost` are never silently ignored.
    const projectClasses = usage.classes.filter(
      (c) =>
        !TAILWIND_TEXT_UTILITY_RE.test(c) &&
        (bareBaseProps.has(c) || scopedRulesByTarget.has(c)),
    );
    if (projectClasses.length === 0) continue;

    // Skip when the element already carries a self-contained bare control class (e.g. `.desktop-btn compact`).
    if (projectClasses.some((c) => isSelfContainedBare(c))) continue;

    const scopedClasses = projectClasses.filter((c) => scopedRulesByTarget.has(c));
    if (scopedClasses.length === 0) continue;

    const ownClasses = effectiveClassesByFile.get(usage.file) ?? new Set<string>();

    for (const cls of scopedClasses) {
      const rules = scopedRulesByTarget.get(cls) ?? [];
      // Ignore pure modifier tokens (e.g. `.is-active`) when the same control carries another primary scoped class.
      if (
        /^(?:is-|has-)/.test(cls) &&
        scopedClasses.some((other) => other !== cls && !/^(?:is-|has-)/.test(other))
      ) {
        continue;
      }

      // A rule matches only when ALL ancestor segments (AND) are satisfied by the accumulated host chain.
      const satisfiedBy = (accumulated: Set<string>) =>
        rules.some((r) =>
          r.ancestorGroups.every((group) => group.some((anc) => accumulated.has(anc))),
        );

      if (satisfiedBy(ownClasses)) continue;

      const missingHosts: string[] = [];
      const checkChain = (
        filePath: string,
        accumulated: Set<string>,
        visited: Set<string>,
      ): boolean => {
        if (visited.has(filePath)) return true;
        visited.add(filePath);
        const merged = new Set(accumulated);
        for (const c of effectiveClassesByFile.get(filePath) ?? []) merged.add(c);
        if (satisfiedBy(merged)) return true;

        const modKey = filePath.replace(/\.(?:ts|tsx)$/, "");
        const parents = importersByModule.get(modKey) ?? [];
        if (parents.length === 0) {
          missingHosts.push(filePath);
          return false;
        }
        let allSatisfied = true;
        for (const parent of parents) {
          if (!checkChain(parent, merged, new Set(visited))) allSatisfied = false;
        }
        return allSatisfied;
      };

      const moduleKey = usage.file.replace(/\.(?:ts|tsx)$/, "");
      const directImporters = importersByModule.get(moduleKey) ?? [];
      const hostSatisfied =
        directImporters.length > 0 &&
        directImporters.every((imp) => checkChain(imp, ownClasses, new Set([usage.file])));
      if (hostSatisfied) continue;

      const key = `orphan:${usage.file}:${usage.line}:${cls}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const required = rules
        .map((r) => r.ancestorGroups.map((g) => g.join("|")).join(" > "))
        .filter((v, idx, arr) => arr.indexOf(v) === idx);
      violations.push({
        kind: "orphaned-scoped-control",
        className: cls,
        location: `${usage.file}:${usage.line}`,
        detail: `Control .${cls} is only styled under ancestor chain(s) [${required.join(", ")}], which are missing from ${usage.file}${missingHosts.length ? ` and host(s) [${[...new Set(missingHosts)].join(", ")}]` : ""}.`,
      });
    }
  }

  return violations;
}

describe("frontend CSS scope contract", () => {
  it("has zero split-scope or orphaned ancestor-scoped control classes across src/IM/frontend/src", () => {
    const cssFiles = walkFiles(ROOT_SRC, ".css");
    const tsxFiles = walkFiles(ROOT_SRC, ".tsx");
    expect(cssFiles.length).toBeGreaterThan(20);
    expect(tsxFiles.length).toBeGreaterThan(50);

    const violations = auditCssScopeContracts(cssFiles, tsxFiles);
    expect(violations).toEqual([]);
  });

  it("catches the pre-bugfix-1249 split-scope .im-settings-action regression", () => {
    const legacyCss: SourceFile[] = [
      {
        path: "features/settings/agents/agent-settings.css",
        content: `
          .im-agent-settings :is(.im-btn, .im-settings-action) {
            min-height: 32px;
            padding: 5px 11px;
            font-size: 13px;
          }
          .im-settings-action { border: 1px solid #ddd; background: #fff; color: #222; cursor: pointer; }
        `,
      },
    ];
    const tsx: SourceFile[] = [
      {
        path: "features/settings/agents/personal-agent-entry.tsx",
        content: `
          export function PersonalAgentEntry() {
            return <button type="button" className="im-settings-action agents-pa-create-btn">Create</button>;
          }
        `,
      },
    ];

    const violations = auditCssScopeContracts(legacyCss, tsx);
    expect(violations).toEqual([
      expect.objectContaining({
        kind: "split-scope-control",
        className: "im-settings-action",
      }),
    ]);
  });

  it("catches orphaned .desktop-proxy-inline-btn even when a bare :focus-visible rule exists", () => {
    const legacyCss: SourceFile[] = [
      {
        path: "desktop/desktop-proxy-fields.css",
        content: `
          .desktop-proxy-fields .desktop-proxy-inline-btn,
          .model-services button.desktop-proxy-inline-btn {
            border: 0;
            padding: 2px 4px;
            font-size: 12px;
            color: var(--im-accent);
            cursor: pointer;
          }
          .desktop-proxy-inline-btn:focus-visible {
            outline: 2px solid var(--im-accent);
            outline-offset: 2px;
          }
        `,
      },
    ];
    const tsx: SourceFile[] = [
      {
        path: "desktop/desktop-proxy-fields.tsx",
        content: `
          export function DesktopProxyFields() {
            return <div className="desktop-proxy-fields"><button type="button" className="desktop-proxy-inline-btn">Clear</button></div>;
          }
        `,
      },
      {
        path: "desktop/desktop-network-proxy-dialog.tsx",
        content: `
          import { DesktopProxyFields } from './desktop-proxy-fields';
          export function DesktopNetworkProxyDialog() {
            return (
              <div className="dnp-dialog-content">
                <div className="dnp-editor">
                  <DesktopProxyFields />
                  <button type="button" className="desktop-proxy-inline-btn danger">Clear</button>
                </div>
              </div>
            );
          }
        `,
      },
    ];

    const violations = auditCssScopeContracts(legacyCss, tsx);
    expect(violations).toEqual([
      expect.objectContaining({
        kind: "orphaned-scoped-control",
        className: "desktop-proxy-inline-btn",
      }),
    ]);
  });

  it("does not bleed external imports into relative imports or ignore project-defined group-* classes", () => {
    const css: SourceFile[] = [
      {
        path: "features/demo/child.css",
        content: `
          .child-scope .group-custom-btn { padding: 4px 8px; border: 1px solid #ccc; }
          .outer-scope .inner-scope .nested-btn { padding: 4px 8px; border: 1px solid #ccc; }
        `,
      },
    ];
    const tsx: SourceFile[] = [
      {
        path: "features/demo/child.tsx",
        content: `
          export function Child() {
            return <div className="child-scope"><button type="button" className="group-custom-btn">ok</button></div>;
          }
        `,
      },
      {
        path: "features/demo/host.tsx",
        content: `
          import { Modal } from "external-ui";
          import "./side-effect.css";
          import { Child } from "./child";
          export function Host() {
            return (
              <Modal>
                <div className="outer-scope">
                  <Child />
                  <button type="button" className="group-custom-btn">orphan-group</button>
                  <button type="button" className="nested-btn">missing-inner-scope</button>
                </div>
              </Modal>
            );
          }
        `,
      },
    ];

    const violations = auditCssScopeContracts(css, tsx);
    expect(violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "orphaned-scoped-control",
          className: "group-custom-btn",
        }),
        expect.objectContaining({
          kind: "orphaned-scoped-control",
          className: "nested-btn",
        }),
      ]),
    );
  });

  it("allows valid bare controls with scoped overrides and ancestor-scoped controls mounted inside their host", () => {
    const css: SourceFile[] = [
      {
        path: "styles/global.css",
        content: `
          .im-btn { padding: 0.55rem 0.85rem; border-radius: 8px; cursor: pointer; }
        `,
      },
      {
        path: "features/settings/agents/agent-settings.css",
        content: `
          .im-agent-settings .im-btn { padding: 5px 11px; min-height: 32px; font-size: 13px; }
          .im-agent-settings-rail .im-settings-create { padding: 4px 7px; font-size: 12px; }
        `,
      },
    ];
    const tsx: SourceFile[] = [
      {
        path: "features/settings/agents/agents-rail-desktop.tsx",
        content: `
          export function AgentsRailDesktop() {
            return (
              <aside className="im-agent-settings-rail">
                <a className="im-settings-create" href="/new">New</a>
                <button type="button" className="im-btn">Action</button>
              </aside>
            );
          }
        `,
      },
    ];

    expect(auditCssScopeContracts(css, tsx)).toEqual([]);
  });

  it("keeps .desktop-proxy-inline-btn self-contained inside .dnp-editor without .desktop-proxy-fields or .model-services", () => {
    const cssText = readFileSync(resolve(ROOT_SRC, "desktop/desktop-proxy-fields.css"), "utf8");
    const styleEl = document.createElement("style");
    styleEl.textContent = cssText;
    const host = document.createElement("div");
    host.className = "dnp-dialog-content";
    host.innerHTML = `
      <div class="dnp-editor">
        <div class="dnp-system-auth-box">
          <button type="button" class="desktop-proxy-inline-btn">Undo clear</button>
          <button type="button" class="desktop-proxy-inline-btn danger">Clear saved password</button>
        </div>
      </div>
    `;
    document.head.appendChild(styleEl);
    document.body.appendChild(host);

    try {
      const [undoBtn, clearBtn] = Array.from(host.querySelectorAll("button"));
      expect(undoBtn.closest(".desktop-proxy-fields")).toBeNull();
      expect(undoBtn.closest(".model-services")).toBeNull();

      const undoStyle = window.getComputedStyle(undoBtn);
      expect(undoStyle.padding).toBe("2px 4px");
      expect(undoStyle.fontSize).toBe("12px");
      expect(undoStyle.fontWeight).toBe("600");
      expect(undoStyle.cursor).toBe("pointer");

      const clearStyle = window.getComputedStyle(clearBtn);
      expect(clearStyle.color).toBe("rgb(180, 35, 24)");
      expect(clearStyle.cursor).toBe("pointer");
    } finally {
      host.remove();
      styleEl.remove();
    }
  });
});
