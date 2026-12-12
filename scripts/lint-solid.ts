/**
 * Solid lint: forbids destructuring props in `.tsx` components.
 *
 * Destructuring a props object reads its getters once and breaks reactivity.
 * Flags:
 *  - a PascalCase component whose first parameter is an object pattern:
 *    `function Card({ title }) {}`, `const Card = ({ title }) => ...`;
 *  - `const { x } = props` (any object pattern initialized from `props`).
 *
 * Use `props.x` or `splitProps(props, [...])` instead.
 */
import ts from "typescript";

export interface Violation {
  file: string;
  line: number;
  column: number;
  message: string;
}

const IGNORED_DIRS = ["node_modules", "reference", "design", "docs", "spikes", "dist", "build", "target", ".git"];

const isPascalCase = (name: string): boolean => /^[A-Z]/.test(name);

type FunctionLike = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;

function componentName(node: FunctionLike): string | undefined {
  if (node.name !== undefined) return node.name.text;
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  return undefined;
}

export function findPropsDestructuring(source: string, file = "input.tsx"): Violation[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const violations: Violation[] = [];

  const report = (node: ts.Node, message: string): void => {
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    violations.push({ file, line: pos.line + 1, column: pos.character + 1, message });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
      const name = componentName(node);
      const first = node.parameters[0];
      if (name !== undefined && isPascalCase(name) && first !== undefined && ts.isObjectBindingPattern(first.name)) {
        report(first, `Component "${name}" destructures its props; use props.x or splitProps.`);
      }
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer !== undefined &&
      ts.isIdentifier(node.initializer) &&
      node.initializer.text === "props"
    ) {
      report(node, "Destructuring props breaks reactivity; use props.x or splitProps.");
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return violations;
}

export async function lintTsxFiles(root: string): Promise<Violation[]> {
  const glob = new Bun.Glob("**/*.tsx");
  const violations: Violation[] = [];
  for await (const rel of glob.scan({ cwd: root, onlyFiles: true })) {
    const parts = rel.split(/[\\/]/);
    if (parts.some((part) => IGNORED_DIRS.includes(part))) continue;
    const source = await Bun.file(`${root}/${rel}`).text();
    violations.push(...findPropsDestructuring(source, rel));
  }
  return violations;
}

if (import.meta.main) {
  const violations = await lintTsxFiles(process.cwd());
  for (const v of violations) {
    console.error(`${v.file}:${v.line}:${v.column} ${v.message}`);
  }
  if (violations.length > 0) {
    console.error(`lint-solid: ${violations.length} violation(s).`);
    process.exit(1);
  }
  console.log("lint-solid: ok");
}
